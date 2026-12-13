// GET/PUT /api/billing (plan 3, Task 4): validation, the VAT treatment, VIES on write only, ownership, the stream event.
import { beforeEach, describe, expect, it } from 'vitest';
import { env } from './env';
import { NO_NETWORK } from './env';
import { call, signIn } from './helpers';
import { subscribe, type LiveEvent } from '../../worker/lib/bus';
import type { Env } from '../../worker/env';
import { BILLING_PUTS_PER_HOUR } from '../../worker/routes/billing';

type Body = Record<string, unknown>;
const GOOD = { companyName: 'Acme GmbH', vatId: 'de 123.456-789', billingEmail: 'ap@acme.example', country: 'DE', addressLine1: 'Hauptstr. 1', city: 'Berlin', postcode: '10115' };
/** A private person (plan 3b): a full name, no company and no VAT number. */
const PRIVATE = { kind: 'private', fullName: 'Ana López', billingEmail: 'ana@example.com', country: 'DE', addressLine1: 'Hauptstr. 2', city: 'Berlin', postcode: '10115' };

let viesCalls: { countryCode: string; vatNumber: string }[] = [];
let viesAnswer: 'valid' | 'invalid' | 'down' = 'valid';
const OUTBOUND: Env['OUTBOUND'] = {
  ...NO_NETWORK,
  fetch: async (input, init) => {
    if (!String(input).endsWith('/check-vat-number')) throw new Error(`unexpected outbound call: ${String(input)}`);
    const body = JSON.parse(String(init?.body));
    viesCalls.push(body);
    if (viesAnswer === 'down') return new Response('{}', { status: 503 });
    // Like VIES: a consultation number only when the request names a requester (DATONUM_VAT_ID set).
    const requestIdentifier = body.requesterNumber ? `WAPIAAAAW${String(viesCalls.length).padStart(7, '0')}` : '';
    return new Response(JSON.stringify({ valid: viesAnswer === 'valid', requestIdentifier }), { status: 200, headers: { 'content-type': 'application/json' } });
  },
};
const userIdOf = async (email: string) => (await env.DB.prepare('select id from users where email = ?').bind(email).first<{ id: string }>())!.id;

beforeEach(async () => {
  viesCalls = [];
  viesAnswer = 'valid';
  env.OUTBOUND = OUTBOUND;
  env.DATONUM_VAT_ID = '';
  env.FEATURES = { orders: true, billing: true, n8n: true };
  await env.DB.prepare('delete from billing').run();
});

const put = (cookie: string, b: Body) => call('PUT', '/api/billing', b, cookie);
const get = (cookie: string) => call('GET', '/api/billing', undefined, cookie);

describe('billing: access', () => {
  it('needs a session', async () => {
    expect((await call('GET', '/api/billing')).status).toBe(401);
    expect((await call('PUT', '/api/billing', GOOD)).status).toBe(401);
  });
  it('is 404 on every method when the billing feature is off (P37)', async () => {
    const { cookie } = await signIn();
    env.FEATURES = { orders: true, billing: false, n8n: true };
    for (const [method, body] of [['GET', undefined], ['PUT', GOOD]] as const) {
      const res = await call(method, '/api/billing', body, cookie);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
    }
    expect(viesCalls).toEqual([]);
    expect(await env.DB.prepare('select count(*) as n from billing').first<{ n: number }>()).toEqual({ n: 0 });
  });
});

describe('billing: GET', () => {
  it('is null before anything is saved, and calls VIES never', async () => {
    const { cookie } = await signIn();
    const res = await get(cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toBeNull();
    expect(viesCalls).toEqual([]);
  });
  it('returns the saved row without calling VIES again', async () => {
    const { cookie } = await signIn();
    expect((await put(cookie, GOOD)).status).toBe(200);
    expect(viesCalls).toHaveLength(1);
    const row = (await (await get(cookie)).json()) as Body;
    expect(row).toMatchObject({ companyName: 'Acme GmbH', vatId: 'DE123456789', viesValid: true, country: 'DE', currency: 'EUR', city: 'Berlin', addressLine2: null, region: null });
    // Plan 3b: the buyer kind, the full name and the VIES consultation number are returned too (a business without a kind).
    expect(row).toMatchObject({ kind: 'business', fullName: null, viesRequestId: null });
    expect(viesCalls).toHaveLength(1);
  });
  it("never returns another user's billing", async () => {
    const a = await signIn();
    const b = await signIn();
    await put(a.cookie, { ...GOOD, companyName: 'Secret Co' });
    expect(await (await get(b.cookie)).json()).toBeNull();
    await put(b.cookie, { ...GOOD, companyName: 'Other Co', country: 'US', vatId: undefined });
    expect(((await (await get(a.cookie)).json()) as Body).companyName).toBe('Secret Co');
    expect(((await (await get(b.cookie)).json()) as Body).companyName).toBe('Other Co');
    expect(await env.DB.prepare('select count(*) as n from billing').first<{ n: number }>()).toEqual({ n: 2 });
  });
});

describe('billing: PUT', () => {
  it('stores the row, normalises the VAT id, sets the currency from the country and returns the row with its tax treatment', async () => {
    const { email, cookie } = await signIn();
    const res = await put(cookie, { ...GOOD, addressLine2: ' Floor 2 ', region: 'Berlin' });
    expect(res.status).toBe(200);
    const row = (await res.json()) as Body;
    expect(row).toMatchObject({ companyName: 'Acme GmbH', vatId: 'DE123456789', viesValid: true, billingEmail: 'ap@acme.example', country: 'DE', currency: 'EUR', addressLine2: 'Floor 2', region: 'Berlin' });
    expect(typeof row.viesCheckedAt).toBe('number');
    expect(row.tax).toEqual({ kind: 'reverse-charge', ratePct: 0, note: 'Inversión del sujeto pasivo' });
    const db = await env.DB.prepare('select * from billing where user_id = ?').bind(await userIdOf(email)).first<Body>();
    expect(db).toMatchObject({ company_name: 'Acme GmbH', vat_id: 'DE123456789', vies_valid: true, country: 'DE', currency: 'EUR' });
    expect(viesCalls).toEqual([{ countryCode: 'DE', vatNumber: '123456789' }]);
  });
  it('a second PUT updates the one row', async () => {
    const { cookie } = await signIn();
    await put(cookie, GOOD);
    await put(cookie, { ...GOOD, companyName: 'Acme AG' });
    expect(((await (await get(cookie)).json()) as Body).companyName).toBe('Acme AG');
    expect(await env.DB.prepare('select count(*) as n from billing').first<{ n: number }>()).toEqual({ n: 1 });
  });
  it.each([['GB', 'GBP'], ['US', 'USD'], ['DE', 'EUR'], ['ES', 'EUR'], ['JP', 'USD']])('country %s -> currency %s', async (country, currency) => {
    const { cookie } = await signIn();
    const row = (await (await put(cookie, { ...GOOD, country, vatId: undefined })).json()) as Body;
    expect(row.currency).toBe(currency);
  });
  it('US: not subject, VIES not called', async () => {
    const { cookie } = await signIn();
    const row = (await (await put(cookie, { ...GOOD, country: 'US', vatId: '12-3456789' })).json()) as Body;
    expect((row.tax as Body).kind).toBe('not-subject');
    expect(row.viesValid).toBeNull();
    expect(viesCalls).toEqual([]);
  });
  it('GB: not subject, VIES not called', async () => {
    const { cookie } = await signIn();
    const row = (await (await put(cookie, { ...GOOD, country: 'GB', vatId: 'GB123456789' })).json()) as Body;
    expect((row.tax as Body).kind).toBe('not-subject');
    expect(row.currency).toBe('GBP');
    expect(viesCalls).toEqual([]);
  });
  it('DE + VIES valid: reverse charge', async () => {
    const { cookie } = await signIn();
    expect(((await (await put(cookie, GOOD)).json()) as Body).tax).toMatchObject({ kind: 'reverse-charge', ratePct: 0 });
  });
  it('DE + VIES invalid: Spanish VAT 21%, viesValid false', async () => {
    viesAnswer = 'invalid';
    const { cookie } = await signIn();
    const row = (await (await put(cookie, GOOD)).json()) as Body;
    expect(row.viesValid).toBe(false);
    expect(row.tax).toMatchObject({ kind: 'spanish-vat', ratePct: 21 });
  });
  it('DE + VIES unavailable: Spanish VAT 21%, viesValid null, checked time null (Task 5 re-checks once at order creation)', async () => {
    viesAnswer = 'down';
    const { email, cookie } = await signIn();
    const res = await put(cookie, GOOD);
    expect(res.status).toBe(200);
    const row = (await res.json()) as Body;
    expect(row.viesValid).toBeNull();
    expect(row.viesCheckedAt).toBeNull();
    expect(row.tax).toMatchObject({ kind: 'spanish-vat', ratePct: 21 });
    expect((await env.DB.prepare('select vies_valid from billing where user_id = ?').bind(await userIdOf(email)).first<Body>())!.vies_valid).toBeNull();
  });
  it('DE without a VAT id: Spanish VAT, VIES not called', async () => {
    const { cookie } = await signIn();
    const row = (await (await put(cookie, { ...GOOD, vatId: '  ' })).json()) as Body;
    expect(row.vatId).toBeNull();
    expect(row.tax).toMatchObject({ kind: 'spanish-vat' });
    expect(viesCalls).toEqual([]);
  });
  it('ES with any VAT id: Spanish VAT 21% and VIES not called', async () => {
    const { cookie } = await signIn();
    const row = (await (await put(cookie, { ...GOOD, country: 'ES', vatId: 'b12345678' })).json()) as Body;
    expect(row.vatId).toBe('ESB12345678');
    expect(row.tax).toMatchObject({ kind: 'spanish-vat', ratePct: 21 });
    expect(viesCalls).toEqual([]);
  });
  it('Greece is sent to VIES as EL', async () => {
    const { cookie } = await signIn();
    const row = (await (await put(cookie, { ...GOOD, country: 'GR', vatId: '123456789' })).json()) as Body;
    expect(row.vatId).toBe('EL123456789');
    expect(viesCalls).toEqual([{ countryCode: 'EL', vatNumber: '123456789' }]);
  });
  it('changing the VAT id re-checks VIES; a changed country with no number clears the old answer', async () => {
    const { cookie } = await signIn();
    await put(cookie, GOOD);
    viesAnswer = 'invalid';
    expect(((await (await put(cookie, { ...GOOD, vatId: 'DE999999999' })).json()) as Body).viesValid).toBe(false);
    const cleared = (await (await put(cookie, { ...GOOD, vatId: undefined })).json()) as Body;
    expect(cleared).toMatchObject({ vatId: null, viesValid: null, viesCheckedAt: null });
  });

  describe('validation (400, nothing stored, VIES not called)', () => {
    const bad: [string, Body][] = [
      ['company name missing', { ...GOOD, companyName: undefined }],
      ['company name blank', { ...GOOD, companyName: '   ' }],
      ['company name not a string', { ...GOOD, companyName: 5 }],
      ['company name too long', { ...GOOD, companyName: 'x'.repeat(201) }],
      ['billing email missing', { ...GOOD, billingEmail: undefined }],
      ['billing email malformed', { ...GOOD, billingEmail: 'not-an-email' }],
      ['country missing', { ...GOOD, country: undefined }],
      ['country not ISO-2', { ...GOOD, country: 'XX' }],
      ['country three letters', { ...GOOD, country: 'DEU' }],
      ['country lower case is fine to normalise but a name is not', { ...GOOD, country: 'Germany' }],
      ['address line 1 missing', { ...GOOD, addressLine1: '' }],
      ['city missing', { ...GOOD, city: undefined }],
      ['postcode missing', { ...GOOD, postcode: ' ' }],
      ['vat id malformed', { ...GOOD, vatId: 'DE12 3456/789' }],
      ['vat id not a string', { ...GOOD, vatId: 12 }],
      ['optional field of the wrong type', { ...GOOD, region: 7 }],
      ['bad kind', { ...GOOD, kind: 'person' }],
      ['kind not a string', { ...GOOD, kind: 1 }],
      ['private name missing', { ...PRIVATE, fullName: undefined }],
      ['private name blank', { ...PRIVATE, fullName: '  ' }],
      ['private name too long', { ...PRIVATE, fullName: 'x'.repeat(201) }],
      ['private email missing', { ...PRIVATE, billingEmail: undefined }],
      ['private address missing', { ...PRIVATE, addressLine1: '' }],
    ];
    it.each(bad)('%s', async (_name, body) => {
      const { cookie } = await signIn();
      const res = await put(cookie, body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as Body).error).toEqual(expect.any(String));
      expect(await env.DB.prepare('select count(*) as n from billing').first<{ n: number }>()).toEqual({ n: 0 });
      expect(viesCalls).toEqual([]);
    });
    it('a missing company name is named in the error', async () => {
      const { cookie } = await signIn();
      expect(await (await put(cookie, { ...GOOD, companyName: undefined })).json()).toEqual({ error: 'company_required' });
    });
    it('an unknown country code is named in the error', async () => {
      const { cookie } = await signIn();
      expect(await (await put(cookie, { ...GOOD, country: 'ZZ' })).json()).toEqual({ error: 'bad_country' });
    });
    it('a lower-case ISO-2 code is accepted and stored upper case', async () => {
      const { cookie } = await signIn();
      expect(((await (await put(cookie, { ...GOOD, country: 'de' })).json()) as Body).country).toBe('DE');
    });
    it('the body is not an object', async () => {
      const { cookie } = await signIn();
      expect((await call('PUT', '/api/billing', [] as never, cookie)).status).toBe(400);
    });
    it('ignores a client-sent currency, tax or user id', async () => {
      const a = await signIn();
      const b = await signIn();
      const row = (await (await put(a.cookie, { ...GOOD, currency: 'USD', tax: { kind: 'not-subject' }, userId: await userIdOf(b.email) })).json()) as Body;
      expect(row).toMatchObject({ currency: 'EUR' });
      expect(await (await get(b.cookie)).json()).toBeNull();
    });
  });
});

describe('billing: private persons (plan 3b, Task 2)', () => {
  const dbRow = async (email: string) => env.DB.prepare('select * from billing where user_id = ?').bind(await userIdOf(email)).first<Body>();

  it('private save', async () => {
    const { email, cookie } = await signIn();
    const res = await put(cookie, PRIVATE);
    expect(res.status).toBe(200);
    const row = (await res.json()) as Body;
    expect(row).toMatchObject({
      kind: 'private', fullName: 'Ana López', companyName: null, vatId: null, viesValid: null, viesCheckedAt: null, viesRequestId: null,
      billingEmail: 'ana@example.com', country: 'DE', currency: 'EUR',
    });
    expect(row.tax).toEqual({ kind: 'spanish-vat', ratePct: 21, note: null });
    expect(viesCalls).toEqual([]);
    expect(await dbRow(email)).toMatchObject({ kind: 'private', full_name: 'Ana López', company_name: null, vat_id: null, vies_valid: null, vies_request_id: null });
    expect(await (await get(cookie)).json()).toEqual(row);
  });

  it('private in Spain and outside the EU: 21% Spanish VAT as shipped', async () => {
    const { cookie } = await signIn();
    expect(((await (await put(cookie, { ...PRIVATE, country: 'ES' })).json()) as Body).tax).toEqual({ kind: 'spanish-vat', ratePct: 21, note: null });
    const us = (await (await put(cookie, { ...PRIVATE, country: 'US' })).json()) as Body;
    expect(us).toMatchObject({ currency: 'USD', tax: { kind: 'spanish-vat', ratePct: 21, note: null } });
    expect(viesCalls).toEqual([]);
  });

  it('private needs a name', async () => {
    const { cookie } = await signIn();
    expect(await (await put(cookie, { ...PRIVATE, fullName: undefined })).json()).toEqual({ error: 'name_required' });
    expect(await (await put(cookie, { ...PRIVATE, fullName: ' \u200b ' })).json()).toEqual({ error: 'name_required' });
    expect(await (await put(cookie, { ...PRIVATE, fullName: 'x'.repeat(201) })).json()).toEqual({ error: 'bad_request' });
    expect(viesCalls).toEqual([]);
  });

  it('the full name is cleaned like a company name', async () => {
    const { cookie } = await signIn();
    const row = (await (await put(cookie, { ...PRIVATE, fullName: '  Ana\u202e López\u0007 ' })).json()) as Body;
    expect(row.fullName).toBe('Ana López');
  });

  it('switching to private clears the VAT fields', async () => {
    const { email, cookie } = await signIn();
    expect(((await (await put(cookie, GOOD)).json()) as Body)).toMatchObject({ vatId: 'DE123456789', viesValid: true });
    await env.DB.prepare('update billing set vies_request_id = ? where user_id = ?').bind('WAPIAAAAW1234567', await userIdOf(email)).run();
    viesCalls = [];
    // The browser removes the company and VAT fields; a body that still carries them (a stale page, a direct call) drops them.
    const res = await put(cookie, { ...GOOD, kind: 'private', fullName: 'Ana López', vatId: 'DE123456789' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ kind: 'private', fullName: 'Ana López', companyName: null, vatId: null, viesValid: null, viesCheckedAt: null, viesRequestId: null });
    expect(await dbRow(email)).toMatchObject({ company_name: null, vat_id: null, vies_valid: null, vies_checked_at: null, vies_request_id: null });
    expect(viesCalls).toEqual([]);
  });

  it('switching back to business drops the full name and checks the number again', async () => {
    const { email, cookie } = await signIn();
    await put(cookie, PRIVATE);
    const row = (await (await put(cookie, { ...GOOD, kind: 'business', fullName: 'Ana López' })).json()) as Body;
    expect(row).toMatchObject({ kind: 'business', companyName: 'Acme GmbH', fullName: null, vatId: 'DE123456789', viesValid: true });
    expect(viesCalls).toHaveLength(1);
    expect(await dbRow(email)).toMatchObject({ kind: 'business', full_name: null });
  });

  it('business still needs a company', async () => {
    const { cookie } = await signIn();
    expect(await (await put(cookie, { ...GOOD, kind: 'business', companyName: undefined, fullName: 'Ana López' })).json()).toEqual({ error: 'company_required' });
    expect(await (await put(cookie, { ...GOOD, companyName: '' })).json()).toEqual({ error: 'company_required' });
  });

  it('bad kind', async () => {
    const { cookie } = await signIn();
    const res = await put(cookie, { ...PRIVATE, kind: 'person' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'bad_request' });
  });
});

describe('billing: stream event', () => {
  it('publishes { type: "billing", change: "saved" } to the owner only, with no personal data', async () => {
    const a = await signIn();
    const b = await signIn();
    const got: Record<string, LiveEvent[]> = { a: [], b: [] };
    const ida = await userIdOf(a.email);
    const idb = await userIdOf(b.email);
    const offA = subscribe({ userId: ida, sessionHash: 'sa', isAdmin: false }, (e) => got.a!.push(e));
    const offB = subscribe({ userId: idb, sessionHash: 'sb', isAdmin: false }, (e) => got.b!.push(e));
    try {
      expect((await put(a.cookie, GOOD)).status).toBe(200);
      expect(got.a).toEqual([{ type: 'billing', change: 'saved' }]);
      expect(got.b).toEqual([]);
      expect(JSON.stringify(got.a)).not.toMatch(/Acme|DE123|Berlin|acme\.example/);
      // A refused write publishes nothing.
      expect((await put(a.cookie, { ...GOOD, companyName: '' })).status).toBe(400);
      expect(got.a).toHaveLength(1);
    } finally {
      offA();
      offB();
    }
  });
});

describe('billing: outbound', () => {
  it('uses only OUTBOUND.vies (no other host is contacted)', async () => {
    const urls: string[] = [];
    env.OUTBOUND = { ...OUTBOUND, vies: 'http://vies.stub/vies', fetch: async (input, init) => { urls.push(String(input)); return OUTBOUND.fetch(input, init); } };
    const { cookie } = await signIn();
    await put(cookie, GOOD);
    expect(urls).toEqual(['http://vies.stub/vies/check-vat-number']);
  });
});

describe('final fix 2: VIES only when the number changes, and 10 saves an hour', () => {
  it('an unchanged country and VAT id stored valid is not sent to VIES again; a stored false or null is asked again (C1)', async () => {
    const { cookie } = await signIn();
    expect((await put(cookie, GOOD)).status).toBe(200);
    expect(viesCalls).toHaveLength(1);
    viesAnswer = 'invalid';
    const again = (await (await put(cookie, { ...GOOD, companyName: 'Acme Two GmbH', vatId: 'DE123456789' })).json()) as Body;
    expect(viesCalls).toHaveLength(1);
    expect(again).toMatchObject({ companyName: 'Acme Two GmbH', viesValid: true, tax: { kind: 'reverse-charge' } });
    expect(again.viesCheckedAt).toBeGreaterThan(0);
    // A new number is checked: false is stored, and asked again on the next unchanged save.
    expect(((await (await put(cookie, { ...GOOD, vatId: 'DE999999999' })).json()) as Body).viesValid).toBe(false);
    expect(viesCalls).toHaveLength(2);
    expect(((await (await put(cookie, { ...GOOD, vatId: 'DE999999999', city: 'Hamburg' })).json()) as Body).viesValid).toBe(false);
    expect(viesCalls).toHaveLength(3);
    // No answer stored (VIES was down): asked again.
    viesAnswer = 'down';
    await put(cookie, { ...GOOD, vatId: 'DE111111111' });
    expect(viesCalls).toHaveLength(4);
    viesAnswer = 'valid';
    expect(((await (await put(cookie, { ...GOOD, vatId: 'DE111111111' })).json()) as Body).viesValid).toBe(true);
    expect(viesCalls).toHaveLength(5);
  });

  it('the 11th PUT in an hour is 429 too_many with Retry-After, and VIES is not called', async () => {
    expect(BILLING_PUTS_PER_HOUR).toBe(10);
    const { cookie } = await signIn();
    const US = { ...GOOD, country: 'US', vatId: undefined };
    for (let i = 0; i < 10; i++) expect((await put(cookie, { ...US, city: `City ${i}` })).status).toBe(200);
    expect(viesCalls).toHaveLength(0);
    const res = await put(cookie, GOOD);
    expect(res.status).toBe(429);
    const b = (await res.json()) as Body;
    expect(b.error).toBe('too_many');
    expect(res.headers.get('retry-after')).toBe(String(b.retryAfter));
    expect(viesCalls).toHaveLength(0);
    expect(((await (await get(cookie)).json()) as Body).city).toBe('City 9');
    // Another account has its own limit.
    expect((await put((await signIn()).cookie, GOOD)).status).toBe(200);
  });
});

describe('plan 3b, Task 3: the consultation number and the re-check rule (C1)', () => {
  const dbRow = async (email: string) => env.DB.prepare('select * from billing where user_id = ?').bind(await userIdOf(email)).first<Body>();
  it('a stored false is checked again', async () => {
    const { email, cookie } = await signIn();
    env.DATONUM_VAT_ID = 'ES12345678Z';
    viesAnswer = 'invalid';
    const first = (await (await put(cookie, GOOD)).json()) as Body;
    expect(first).toMatchObject({ viesValid: false, viesRequestId: 'WAPIAAAAW0000001', tax: { kind: 'spanish-vat' } });
    viesAnswer = 'valid';
    const second = (await (await put(cookie, GOOD)).json()) as Body;
    expect(viesCalls).toHaveLength(2);
    expect(viesCalls[1]).toEqual({ countryCode: 'DE', vatNumber: '123456789', requesterMemberStateCode: 'ES', requesterNumber: '12345678Z' });
    expect(second).toMatchObject({ viesValid: true, viesRequestId: 'WAPIAAAAW0000002', tax: { kind: 'reverse-charge' } });
    expect(await dbRow(email)).toMatchObject({ vies_valid: true, vies_request_id: 'WAPIAAAAW0000002' });
  });

  it('a stored true is kept', async () => {
    const { email, cookie } = await signIn();
    env.DATONUM_VAT_ID = 'ES12345678Z';
    const first = (await (await put(cookie, GOOD)).json()) as Body;
    expect(first).toMatchObject({ viesValid: true, viesRequestId: 'WAPIAAAAW0000001' });
    viesAnswer = 'invalid';
    const second = (await (await put(cookie, { ...GOOD, city: 'Hamburg' })).json()) as Body;
    expect(viesCalls).toHaveLength(1);
    expect(second).toMatchObject({ city: 'Hamburg', viesValid: true, viesRequestId: 'WAPIAAAAW0000001', viesCheckedAt: first.viesCheckedAt });
    expect(await dbRow(email)).toMatchObject({ vies_valid: true, vies_request_id: 'WAPIAAAAW0000001', vies_checked_at: first.viesCheckedAt });
  });

  it('without our VAT number the check still runs, with no consultation number', async () => {
    const { cookie } = await signIn();
    const row = (await (await put(cookie, GOOD)).json()) as Body;
    expect(viesCalls).toEqual([{ countryCode: 'DE', vatNumber: '123456789' }]);
    expect(row).toMatchObject({ viesValid: true, viesRequestId: null });
  });
});
