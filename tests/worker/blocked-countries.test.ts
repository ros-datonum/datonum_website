// Countries we do not sell to (BLOCKED_COUNTRIES, src/lib/countries.ts: RU, BY, IR, KP, SY, CU). A billing save with one is
// 400 country_not_served and stores nothing; a quote, an order, a quote's acceptance and a checkout for an account (or an order)
// whose billing country is one of them are 400 country_not_served, with no order made and no call to Stripe or VIES.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { env, NO_NETWORK } from './env';
import { call } from './helpers';
import { account, admin, count, liveTermsVersion, stripe, useFakes, withOrder } from './orderSetup';
import { BLOCKED_COUNTRIES } from '../../src/lib/countries';

const BLOCKED = ['RU', 'BY', 'IR', 'KP', 'SY', 'CU'];
const GOOD = { companyName: 'Acme Ltd', billingEmail: 'ap@acme.example', addressLine1: '1 Street', city: 'Town', postcode: '1000' };
const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', `${name}.json`), 'utf8'));

let outbound: string[] = [];
beforeEach(() => {
  useFakes();
  outbound = [];
  const fakes = env.OUTBOUND.fetch;
  env.OUTBOUND = {
    ...NO_NETWORK,
    fetch: async (input, init) => {
      outbound.push(String(input instanceof Request ? input.url : input));
      return fakes(input, init);
    },
  };
});

async function seed(cookie: string): Promise<string> {
  const workflow = fixture('demo-1-before');
  workflow.id = `wf-${Math.random().toString(36).slice(2)}`;
  const res = await call('POST', '/api/workflows', { items: [{ fileName: 'flow.json', workflow }], source: 'upload' }, cookie);
  expect(res.status).toBe(200);
  return ((await res.json()) as { saved: { id: string }[] }).saved[0]!.id;
}

it('the shared list is the six the owner named', () => {
  expect([...BLOCKED_COUNTRIES].sort()).toEqual([...BLOCKED].sort());
});

describe('billing save', () => {
  it('each blocked country is 400 country_not_served, any case, and nothing is stored', async () => {
    const a = await account('US');
    const before = await (await call('GET', '/api/billing', undefined, a.cookie)).json();
    for (const country of [...BLOCKED, 'ru', ' by ']) {
      for (const body of [{ ...GOOD, country }, { kind: 'private', fullName: 'Ana López', ...GOOD, companyName: undefined, country }]) {
        const res = await call('PUT', '/api/billing', body, a.cookie);
        expect(res.status, country).toBe(400);
        expect(await res.json()).toEqual({ error: 'country_not_served' });
      }
    }
    expect(await (await call('GET', '/api/billing', undefined, a.cookie)).json()).toEqual(before);
    expect(outbound).toEqual([]);
    // The rate limit was not used up: a good save still goes through.
    expect((await call('PUT', '/api/billing', { ...GOOD, country: 'GB' }, a.cookie)).status).toBe(200);
  });
  it('a country next to them in the list is still served', async () => {
    const a = await account('US');
    for (const country of ['UA', 'PL', 'IQ', 'KR']) expect((await call('PUT', '/api/billing', { ...GOOD, country }, a.cookie)).status, country).toBe(200);
  });
});

describe('orders for an account whose saved billing country is blocked (a row from before)', () => {
  it('the quote, the order and a quote acceptance are 400 country_not_served, with no order and no Stripe call', async () => {
    for (const country of BLOCKED) {
      const a = await account(country, { currency: 'USD' });
      const id = await seed(a.cookie);
      const q = await call('POST', '/api/orders/quote', { workflowIds: [id], currency: 'USD' }, a.cookie);
      expect(q.status, country).toBe(400);
      expect(await q.json()).toEqual({ error: 'country_not_served' });
      const o = await call('POST', '/api/orders', { workflowIds: [id], currency: 'USD', acceptTerms: true, termsVersion: await liveTermsVersion() }, a.cookie);
      expect(o.status, country).toBe(400);
      expect(await o.json()).toEqual({ error: 'country_not_served' });

      const made = await call('POST', '/api/admin/quotes', {
        email: a.email, workflows: 2, aiNodes: 4, amountMinor: 100000, currency: 'USD', deliveryDays: 10, title: 'Custom', validUntil: '2099-01-01',
      }, (await admin()).cookie);
      expect(made.status).toBe(201);
      const { quoteId } = (await made.json()) as { quoteId: string };
      const acc = await call('POST', `/api/quotes/${quoteId}/accept`, { acceptTerms: true, termsVersion: await liveTermsVersion() }, a.cookie);
      expect(acc.status, country).toBe(400);
      expect(await acc.json()).toEqual({ error: 'country_not_served' });
      expect(await count('orders where user_id = ?', a.userId)).toBe(0);
    }
    expect(stripe.requests).toEqual([]);
    expect(outbound.filter((u) => !u.startsWith('https://api.holded.com/'))).toEqual([]);
  });

  it('an unpaid order frozen with a blocked country is never sent to Stripe Checkout', async () => {
    const o = await withOrder('US');
    await env.DB.prepare(`update orders set billing_snapshot = jsonb_set(billing_snapshot, '{country}', '"RU"') where id = ?`).bind(o.orderId).run();
    const res = await call('POST', `/api/orders/${o.orderId}/checkout`, {}, o.cookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'country_not_served' });
    expect(stripe.requests).toEqual([]);
  });

  it('the same account with a served country orders as before', async () => {
    const a = await account('GB');
    const id = await seed(a.cookie);
    const o = await call('POST', '/api/orders', { workflowIds: [id], currency: 'GBP', acceptTerms: true, termsVersion: await liveTermsVersion() }, a.cookie);
    expect(o.status).toBe(201);
  });
});
