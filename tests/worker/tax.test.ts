// The VAT rule (terms §6), VAT id normalisation and the VIES check (plan 3, Task 4).
import { describe, expect, it, vi } from 'vitest';
import { checkVies, normalizeVatId, taxTreatment } from '../../worker/lib/tax';
import { PRIVATE_NON_EU_NOTE, PRIVATE_NON_EU_RULE, SPANISH_VAT_PCT } from '../../src/config/tax';
import { EU_27 } from '../../src/lib/currency';
import { NO_NETWORK } from './env';

const ART69 = 'Operación no sujeta al IVA — Art. 69.Uno.1.° Ley 37/1992';

describe('taxTreatment', () => {
  it('US business: not subject, 0%, the Art. 69 note', () => {
    expect(taxTreatment({ kind: 'business', country: 'US', vatId: null, viesValid: null })).toEqual({ kind: 'not-subject', ratePct: 0, note: ART69 });
  });
  it('GB business: not subject (outside the EU)', () => {
    expect(taxTreatment({ kind: 'business', country: 'GB', vatId: 'GB123456789', viesValid: null })).toMatchObject({ kind: 'not-subject', ratePct: 0, note: ART69 });
  });
  it('DE with a VIES-valid number: reverse charge', () => {
    expect(taxTreatment({ kind: 'business', country: 'DE', vatId: 'DE123456789', viesValid: true })).toEqual({ kind: 'reverse-charge', ratePct: 0, note: 'Inversión del sujeto pasivo' });
  });
  it('DE with an invalid number: Spanish VAT 21%', () => {
    expect(taxTreatment({ kind: 'business', country: 'DE', vatId: 'DE123456789', viesValid: false })).toEqual({ kind: 'spanish-vat', ratePct: 21, note: null });
  });
  it('DE with VIES unavailable (null): Spanish VAT 21%', () => {
    expect(taxTreatment({ kind: 'business', country: 'DE', vatId: 'DE123456789', viesValid: null })).toMatchObject({ kind: 'spanish-vat', ratePct: 21 });
  });
  it('DE with no number: Spanish VAT 21%, even if a stale valid flag is passed', () => {
    expect(taxTreatment({ kind: 'business', country: 'DE', vatId: null, viesValid: true })).toMatchObject({ kind: 'spanish-vat', ratePct: 21 });
  });
  it('ES with any VAT id: Spanish VAT 21%', () => {
    for (const viesValid of [true, false, null]) expect(taxTreatment({ kind: 'business', country: 'ES', vatId: 'ESB12345678', viesValid })).toMatchObject({ kind: 'spanish-vat', ratePct: 21 });
  });
  it('every EU member other than ES is reverse-charge when valid; Spain never is', () => {
    expect(EU_27.size).toBe(27);
    for (const country of EU_27) {
      const kind = taxTreatment({ kind: 'business', country, vatId: 'X1', viesValid: true }).kind;
      expect(kind).toBe(country === 'ES' ? 'spanish-vat' : 'reverse-charge');
    }
  });
});

describe('taxTreatment for a private person (plan 3b, Task 2)', () => {
  const IVA = { kind: 'spanish-vat', ratePct: 21, note: null };
  it('the Spanish rate is 21%', () => {
    expect(SPANISH_VAT_PCT).toBe(21);
  });
  it('private in Spain pays IVA', () => {
    expect(taxTreatment({ kind: 'private', country: 'ES', vatId: null, viesValid: null })).toEqual(IVA);
  });
  it('private in the EU pays IVA, whatever VAT number and VIES answer are passed', () => {
    expect(taxTreatment({ kind: 'private', country: 'DE', vatId: 'DE123456789', viesValid: true })).toEqual(IVA);
    for (const country of EU_27) expect(taxTreatment({ kind: 'private', country, vatId: 'X1', viesValid: true }), country).toEqual(IVA);
  });
  it('private outside the EU follows the constant', async () => {
    expect(PRIVATE_NON_EU_RULE).toBe('spanish-vat');
    expect(taxTreatment({ kind: 'private', country: 'US', vatId: null, viesValid: null })).toEqual(IVA);
    expect(taxTreatment({ kind: 'private', country: 'GB', vatId: 'GB123456789', viesValid: null })).toEqual(IVA);
    // The one-line flip once the gestor answers: no Spanish VAT, with the invoice note.
    vi.resetModules();
    vi.doMock('../../src/config/tax', async (orig) => ({ ...(await orig<typeof import('../../src/config/tax')>()), PRIVATE_NON_EU_RULE: 'not-subject' }));
    try {
      const flipped = (await import('../../worker/lib/tax')).taxTreatment;
      expect(flipped({ kind: 'private', country: 'US', vatId: null, viesValid: null })).toEqual({ kind: 'not-subject', ratePct: 0, note: PRIVATE_NON_EU_NOTE });
      // The flip touches private buyers outside the EU only.
      expect(flipped({ kind: 'private', country: 'DE', vatId: null, viesValid: null })).toEqual(IVA);
      expect(flipped({ kind: 'business', country: 'US', vatId: null, viesValid: null })).toEqual({ kind: 'not-subject', ratePct: 0, note: ART69 });
    } finally {
      vi.doUnmock('../../src/config/tax');
      vi.resetModules();
    }
  });
  it('the outside-EU note stays a gestor placeholder until answered', () => {
    expect(PRIVATE_NON_EU_NOTE).toMatch(/^Operación no sujeta al IVA — \[Gestor: .+\]$/);
  });
});

describe('normalizeVatId', () => {
  it('strips spaces, dots and dashes, uppercases and adds the country prefix', () => {
    expect(normalizeVatId(' de 123.456-789 ', 'DE')).toBe('DE123456789');
    expect(normalizeVatId('123456789', 'DE')).toBe('DE123456789');
    expect(normalizeVatId('B-12.345 678', 'ES')).toBe('ESB12345678');
  });
  it('keeps an existing prefix once', () => {
    expect(normalizeVatId('FR12345678901', 'FR')).toBe('FR12345678901');
    expect(normalizeVatId('fr 12 345678901', 'FR')).toBe('FR12345678901');
  });
  it('uses EL for Greece, whether the client typed GR, EL or nothing', () => {
    expect(normalizeVatId('123456789', 'GR')).toBe('EL123456789');
    expect(normalizeVatId('EL123456789', 'GR')).toBe('EL123456789');
    expect(normalizeVatId('GR 123 456 789', 'GR')).toBe('EL123456789');
  });
  it('returns null for empty or malformed input', () => {
    expect(normalizeVatId('', 'DE')).toBeNull();
    expect(normalizeVatId(' . - ', 'DE')).toBeNull();
    expect(normalizeVatId('DE12 3456/789', 'DE')).toBeNull();
    expect(normalizeVatId('1'.repeat(40), 'DE')).toBeNull();
  });
});

describe('checkVies', () => {
  const answering = (status: number, body: unknown, seen: { url?: string; body?: unknown } = {}): Parameters<typeof checkVies>[0] => ({
    DATONUM_VAT_ID: '',
    OUTBOUND: {
      ...NO_NETWORK,
      vies: 'http://vies.test/rest-api',
      fetch: async (input, init) => {
        seen.url = String(input);
        seen.body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      },
    },
  });
  it('POSTs the country code and number to {vies}/check-vat-number', async () => {
    const seen: { url?: string; body?: unknown } = {};
    const before = Date.now();
    const r = await checkVies(answering(200, { valid: true }, seen), 'DE123456789');
    expect(seen.url).toBe('http://vies.test/rest-api/check-vat-number');
    expect(seen.body).toEqual({ countryCode: 'DE', vatNumber: '123456789' });
    expect(r.valid).toBe(true);
    expect(r.checkedAt).toBeGreaterThanOrEqual(before);
  });
  it('sends EL for a Greek number', async () => {
    const seen: { url?: string; body?: unknown } = {};
    await checkVies(answering(200, { valid: false }, seen), 'EL123456789');
    expect(seen.body).toEqual({ countryCode: 'EL', vatNumber: '123456789' });
  });
  it('valid: false is an answer, not an outage', async () => {
    expect((await checkVies(answering(200, { valid: false }), 'DE1')).valid).toBe(false);
  });
  it('null when VIES is unavailable: HTTP 5xx, an unreadable body, a member-state outage, a network error', async () => {
    expect((await checkVies(answering(503, { errorWrappers: [] }), 'DE1')).valid).toBeNull();
    expect((await checkVies(answering(200, { nope: 1 }), 'DE1')).valid).toBeNull();
    expect((await checkVies(answering(200, { valid: false, userError: 'MS_UNAVAILABLE' }), 'DE1')).valid).toBeNull();
    const down: Parameters<typeof checkVies>[0] = { DATONUM_VAT_ID: '', OUTBOUND: { ...NO_NETWORK, fetch: async () => { throw new Error('connect ECONNREFUSED'); } } };
    expect((await checkVies(down, 'DE1')).valid).toBeNull();
  });
  it('gives up after 5 seconds: the request carries an abort signal and an abort answers null', async () => {
    let signal: AbortSignal | undefined;
    const slow: Parameters<typeof checkVies>[0] = {
      DATONUM_VAT_ID: '',
      OUTBOUND: { ...NO_NETWORK, fetch: (_i, init) => ((signal = init?.signal ?? undefined), new Promise<Response>((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))))) },
    };
    const t0 = Date.now();
    const p = checkVies(slow, 'DE1');
    expect(signal).toBeDefined();
    expect(signal!.aborted).toBe(false);
    const r = await p;
    expect(r.valid).toBeNull();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(4_900);
    expect(Date.now() - t0).toBeLessThan(7_000);
  }, 10_000);
});
