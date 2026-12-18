// Copy and small helpers for the billing details form on Invoices and billing (board Portal, "Invoices and billing"). Pure, so
// tests/unit covers it; src/islands/Billing.ts renders it. Strings marked "not on the board" are new and went through the humanizer.
import { currencyFor } from './currency';
import { COUNTRY_CODES, countryName, isBlockedCountry } from './countries';
import type { Billing, BillingInput } from './api';
import { COUNTRY_NOT_SERVED, tooManyText, type BuyerKind } from './orderView';
import { PRIVATE_NON_EU_RULE } from '../config/tax';

export const COPY = {
  title: 'Billing details',
  sub: 'Used on your next invoice.',
  save: 'Save details',
  company: 'Company name',
  // Plan 3b: the opt-in checkbox (business is the default) and the individual's field.
  individual: 'I’m buying as an individual, not a business',
  fullName: 'Full name',
  privateHint: 'We invoice you by name. 21% Spanish VAT is added at checkout.',
  privateHintNotSubject: 'We invoice you by name. Any VAT shows at checkout.',
  vatId: 'VAT or tax ID',
  vatIdOptional: 'optional',
  email: 'Billing email',
  country: 'Country',
  countryPlaceholder: 'Select a country',
  line1: 'Address',
  line2: 'Address line 2',
  city: 'City',
  postcode: 'Postcode',
  region: 'State or region',
  optional: 'optional',
  vatHint: 'EU business outside Spain? A valid VAT number means no Spanish VAT on your invoices.',
  // Not on the board (labels below the board's own).
  saved: 'Saved.',
  loadFailed: 'We couldn’t load your billing details. Try again in a minute.',
  tryAgain: 'Try again',
  saveFailed: 'We couldn’t save that just now. Try again in a minute.',
  loading: 'Loading your billing details.',
} as const;

/** "Currency: GBP, set from your country" (board). Empty until a country is chosen. */
export const currencyLine = (country: string): string => (country ? `Currency: ${currencyFor(country)}, set from your country` : '');

/** One sentence on the VAT that applies to the saved details. A private person (plan 3b) has no VAT number, so no VIES sentence. */
export function taxLine(b: Pick<Billing, 'tax' | 'country' | 'vatId' | 'viesValid'> & { kind?: BuyerKind }): string {
  if (b.tax.kind === 'not-subject') return 'No Spanish VAT on your invoices.';
  if (b.kind === 'private' && b.tax.kind === 'spanish-vat') return '21% Spanish VAT applies.';
  if (b.tax.kind === 'reverse-charge') return 'No Spanish VAT on your invoices. Your VAT number is valid in VIES.';
  // Plan 3b, Task 3: no answer is asked again by the `vies-check` job (worker/lib/viesJob.ts); a false one on the next save.
  if (b.country !== 'ES' && b.vatId && b.viesValid === null) return 'We couldn’t check your VAT number just now. We’ll try again over the next day, or you can save again to check now.';
  if (b.country !== 'ES' && b.vatId && b.viesValid === false) return 'VIES doesn’t list that VAT number, so 21% Spanish VAT applies. Fix it, or save again and we’ll check once more.';
  return '21% Spanish VAT applies.';
}

/** The line under the checkbox when ticked; follows the rule that taxes an individual outside the EU (src/config/tax.ts). */
export const privateHint = (rule: 'spanish-vat' | 'not-subject' = PRIVATE_NON_EU_RULE): string => (rule === 'spanish-vat' ? COPY.privateHint : COPY.privateHintNotSubject);

export type FieldKey = keyof BillingInput;
/** The message and the field to focus for a failed save; `kind` is the buyer the form was saving (plan 3b); `retryAfter` the wait a 429 named. */
export function saveError(code: string, o: { kind?: BuyerKind; retryAfter?: number } = {}): { text: string; field: FieldKey | null } {
  const kind = o.kind ?? 'business';
  if (code === 'too_many') return { text: tooManyText(o.retryAfter), field: null };
  if (code === 'company_required') return { text: 'Add your company name.', field: 'companyName' };
  if (code === 'name_required') return { text: 'Add your full name.', field: 'fullName' };
  if (code === 'bad_email') return { text: 'Enter a billing email like name@company.com.', field: 'billingEmail' };
  if (code === 'bad_country') return { text: 'Pick your country from the list.', field: 'country' };
  if (code === 'country_not_served') return { text: COUNTRY_NOT_SERVED, field: 'country' };
  if (code === 'bad_vat_id') return { text: 'That VAT number doesn’t look right. Use letters and digits only.', field: 'vatId' };
  if (code === 'bad_request') {
    const text = kind === 'private'
      ? 'Fill in your name, email, address, city, postcode and country.'
      : 'Fill in your company name, email, address, city, postcode and country.';
    return { text, field: null };
  }
  return { text: COPY.saveFailed, field: null };
}

/**
 * The country select for a saved (or typed) `country`: the options with the matching one selected, or the placeholder selected
 * when nothing matches (none saved, or a code no longer offered, such as a country we do not sell to). Without this the browser
 * would select the first enabled option (Afghanistan) and a Save would store a country nobody picked. `country` is what the
 * select really holds ('' for the placeholder), `notice` the line under the field for a saved country we do not sell to.
 */
export function countryChoice(saved: string): { options: { code: string; name: string; selected: boolean }[]; country: string; notice: string } {
  const options = countryOptions().map((o) => ({ ...o, selected: o.code === saved }));
  const country = options.some((o) => o.selected) ? saved : '';
  return { options, country, notice: saved && isBlockedCountry(saved) ? COUNTRY_NOT_SERVED : '' };
}

/** Countries for the select, by English name; the ones we do not sell to (BLOCKED_COUNTRIES) are left out. */
export const countryOptions = (): { code: string; name: string }[] =>
  COUNTRY_CODES.filter((code) => !isBlockedCountry(code)).map((code) => ({ code, name: countryName(code) })).sort((a, b) => a.name.localeCompare(b.name, 'en'));
