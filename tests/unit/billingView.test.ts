import { describe, expect, it } from 'vitest';
import { COPY, countryChoice, countryOptions, currencyLine, privateHint, saveError, taxLine } from '../../src/lib/billingView';
import { BLOCKED_COUNTRIES, COUNTRY_CODES, isBlockedCountry, isCountryCode } from '../../src/lib/countries';
import { COUNTRY_NOT_SERVED, quoteErrorText, quoteRetryable } from '../../src/lib/orderView';

describe('billing view', () => {
  it('currency line is the board copy, per country', () => {
    expect(currencyLine('GB')).toBe('Currency: GBP, set from your country');
    expect(currencyLine('DE')).toBe('Currency: EUR, set from your country');
    expect(currencyLine('US')).toBe('Currency: USD, set from your country');
    expect(currencyLine('')).toBe('');
  });
  it('knows the ISO-2 codes and nothing else', () => {
    expect(COUNTRY_CODES).toHaveLength(249);
    for (const c of ['ES', 'GB', 'US', 'GR', 'DE']) expect(isCountryCode(c)).toBe(true);
    for (const c of ['XX', 'UK', 'de', 'EL', '']) expect(isCountryCode(c)).toBe(false);
    expect(countryOptions().find((o) => o.code === 'DE')?.name).toBe('Germany');
  });
  it('says which VAT applies', () => {
    const tax = (kind: 'not-subject' | 'reverse-charge' | 'spanish-vat') => ({ kind, ratePct: kind === 'spanish-vat' ? (21 as const) : (0 as const), note: null });
    expect(taxLine({ tax: tax('not-subject'), country: 'US', vatId: null, viesValid: null })).toMatch(/^No Spanish VAT/);
    expect(taxLine({ tax: tax('reverse-charge'), country: 'DE', vatId: 'DE1', viesValid: true })).toMatch(/is valid in VIES/);
    // Plan 3b, Task 3: an unanswered check is asked again by the vies-check job; a false one again on every save (C1).
    expect(taxLine({ tax: tax('spanish-vat'), country: 'DE', vatId: 'DE1', viesValid: null })).toBe('We couldn’t check your VAT number just now. We’ll try again over the next day, or you can save again to check now.');
    expect(taxLine({ tax: tax('spanish-vat'), country: 'DE', vatId: 'DE1', viesValid: false })).toBe('VIES doesn’t list that VAT number, so 21% Spanish VAT applies. Fix it, or save again and we’ll check once more.');
    expect(taxLine({ tax: tax('spanish-vat'), country: 'ES', vatId: 'ESB1', viesValid: null })).toBe('21% Spanish VAT applies.');
  });
  it('a private person pays 21% Spanish VAT in Spain and the rest of the EU (plan 3b)', () => {
    const iva = { kind: 'spanish-vat' as const, ratePct: 21 as const, note: null };
    for (const country of ['ES', 'DE', 'FR']) expect(taxLine({ kind: 'private', tax: iva, country, vatId: null, viesValid: null }), country).toBe('21% Spanish VAT applies.');
    // A private row never shows the VIES sentences, even if stale VAT fields reached it.
    expect(taxLine({ kind: 'private', tax: iva, country: 'DE', vatId: 'DE1', viesValid: false })).toBe('21% Spanish VAT applies.');
  });
  it('maps API errors to a field and plain US English', () => {
    expect(saveError('company_required')).toMatchObject({ field: 'companyName' });
    expect(saveError('bad_country').field).toBe('country');
    expect(saveError('bad_vat_id').field).toBe('vatId');
    expect(saveError('server_error').text).toBe(COPY.saveFailed);
  });
  it('names the missing full name of a private person (plan 3b)', () => {
    expect(saveError('name_required')).toEqual({ text: 'Add your full name.', field: 'fullName' });
    expect(saveError('bad_request', { kind: 'private' })).toEqual({ text: 'Fill in your name, email, address, city, postcode and country.', field: null });
    expect(saveError('bad_request')).toEqual({ text: 'Fill in your company name, email, address, city, postcode and country.', field: null });
    expect(saveError('bad_request', { kind: 'business' }).text).toBe(saveError('bad_request').text);
    expect(saveError('bad_request', { kind: 'private' }).text).not.toBe(saveError('bad_request').text);
    expect(saveError('too_many', { retryAfter: 3000 })).toEqual({ text: 'Too many tries. Try again in 50 minutes.', field: null });
    expect(saveError('too_many').text).toBe('Too many tries. Try again within the hour.');
  });
});

describe('the individual checkbox copy (plan 3b)', () => {
  test('the keys and strings', () => {
    expect(COPY.individual).toBe('I’m buying as an individual, not a business');
    expect(COPY.fullName).toBe('Full name');
    expect(COPY.privateHint).toBe('We invoice you by name. 21% Spanish VAT is added at checkout.');
    expect(COPY.privateHintNotSubject).toBe('We invoice you by name. Any VAT shows at checkout.');
  });
  test('the hint follows PRIVATE_NON_EU_RULE', () => {
    expect(privateHint('spanish-vat')).toBe(COPY.privateHint);
    expect(privateHint('not-subject')).toBe(COPY.privateHintNotSubject);
  });
});

describe('countries we do not sell to', () => {
  const SIX = ['RU', 'BY', 'IR', 'KP', 'SY', 'CU'];
  it('the select has none of the six, and every other code', () => {
    const codes = countryOptions().map((o) => o.code);
    for (const c of SIX) expect(codes, c).not.toContain(c);
    expect(codes).toHaveLength(COUNTRY_CODES.length - SIX.length);
    expect(codes).toContain('UA');
  });
  it('they stay valid codes, so the API can name the refusal', () => {
    expect([...BLOCKED_COUNTRIES].sort()).toEqual([...SIX].sort());
    for (const c of SIX) expect(isCountryCode(c)).toBe(true);
    for (const c of [...SIX, 'ru', ' cu ']) expect(isBlockedCountry(c), c).toBe(true);
    for (const c of ['UA', 'US', 'ES', '']) expect(isBlockedCountry(c), c).toBe(false);
  });
  it('a saved blocked country selects the placeholder (never the first option) and says why', () => {
    for (const saved of ['RU', 'CU']) {
      const c = countryChoice(saved);
      expect(c.country).toBe('');
      expect(c.options.filter((o) => o.selected)).toEqual([]);
      expect(c.notice).toBe(COUNTRY_NOT_SERVED);
    }
    expect(countryChoice('')).toMatchObject({ country: '', notice: '' });
    const gb = countryChoice('GB');
    expect(gb).toMatchObject({ country: 'GB', notice: '' });
    expect(gb.options.filter((o) => o.selected).map((o) => o.code)).toEqual(['GB']);
  });
  it('the browser message is the owner\'s wording, on billing save and on order paths', () => {
    expect(COUNTRY_NOT_SERVED).toBe('We can’t take orders from this country.');
    expect(saveError('country_not_served')).toEqual({ text: COUNTRY_NOT_SERVED, field: 'country' });
    expect(quoteErrorText('country_not_served')).toBe(COUNTRY_NOT_SERVED);
    // A retry can never succeed, so the order dialog offers none; other failures keep it.
    expect(quoteRetryable('country_not_served')).toBe(false);
    for (const c of ['server_error', 'too_many', 'not_found', 'vies_unavailable']) expect(quoteRetryable(c), c).toBe(true);
  });
});
