// The VAT rule (terms §6) and the VIES check (plan 3, Task 4); Task 5 builds serverQuote on both.
//   business outside the EU                          -> no Spanish VAT, invoice note "Operación no sujeta al IVA — Art. 69.Uno.1.° Ley 37/1992"
//   EU business (not Spain) with a VIES-valid number -> no Spanish VAT, invoice note "Inversión del sujeto pasivo"
//   business in Spain, or EU business without a valid number (VIES says invalid)         -> IVA 21%
// An EU number VIES has not answered for (vies_valid null) is priced at 21% on the preview only; an order is refused until
// VIES answers (QA44, worker/lib/orders.ts ensureVies: 503 vies_unavailable). The `vies-check` job asks again after a save
// VIES did not answer (plan 3b, worker/lib/viesJob.ts).
// A private person (plan 3b) has no VAT number, so VIES never applies:
//   private in the EU (Spain included)                -> IVA 21%
//   private outside the EU                            -> PRIVATE_NON_EU_RULE (src/config/tax.ts): IVA 21% until the gestor answers
import type { Env } from '../env';
import { EU_27 } from '../../src/lib/currency';
import { PRIVATE_NON_EU_NOTE, PRIVATE_NON_EU_RULE, SPANISH_VAT_PCT } from '../../src/config/tax';
import type { BuyerKind } from '../../src/lib/orderView';

export type TaxTreatment = { kind: 'not-subject' | 'reverse-charge' | 'spanish-vat'; ratePct: 0 | 21; note: string | null };

export const NOT_SUBJECT_NOTE = 'Operación no sujeta al IVA — Art. 69.Uno.1.° Ley 37/1992';
export const REVERSE_CHARGE_NOTE = 'Inversión del sujeto pasivo';

const SPANISH_VAT: TaxTreatment = { kind: 'spanish-vat', ratePct: SPANISH_VAT_PCT, note: null };

export function taxTreatment(i: { kind: BuyerKind; country: string; vatId: string | null; viesValid: boolean | null }): TaxTreatment {
  const country = i.country.toUpperCase();
  if (i.kind === 'private') {
    if (EU_27.has(country) || PRIVATE_NON_EU_RULE === 'spanish-vat') return { ...SPANISH_VAT };
    return { kind: 'not-subject', ratePct: 0, note: PRIVATE_NON_EU_NOTE };
  }
  if (!EU_27.has(country)) return { kind: 'not-subject', ratePct: 0, note: NOT_SUBJECT_NOTE };
  if (country !== 'ES' && i.vatId && i.viesValid === true) return { kind: 'reverse-charge', ratePct: 0, note: REVERSE_CHARGE_NOTE };
  return { kind: 'spanish-vat', ratePct: 21, note: null };
}

/** The VAT-number prefix of a country: its ISO code, except Greece, which VIES and invoices write as EL. */
export const vatPrefix = (country: string): string => (country === 'GR' ? 'EL' : country);

/**
 * "de 123.456-789" -> "DE123456789": strips spaces, dots and dashes, upper-cases, and adds the country's prefix unless it is
 * already there (Greece: EL; "GR…" is accepted too). Null when nothing is left or the rest is not 2 to 20 letters and digits.
 */
export function normalizeVatId(raw: string, country: string): string | null {
  const c = country.toUpperCase();
  const prefix = vatPrefix(c);
  let id = raw.replace(/[\s.-]/g, '').toUpperCase();
  if (!id) return null;
  if (c === 'GR' && id.startsWith('GR')) id = id.slice(2);
  if (!id.startsWith(prefix)) id = prefix + id;
  return /^[A-Z]{2}[A-Z0-9]{2,18}$/.test(id) ? id : null;
}

/** Longest consultation number kept; a longer one is not what VIES issues and is dropped. */
const REQUEST_ID_MAX = 64;

/**
 * The requester fields for VIES from DATONUM_VAT_ID ("ES12345678Z" -> ES / 12345678Z); null when it is unset or malformed
 * (the server warns once at startup about a malformed value, worker/server.ts).
 */
export function requesterFields(ownVatId: string): { requesterMemberStateCode: string; requesterNumber: string } | null {
  const id = ownVatId.replace(/[\s.-]/g, '').toUpperCase();
  if (!/^[A-Z]{2}[A-Z0-9]{2,18}$/.test(id)) return null;
  return { requesterMemberStateCode: id.slice(0, 2), requesterNumber: id.slice(2) };
}

/** VIES error codes that mean "no answer right now" (a service or member state down or busy): not logged, asked again later. */
const OUTAGE_CODES = new Set([
  'SERVICE_UNAVAILABLE', 'MS_UNAVAILABLE', 'TIMEOUT', 'GLOBAL_MAX_CONCURRENT_REQ', 'GLOBAL_MAX_CONCURRENT_REQ_TIME', 'MS_MAX_CONCURRENT_REQ',
  'MS_MAX_CONCURRENT_REQ_TIME',
]);
/**
 * A VIES error code as it may be logged: upper-case letters, digits and underscores only. Any other string is UNREADABLE (it
 * still means "no answer", and its text, which could carry client data, is never logged); no string is no code.
 */
const errorCode = (v: unknown): string | null => (typeof v !== 'string' ? null : /^[A-Z0-9_]{1,60}$/.test(v) ? v : 'UNREADABLE');

type Asked = { answer: { valid: boolean; requestId: string | null } } | { error: string } | null;

/** One VIES request: an answer, a VIES error code, or null (no usable reply: network, timeout, status or body). */
async function askVies(env: Pick<Env, 'OUTBOUND'>, vatId: string, requester: ReturnType<typeof requesterFields>): Promise<Asked> {
  try {
    const res = await env.OUTBOUND.fetch(`${env.OUTBOUND.vies}/check-vat-number`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ countryCode: vatId.slice(0, 2), vatNumber: vatId.slice(2), ...requester }),
      signal: AbortSignal.timeout(5_000),
    });
    const b = (await res.json().catch(() => null)) as
      | { valid?: unknown; userError?: unknown; requestIdentifier?: unknown; errorWrappers?: { error?: unknown }[] }
      | null;
    // VIES reports a problem as a userError on a 200 (MS_UNAVAILABLE when a member state's service is down,
    // INVALID_REQUESTER_INFO for a requester it refuses), or as errorWrappers on an error status.
    const code = errorCode(b?.userError) ?? errorCode(Array.isArray(b?.errorWrappers) ? b.errorWrappers[0]?.error : undefined);
    if (code && code !== 'VALID' && code !== 'INVALID') return { error: code };
    if (!res.ok || !b || typeof b.valid !== 'boolean') return null;
    const id = b.requestIdentifier;
    return { answer: { valid: b.valid, requestId: typeof id === 'string' && id.length > 0 && id.length <= REQUEST_ID_MAX ? id : null } };
  } catch {
    return null;
  }
}

/**
 * Asks VIES whether `vatId` (normalised, with its prefix) is valid. `valid: null` when VIES did not give an answer:
 * a timeout (5 s), a network error, a non-2xx status, an unreadable body, a member-state outage or another VIES error.
 * Called on PUT /api/billing, by the `vies-check` job (worker/lib/viesJob.ts) and at order creation, never on a read (P43).
 *
 * Plan 3b: with DATONUM_VAT_ID set (our Spanish NIF-IVA), the request names us as the requester and VIES answers with a
 * consultation number, returned as `requestId` (kept on the billing row as proof of the check); without it, or for an answer
 * that carries none, `requestId` is null. A VIES error that names the requester (INVALID_REQUESTER_INFO, say) is logged by
 * its code and the number is asked once more in the same call without the requester (Ruling QB2), so a wrong DATONUM_VAT_ID
 * never blocks the checks; any other VIES error that is not an outage is logged by its code. Logs carry codes only.
 *
 * Field names (VIES REST API, POST {vies}/check-vat-number): request countryCode, vatNumber, requesterMemberStateCode,
 * requesterNumber; response valid, userError, requestIdentifier (empty when no requester was sent), errorWrappers on an
 * error status. Checked by the controller against a client generated for the REST API (secondary source, 13 Dec 2026).
 * Launch check: one live billing save with DATONUM_VAT_ID set stores a vies_request_id.
 */
export async function checkVies(
  env: Pick<Env, 'OUTBOUND' | 'DATONUM_VAT_ID'>, vatId: string,
): Promise<{ valid: boolean | null; checkedAt: number; requestId: string | null }> {
  const checkedAt = Date.now();
  const requester = requesterFields(env.DATONUM_VAT_ID ?? '');
  let r = await askVies(env, vatId, requester);
  if (r && 'error' in r && requester && r.error.includes('REQUESTER')) {
    console.error(`vies: requester refused (${r.error}), checked again without it`);
    r = await askVies(env, vatId, null);
  }
  if (r && 'error' in r) {
    if (!OUTAGE_CODES.has(r.error)) console.error(`vies: error ${r.error}`);
    r = null;
  }
  if (!r) return { valid: null, checkedAt, requestId: null };
  return { valid: r.answer.valid, checkedAt, requestId: r.answer.requestId };
}

/**
 * Tax per line (P7): Stripe applies an exclusive tax rate to each line item and rounds there, and Holded gets the same per-line
 * tax (Task 7), so the order's tax is the sum of the rounded lines, never the rate applied to the net total.
 */
export function taxForLines(amounts: readonly number[], ratePct: number): { perLine: number[]; total: number } {
  const perLine = amounts.map((a) => Math.round((a * ratePct) / 100));
  return { perLine, total: perLine.reduce((s, t) => s + t, 0) };
}
