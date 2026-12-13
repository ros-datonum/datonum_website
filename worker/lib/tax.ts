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

/** The requester fields for VIES from DATONUM_VAT_ID ("ES12345678Z" -> ES / 12345678Z); none when it is unset or malformed. */
function requester(ownVatId: string): { requesterMemberStateCode: string; requesterNumber: string } | null {
  const id = ownVatId.replace(/[\s.-]/g, '').toUpperCase();
  if (!/^[A-Z]{2}[A-Z0-9]{2,18}$/.test(id)) return null;
  return { requesterMemberStateCode: id.slice(0, 2), requesterNumber: id.slice(2) };
}

/**
 * Asks VIES whether `vatId` (normalised, with its prefix) is valid. `valid: null` when VIES did not give an answer:
 * a timeout (5 s), a network error, a non-2xx status, an unreadable body or a member-state outage. Called on PUT /api/billing,
 * by the `vies-check` job (worker/lib/viesJob.ts) and at order creation, never on a read (P43).
 *
 * Plan 3b: with DATONUM_VAT_ID set (our Spanish NIF-IVA), the request names us as the requester and VIES answers with a
 * consultation number, returned as `requestId` (kept on the billing row as proof of the check); without it, or for an answer
 * that carries none, `requestId` is null.
 *
 * Field names (VIES REST API, POST {vies}/check-vat-number, the Commission's published OpenAPI `swagger_publicVAT.yaml`):
 *   request   countryCode, vatNumber, requesterMemberStateCode, requesterNumber
 *   response  valid, userError, requestIdentifier (an empty string when no requester was sent)
 * countryCode, vatNumber and valid are confirmed by the public descriptions of this endpoint; requesterMemberStateCode and
 * requesterNumber match the names of VIES's own web check, and requestIdentifier the consultation number of its SOAP
 * service. The OpenAPI file itself could not be read when this was written (plan 3b Task 3, 13 Dec 2026): a launch check.
 */
export async function checkVies(
  env: Pick<Env, 'OUTBOUND' | 'DATONUM_VAT_ID'>, vatId: string,
): Promise<{ valid: boolean | null; checkedAt: number; requestId: string | null }> {
  const checkedAt = Date.now();
  const none = { valid: null, checkedAt, requestId: null };
  try {
    const res = await env.OUTBOUND.fetch(`${env.OUTBOUND.vies}/check-vat-number`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ countryCode: vatId.slice(0, 2), vatNumber: vatId.slice(2), ...requester(env.DATONUM_VAT_ID ?? '') }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return none;
    const b = (await res.json()) as { valid?: unknown; userError?: unknown; requestIdentifier?: unknown };
    // VIES answers 200 with a userError such as MS_UNAVAILABLE or TIMEOUT when the member state's service is down.
    if (typeof b.userError === 'string' && b.userError !== 'VALID' && b.userError !== 'INVALID') return none;
    if (typeof b.valid !== 'boolean') return none;
    const id = b.requestIdentifier;
    const requestId = typeof id === 'string' && id.length > 0 && id.length <= REQUEST_ID_MAX ? id : null;
    return { valid: b.valid, checkedAt, requestId };
  } catch {
    return none;
  }
}

/**
 * Tax per line (P7): Stripe applies an exclusive tax rate to each line item and rounds there, and Holded gets the same per-line
 * tax (Task 7), so the order's tax is the sum of the rounded lines, never the rate applied to the net total.
 */
export function taxForLines(amounts: readonly number[], ratePct: number): { perLine: number[]; total: number } {
  const perLine = amounts.map((a) => Math.round((a * ratePct) / 100));
  return { perLine, total: perLine.reduce((s, t) => s + t, 0) };
}
