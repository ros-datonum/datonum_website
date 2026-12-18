// Billing details (plan 3, Task 4): one row per account. GET /api/billing and PUT /api/billing.
// Plan 3b: the buyer is a business (`kind` 'business', the default: company name required, VAT number optional) or a private
// person (`kind` 'private': full name required; a company name or VAT number in the body is dropped, VIES is never asked and
// the VIES fields are stored null).
// VIES is asked on PUT and never on a read, unless the stored row has the same country and number and VIES said valid
// (plan 3b C1: a stored false or no answer is asked again on every save). The answer is stored with its time and consultation
// number (`vies_request_id`, when DATONUM_VAT_ID is set). When VIES does not answer, vies_valid stays null and the save queues
// a `vies-check` job (worker/lib/viesJob.ts) that asks again a few times; order creation asks once more too (P43) and refuses
// the order while VIES still does not answer (QA44). PUT is limited to BILLING_PUTS_PER_HOUR per account (429 too_many).
// A country we do not sell to (BLOCKED_COUNTRIES, src/lib/countries.ts) is 400 country_not_served.
// Mounted behind requireFeature('billing').
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { isBlockedCountry, isCountryCode } from '../../src/lib/countries';
import { currencyFor, EU_27 } from '../../src/lib/currency';
import { publish, publishAdmin } from '../lib/bus';
import { reserveKeySlot } from '../lib/codes';
import { fail, json } from '../lib/http';
import { cancelJobs } from '../lib/jobs';
import { requireUser } from '../lib/session';
import { checkVies, normalizeVatId, taxTreatment } from '../lib/tax';
import { enqueueViesCheck, viesJobPrefix, viesVatKey } from '../lib/viesJob';
import type { BuyerKind } from '../../src/lib/orderView';

export const billing = new Hono<AppEnv>();

/** Saves per account per hour (each may ask VIES). */
export const BILLING_PUTS_PER_HOUR = 10;
const HOUR_MS = 3_600_000;
const NAME_MAX = 200;
const LINE_MAX = 200;
const PLAIN_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

type Row = {
  kind: BuyerKind; companyName: string | null; fullName: string | null;
  vatId: string | null; viesValid: boolean | null; viesCheckedAt: number | null; viesRequestId: string | null; billingEmail: string; country: string;
  addressLine1: string | null; addressLine2: string | null; city: string | null; postcode: string | null; region: string | null;
  currency: string | null; updatedAt: number | null;
};
// Postgres folds unquoted names to lower case: camelCase aliases are quoted.
const COLUMNS =
  'kind, company_name as "companyName", full_name as "fullName", vat_id as "vatId", vies_valid as "viesValid", vies_checked_at as "viesCheckedAt", ' +
  'vies_request_id as "viesRequestId", billing_email as "billingEmail", ' +
  'country, address_line1 as "addressLine1", address_line2 as "addressLine2", city, postcode, region, currency, updated_at as "updatedAt"';

/** The row as the API returns it: the stored columns and the tax treatment they give. */
function view(r: Row) {
  const country = r.country.trim();
  return { ...r, country, tax: taxTreatment({ kind: r.kind, country, vatId: r.vatId, viesValid: r.viesValid }) };
}

/** Trimmed text without control or bidi characters; empty becomes null. */
function clean(v: string): string | null {
  const t = v.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').trim();
  return t || null;
}

billing.get('/', requireUser(), async (c) => {
  const row = await c.env.DB.prepare(`select ${COLUMNS} from billing where user_id = ?`).bind(c.get('user')!.id).first<Row>();
  return json(c, row ? view(row) : null);
});

billing.put('/', requireUser(), async (c) => {
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(c, 400, 'bad_request');

  // Text fields: required ones must be non-empty strings; optional ones may be missing, null or empty.
  const text = (k: string, max: number): string | null | undefined => {
    const v = b[k];
    if (v === undefined || v === null) return null;
    if (typeof v !== 'string' || v.length > max) return undefined;
    return clean(v);
  };
  if (b.kind !== undefined && b.kind !== null && b.kind !== 'business' && b.kind !== 'private') return fail(c, 400, 'bad_request');
  const kind: BuyerKind = b.kind === 'private' ? 'private' : 'business';
  // The name the invoice carries: a business's company name, or a private person's full name. The other one is dropped.
  let companyName: string | null = null;
  let fullName: string | null = null;
  if (kind === 'business') {
    if (typeof b.companyName !== 'string' || !clean(b.companyName)) return fail(c, 400, 'company_required');
    companyName = text('companyName', NAME_MAX) ?? null;
    if (!companyName) return fail(c, 400, 'bad_request');
  } else {
    if (typeof b.fullName !== 'string' || !clean(b.fullName)) return fail(c, 400, 'name_required');
    fullName = text('fullName', NAME_MAX) ?? null;
    if (!fullName) return fail(c, 400, 'bad_request');
  }
  const billingEmail = text('billingEmail', 254);
  if (!billingEmail || !PLAIN_EMAIL.test(billingEmail)) return fail(c, 400, 'bad_email');
  const country = typeof b.country === 'string' ? b.country.trim().toUpperCase() : '';
  if (!isCountryCode(country)) return fail(c, 400, 'bad_country');
  // A country we do not sell to (BLOCKED_COUNTRIES): refused before the rate limit and VIES, nothing stored.
  if (isBlockedCountry(country)) return fail(c, 400, 'country_not_served');
  const addressLine1 = text('addressLine1', LINE_MAX);
  const city = text('city', LINE_MAX);
  const postcode = text('postcode', 40);
  const addressLine2 = text('addressLine2', LINE_MAX);
  const region = text('region', LINE_MAX);
  if (!addressLine1 || !city || !postcode || addressLine2 === undefined || region === undefined) return fail(c, 400, 'bad_request');

  // A private person has no VAT number: one in the body (a stale page, a direct call) is dropped unread.
  let vatId: string | null = null;
  if (kind === 'business' && b.vatId !== undefined && b.vatId !== null) {
    if (typeof b.vatId !== 'string' || b.vatId.length > 60) return fail(c, 400, 'bad_vat_id');
    if (b.vatId.replace(/[\s.-]/g, '')) {
      vatId = normalizeVatId(b.vatId, country);
      if (!vatId) return fail(c, 400, 'bad_vat_id');
    }
  }

  const userId = c.get('user')!.id;
  // Per account, counted for a valid save only (a form error does not use up the hour); before VIES is asked.
  const slot = await reserveKeySlot(c.env, `billing:${userId}`, BILLING_PUTS_PER_HOUR, HOUR_MS);
  if (!slot.ok) {
    c.header('Retry-After', String(slot.retryAfter));
    return json(c, { error: 'too_many', retryAfter: slot.retryAfter }, 429);
  }

  // VIES only for an EU business outside Spain with a number (a private person never has one): Spanish clients pay IVA
  // whatever the number says, and a client outside the EU is never subject. Nothing is stored for a call that did not happen.
  // The same country and number stored valid keep that answer, with its time and consultation number; anything else (a new
  // number, a stored false, no answer yet) is asked (C1).
  const viesApplies = kind === 'business' && vatId !== null && EU_27.has(country) && country !== 'ES';
  let viesValid: boolean | null = null;
  let viesCheckedAt: number | null = null;
  let viesRequestId: string | null = null;
  if (viesApplies) {
    const before = await c.env.DB.prepare(
      'select country, vat_id as "vatId", vies_valid as "viesValid", vies_checked_at as "viesCheckedAt", vies_request_id as "viesRequestId" from billing where user_id = ?',
    ).bind(userId).first<Pick<Row, 'country' | 'vatId' | 'viesValid' | 'viesCheckedAt' | 'viesRequestId'>>();
    if (before && before.country.trim() === country && before.vatId === vatId && before.viesValid === true) {
      viesValid = true;
      viesCheckedAt = before.viesCheckedAt;
      viesRequestId = before.viesRequestId;
    } else {
      const r = await checkVies(c.env, vatId!);
      viesValid = r.valid;
      viesCheckedAt = r.valid === null ? null : r.checkedAt;
      viesRequestId = r.valid === null ? null : r.requestId;
    }
  }

  // The re-check job carries a keyed hash of the number, never the number (Ruling QB1).
  const vatKey = viesApplies && viesValid === null ? await viesVatKey(c.env, vatId!) : null;
  const now = Date.now();
  const currency = currencyFor(country);
  // One transaction: the row, then the account's queued VIES re-checks cancelled (whatever number they were for), and a new
  // one queued when VIES gave no answer. The upsert comes first so a re-check job queueing its next attempt (it locks the
  // row) either finishes before this save and is cancelled here, or waits and sees the new row.
  await c.env.DB.tx(async (db) => {
    await db.prepare(
      `insert into billing (user_id, kind, company_name, full_name, vat_id, vies_valid, vies_checked_at, vies_request_id, billing_email, country, address_line1,
         address_line2, city, postcode, region, currency, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (user_id) do update set kind = excluded.kind, company_name = excluded.company_name, full_name = excluded.full_name,
         vat_id = excluded.vat_id, vies_valid = excluded.vies_valid, vies_checked_at = excluded.vies_checked_at, vies_request_id = excluded.vies_request_id,
         billing_email = excluded.billing_email, country = excluded.country, address_line1 = excluded.address_line1,
         address_line2 = excluded.address_line2, city = excluded.city, postcode = excluded.postcode, region = excluded.region,
         currency = excluded.currency, updated_at = excluded.updated_at`,
    )
      .bind(userId, kind, companyName, fullName, vatId, viesValid, viesCheckedAt, viesRequestId, billingEmail, country, addressLine1, addressLine2, city, postcode, region,
        currency, now)
      .run();
    await cancelJobs(db, viesJobPrefix(userId));
    if (vatKey) await enqueueViesCheck(db, { userId, vatKey, attempt: 0 }, now);
  });
  // The save has committed. The event names no field and no value.
  publish(userId, { type: 'billing', change: 'saved' });
  publishAdmin({ type: 'admin', change: 'client', userId });
  const row = await c.env.DB.prepare(`select ${COLUMNS} from billing where user_id = ?`).bind(userId).first<Row>();
  return json(c, view(row!));
});
