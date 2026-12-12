// Billing details (plan 3, Task 4): one row per account, business clients only. GET /api/billing and PUT /api/billing.
// VIES is asked on PUT and never on a read, and only when the country or VAT number changed or no answer is stored; when it
// does not answer, vies_valid stays null and order creation (Task 5) asks once more (P43), refusing the order if VIES still
// does not answer (QA44). PUT is limited to BILLING_PUTS_PER_HOUR per account (429 too_many). Mounted behind
// requireFeature('billing').
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { isCountryCode } from '../../src/lib/countries';
import { currencyFor, EU_27 } from '../../src/lib/currency';
import { publish } from '../lib/bus';
import { reserveKeySlot } from '../lib/codes';
import { fail, json } from '../lib/http';
import { requireUser } from '../lib/session';
import { checkVies, normalizeVatId, taxTreatment } from '../lib/tax';

export const billing = new Hono<AppEnv>();

/** Saves per account per hour (each may ask VIES). */
export const BILLING_PUTS_PER_HOUR = 10;
const HOUR_MS = 3_600_000;
const NAME_MAX = 200;
const LINE_MAX = 200;
const PLAIN_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

type Row = {
  companyName: string; vatId: string | null; viesValid: boolean | null; viesCheckedAt: number | null; billingEmail: string; country: string;
  addressLine1: string | null; addressLine2: string | null; city: string | null; postcode: string | null; region: string | null;
  currency: string | null; updatedAt: number | null;
};
// Postgres folds unquoted names to lower case: camelCase aliases are quoted.
const COLUMNS =
  'company_name as "companyName", vat_id as "vatId", vies_valid as "viesValid", vies_checked_at as "viesCheckedAt", billing_email as "billingEmail", ' +
  'country, address_line1 as "addressLine1", address_line2 as "addressLine2", city, postcode, region, currency, updated_at as "updatedAt"';

/** The row as the API returns it: the stored columns and the tax treatment they give. */
function view(r: Row) {
  return { ...r, country: r.country.trim(), tax: taxTreatment({ country: r.country.trim(), vatId: r.vatId, viesValid: r.viesValid }) };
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
  if (typeof b.companyName !== 'string' || !clean(b.companyName)) return fail(c, 400, 'company_required');
  const companyName = text('companyName', NAME_MAX);
  if (!companyName) return fail(c, 400, 'bad_request');
  const billingEmail = text('billingEmail', 254);
  if (!billingEmail || !PLAIN_EMAIL.test(billingEmail)) return fail(c, 400, 'bad_email');
  const country = typeof b.country === 'string' ? b.country.trim().toUpperCase() : '';
  if (!isCountryCode(country)) return fail(c, 400, 'bad_country');
  const addressLine1 = text('addressLine1', LINE_MAX);
  const city = text('city', LINE_MAX);
  const postcode = text('postcode', 40);
  const addressLine2 = text('addressLine2', LINE_MAX);
  const region = text('region', LINE_MAX);
  if (!addressLine1 || !city || !postcode || addressLine2 === undefined || region === undefined) return fail(c, 400, 'bad_request');

  let vatId: string | null = null;
  if (b.vatId !== undefined && b.vatId !== null) {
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

  // VIES only for an EU business outside Spain with a number: Spanish clients pay IVA whatever the number says, and a
  // client outside the EU is never subject. Nothing is stored for a call that did not happen. The same country and number
  // with a stored answer (valid or not) keep that answer: VIES is asked when the number changes, or had not answered.
  let viesValid: boolean | null = null;
  let viesCheckedAt: number | null = null;
  if (vatId && EU_27.has(country) && country !== 'ES') {
    const before = await c.env.DB.prepare('select country, vat_id as "vatId", vies_valid as "viesValid", vies_checked_at as "viesCheckedAt" from billing where user_id = ?')
      .bind(userId).first<Pick<Row, 'country' | 'vatId' | 'viesValid' | 'viesCheckedAt'>>();
    if (before && before.country.trim() === country && before.vatId === vatId && before.viesValid !== null) {
      viesValid = before.viesValid;
      viesCheckedAt = before.viesCheckedAt;
    } else {
      const r = await checkVies(c.env, vatId);
      viesValid = r.valid;
      viesCheckedAt = r.valid === null ? null : r.checkedAt;
    }
  }

  const now = Date.now();
  const currency = currencyFor(country);
  await c.env.DB.prepare(
    `insert into billing (user_id, company_name, vat_id, vies_valid, vies_checked_at, billing_email, country, address_line1, address_line2, city, postcode, region, currency, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (user_id) do update set company_name = excluded.company_name, vat_id = excluded.vat_id, vies_valid = excluded.vies_valid,
       vies_checked_at = excluded.vies_checked_at, billing_email = excluded.billing_email, country = excluded.country, address_line1 = excluded.address_line1,
       address_line2 = excluded.address_line2, city = excluded.city, postcode = excluded.postcode, region = excluded.region,
       currency = excluded.currency, updated_at = excluded.updated_at`,
  )
    .bind(userId, companyName, vatId, viesValid, viesCheckedAt, billingEmail, country, addressLine1, addressLine2, city, postcode, region, currency, now)
    .run();
  // The write is one statement and has committed. The event names no field and no value.
  publish(userId, { type: 'billing', change: 'saved' });
  const row = await c.env.DB.prepare(`select ${COLUMNS} from billing where user_id = ?`).bind(userId).first<Row>();
  return json(c, view(row!));
});
