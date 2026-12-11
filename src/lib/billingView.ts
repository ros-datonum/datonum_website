// Copy and small helpers for the billing details form on Invoices and billing (board Portal, "Invoices and billing"). Pure, so
// tests/unit covers it; src/islands/Billing.ts renders it. Strings marked "not on the board" are new and went through the humanizer.
import { currencyFor } from './currency';
import { COUNTRY_CODES, countryName } from './countries';
import type { Billing, BillingInput } from './api';

export const COPY = {
  title: 'Billing details',
  sub: 'Used on your next invoice.',
  save: 'Save details',
  company: 'Company name',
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

/** One sentence on the VAT that applies to the saved details. */
export function taxLine(b: Pick<Billing, 'tax' | 'country' | 'vatId' | 'viesValid'>): string {
  if (b.tax.kind === 'not-subject') return 'No Spanish VAT on your invoices.';
  if (b.tax.kind === 'reverse-charge') return 'No Spanish VAT on your invoices. Your VAT number is valid in VIES.';
  if (b.country !== 'ES' && b.vatId && b.viesValid === null) return 'We couldn’t check your VAT number just now, so 21% Spanish VAT applies. We’ll check it again when you order.';
  if (b.country !== 'ES' && b.vatId && b.viesValid === false) return 'VIES doesn’t list that VAT number, so 21% Spanish VAT applies. Correct it and save to check again.';
  return '21% Spanish VAT applies.';
}

export type FieldKey = keyof BillingInput;
/** The message and the field to focus for a failed save. */
export function saveError(code: string): { text: string; field: FieldKey | null } {
  if (code === 'company_required') return { text: 'Add your company name.', field: 'companyName' };
  if (code === 'bad_email') return { text: 'Enter a billing email like name@company.com.', field: 'billingEmail' };
  if (code === 'bad_country') return { text: 'Pick your country from the list.', field: 'country' };
  if (code === 'bad_vat_id') return { text: 'That VAT number doesn’t look right. Use letters and digits only.', field: 'vatId' };
  if (code === 'bad_request') return { text: 'Fill in your company name, email, address, city, postcode and country.', field: null };
  return { text: COPY.saveFailed, field: null };
}

/** Countries for the select, by English name. */
export const countryOptions = (): { code: string; name: string }[] =>
  COUNTRY_CODES.map((code) => ({ code, name: countryName(code) })).sort((a, b) => a.name.localeCompare(b.name, 'en'));
