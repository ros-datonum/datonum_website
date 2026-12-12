// Plan 3, Task 6: Stripe Checkout, the one-shot payment confirmation, markPaid and the payment timers.
// The Stripe SDK talks to the in-memory fake from tests/portal/stubs.mjs (the same fake the portal e2e uses) through
// env.OUTBOUND.fetch, so the real SDK encodes every request and parses every answer.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env, NO_NETWORK } from './env';
import { call, signIn } from './helpers';
import { subscribe, type LiveEvent } from '../../worker/lib/bus';
import { reserveKeySlot, reserveNetworkSlot } from '../../worker/lib/codes';
import { loadOwnOrder, markPaid } from '../../worker/lib/orders';
import { CHECKOUT_IDLE_MS, sessionMatches, sessionTotalMatches, startCheckout as startCheckoutLib, STRIPE_TIMEOUT_MS } from '../../worker/lib/stripe';
import { currencyFor } from '../../src/lib/currency';
import { createStripeFake } from '../portal/stubs.mjs';

type Body = Record<string, any>;
const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', `${name}.json`), 'utf8'));
const DAY = 86_400_000;

const fake = createStripeFake({ taxRates: { txr_test_es: 21 } });

beforeEach(() => {
  fake.reset();
  env.FEATURES = { orders: true, billing: true, n8n: true };
  env.STRIPE_SECRET_KEY = 'sk_test_checkout';
  env.STRIPE_TAX_RATE_ES = 'txr_test_es';
  env.OUTBOUND = {
    ...NO_NETWORK,
    fetch: async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith('https://api.stripe.com/')) throw new Error(`unexpected outbound call: ${url}`);
      return fake.fetch(input, init);
    },
  };
});

afterEach(() => vi.restoreAllMocks());

/** Silences and returns the console.error spy (a failed Stripe call logs its error class, type and code). */
const quietErrors = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

const userIdOf = async (email: string) => (await env.DB.prepare('select id from users where email = ?').bind(email).first<{ id: string }>())!.id;

async function seed(cookie: string, name: string, wfId?: string): Promise<string> {
  const workflow = fixture(name);
  if (wfId) workflow.id = wfId;
  const res = await call('POST', '/api/workflows', { items: [{ fileName: `${name}.json`, workflow }], source: 'upload' }, cookie);
  expect(res.status).toBe(200);
  return ((await res.json()) as { saved: { id: string }[] }).saved[0]!.id;
}

async function account(country = 'US', currency?: string) {
  const s = await signIn();
  const userId = await userIdOf(s.email);
  await env.DB.prepare(
    `insert into billing (user_id, company_name, vat_id, vies_valid, billing_email, country, address_line1, city, postcode, currency, updated_at)
     values (?, 'Acme Ltd', null, null, 'ap@acme.example', ?, '1 Street', 'Town', '1000', ?, 1)`,
  ).bind(userId, country, currency ?? currencyFor(country)).run();
  return { ...s, userId, currency: (currency ?? currencyFor(country)) as 'USD' | 'EUR' | 'GBP' };
}

/** An account with a pending_payment order of `n` workflows (demo-1: size M). */
async function withOrder(country = 'US', n = 1, currency?: string) {
  const a = await account(country, currency);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await seed(a.cookie, 'demo-1-before', `wf-${Math.random().toString(36).slice(2)}`));
  const res = await call('POST', '/api/orders', { workflowIds: ids, currency: a.currency, acceptTerms: true }, a.cookie);
  expect(res.status).toBe(201);
  const { orderId } = (await res.json()) as { orderId: string };
  return { ...a, orderId };
}

const checkout = (cookie: string, id: string) => call('POST', `/api/orders/${id}/checkout`, {}, cookie);
const confirm = (cookie: string, id: string, sessionId: unknown) => call('POST', `/api/orders/${id}/confirm-payment`, { sessionId }, cookie);
const orderRow = (id: string) => env.DB.prepare('select * from orders where id = ?').bind(id).first<Body>();
const creates = () => fake.requests.filter((r: Body) => r.kind === 'create');
const sessionIdOf = (url: string) => url.split('/').at(-1)!;

async function startCheckout(cookie: string, id: string): Promise<string> {
  const res = await checkout(cookie, id);
  expect(res.status).toBe(200);
  const { url } = (await res.json()) as { url: string };
  return sessionIdOf(url);
}

describe('POST /api/orders/:id/checkout', () => {
  it('one price_data line per order line, unit_amount = amountMinor; the Stripe total equals totalMinor; no tax rate outside spanish-vat', async () => {
    const o = await withOrder('US', 2);
    const res = await checkout(o.cookie, o.orderId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    expect(Object.keys(body)).toEqual(['url']);
    const sid = sessionIdOf(body.url);
    const [req] = creates();
    const lines = (await env.DB.prepare('select amount_minor as a from order_lines where order_id = ? order by id').bind(o.orderId).all<{ a: number }>()).results;
    expect(req!.params.mode).toBe('payment');
    expect(req!.params.allowed_payment_method_types).toEqual(['card']);
    expect(req!.params.payment_method_types).toBeUndefined();
    expect(req!.params.line_items).toHaveLength(2);
    req!.params.line_items.forEach((l: Body, i: number) => {
      expect(l.quantity).toBe('1');
      expect(l.price_data).toMatchObject({ currency: 'usd', unit_amount: String(lines[i]!.a), product_data: { name: 'Workflow fix · Size M' } });
      expect(l.tax_rates).toBeUndefined();
    });
    const row = (await orderRow(o.orderId))!;
    expect(fake.sessions.get(sid)!.amount_total).toBe(row.total_minor);
    expect(row.stripe_session_id).toBe(sid);
    expect(row.checkout_attempts).toBe(1);
    expect(row.status).toBe('pending_payment');
  });

  it('spanish-vat: the IVA tax rate on every line, and the Stripe total (tax per line) equals totalMinor', async () => {
    const o = await withOrder('ES', 3);
    const sid = await startCheckout(o.cookie, o.orderId);
    const [req] = creates();
    for (const l of req!.params.line_items) expect(l.tax_rates).toEqual(['txr_test_es']);
    expect(req!.params.line_items[0].price_data.product_data.description).toBe('volume discount −10%');
    const row = (await orderRow(o.orderId))!;
    expect(row.tax_kind).toBe('spanish-vat');
    expect(fake.sessions.get(sid)!.amount_total).toBe(row.total_minor);
    expect(fake.sessions.get(sid)!.currency).toBe('eur');
  });

  it('the five-line GBP case from Task 5: Stripe total 272,040 == totalMinor (per-line tax 9,443 × 5)', async () => {
    const o = await withOrder('ES', 5, 'GBP');
    const sid = await startCheckout(o.cookie, o.orderId);
    const [req] = creates();
    expect(req!.params.line_items.map((l: Body) => l.price_data.unit_amount)).toEqual(Array(5).fill('44965'));
    expect(req!.params.line_items.map((l: Body) => l.price_data.product_data.description)).toEqual(Array(5).fill('volume discount −15%'));
    expect((await orderRow(o.orderId))!.total_minor).toBe(272040);
    expect(fake.sessions.get(sid)!.amount_total).toBe(272040);
    expect(fake.sessions.get(sid)!.currency).toBe('gbp');
  });

  it('URLs, reference, metadata, email and the idempotency key; success_url carries the literal {CHECKOUT_SESSION_ID}', async () => {
    const o = await withOrder();
    await startCheckout(o.cookie, o.orderId);
    const [req] = creates();
    expect(req!.idempotencyKey).toBe(`checkout:${o.orderId}:1`);
    expect(req!.params).toMatchObject({
      client_reference_id: o.orderId,
      metadata: { orderId: o.orderId },
      customer_email: 'ap@acme.example',
      success_url: `https://datonum.com/account/orders?paid=${o.orderId}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `https://datonum.com/account/orders?cancelled=${o.orderId}`,
    });
    // Stripe's own default expiry (24 h) is used, so a retry under the same key sends the same parameters.
    expect(req!.params.expires_at).toBeUndefined();
  });

  it('records checkout_started with the catalogue props only', async () => {
    const o = await withOrder('ES', 3);
    await startCheckout(o.cookie, o.orderId);
    const ev = await env.DB.prepare("select user_id as u, order_id as o, props from funnel_events where kind = 'checkout_started' and order_id = ?").bind(o.orderId).first<Body>();
    const row = (await orderRow(o.orderId))!;
    expect(ev).toEqual({ u: o.userId, o: o.orderId, props: { orderId: o.orderId, lines: 3, s: 0, m: 3, l: 0, netMinor: row.net_minor, currency: 'EUR', discountPct: 10 } });
  });

  it('a second checkout expires the first open session and uses idempotency key checkout:{orderId}:2', async () => {
    const o = await withOrder();
    const first = await startCheckout(o.cookie, o.orderId);
    const second = await startCheckout(o.cookie, o.orderId);
    expect(second).not.toBe(first);
    expect(fake.sessions.get(first)!.status).toBe('expired');
    expect(fake.sessions.get(second)!.status).toBe('open');
    expect(fake.requests.map((r: Body) => r.kind)).toEqual(['create', 'retrieve', 'expire', 'create']);
    expect(creates().map((r: Body) => r.idempotencyKey)).toEqual([`checkout:${o.orderId}:1`, `checkout:${o.orderId}:2`]);
    const row = (await orderRow(o.orderId))!;
    expect(row).toMatchObject({ stripe_session_id: second, checkout_attempts: 2 });
  });

  it('an earlier session that already expired is not expired again', async () => {
    const o = await withOrder();
    const first = await startCheckout(o.cookie, o.orderId);
    fake.expire(first);
    await startCheckout(o.cookie, o.orderId);
    expect(fake.requests.map((r: Body) => r.kind)).toEqual(['create', 'retrieve', 'create']);
  });

  it('a Stripe failure is 502 stripe_unavailable and rolls back: checkout_attempts stays, the retry reuses the key and gets the same session', async () => {
    const o = await withOrder();
    const first = await startCheckout(o.cookie, o.orderId);
    const errors = quietErrors();
    fake.failNext('expire');
    const res = await checkout(o.cookie, o.orderId);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'stripe_unavailable' });
    expect((await orderRow(o.orderId))!).toMatchObject({ stripe_session_id: first, checkout_attempts: 1 });

    // The create reached Stripe but its answer was lost: the next attempt sends the same key and the same parameters.
    const created = fake.requests.length;
    fake.failNext('create');
    expect((await checkout(o.cookie, o.orderId)).status).toBe(502);
    expect((await orderRow(o.orderId))!.checkout_attempts).toBe(1);
    const again = await startCheckout(o.cookie, o.orderId);
    const keys = creates().slice(-2);
    expect(keys.map((r: Body) => r.idempotencyKey)).toEqual([`checkout:${o.orderId}:2`, `checkout:${o.orderId}:2`]);
    expect(keys[0]!.params).toEqual(keys[1]!.params);
    expect(fake.requests.length).toBeGreaterThan(created);
    expect((await orderRow(o.orderId))!).toMatchObject({ stripe_session_id: again, checkout_attempts: 2 });
    expect(await env.DB.prepare("select count(*) as n from funnel_events where kind = 'checkout_started' and order_id = ?").bind(o.orderId).first<number>('n')).toBe(2);
    // Logged by error class and type only: no message, no parameter, no key.
    expect(errors.mock.calls.map((c) => c.join(' '))).toEqual(['stripe expire failed Error StripeAPIError  500', 'stripe create failed Error StripeAPIError  500']);
  });

  it('503 unavailable without STRIPE_SECRET_KEY (and for spanish-vat without STRIPE_TAX_RATE_ES); nothing is sent to Stripe', async () => {
    const o = await withOrder();
    env.STRIPE_SECRET_KEY = '';
    const res = await checkout(o.cookie, o.orderId);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'unavailable' });
    expect((await confirm(o.cookie, o.orderId, 'cs_test_x')).status).toBe(503);
    env.STRIPE_SECRET_KEY = 'sk_test_checkout';
    const es = await withOrder('ES');
    env.STRIPE_TAX_RATE_ES = '';
    expect((await checkout(es.cookie, es.orderId)).status).toBe(503);
    expect(fake.requests).toHaveLength(0);
  });

  it('owner only, pending_payment only, signed in only, behind the orders flag', async () => {
    const o = await withOrder();
    const other = await account();
    expect((await checkout(other.cookie, o.orderId)).status).toBe(404);
    expect((await checkout(o.cookie, 'missing')).status).toBe(404);
    expect((await call('POST', `/api/orders/${o.orderId}/checkout`, {})).status).toBe(401);
    await env.DB.prepare("update orders set status = 'paid' where id = ?").bind(o.orderId).run();
    const paid = await checkout(o.cookie, o.orderId);
    expect(paid.status).toBe(409);
    expect(await paid.json()).toEqual({ error: 'not_payable' });
    env.FEATURES = { orders: false, billing: true, n8n: true };
    expect((await checkout(o.cookie, o.orderId)).status).toBe(404);
    expect(fake.requests).toHaveLength(0);
  });
});

describe("Stripe's total must equal the frozen total before the client is sent to pay (QA25)", () => {
  const withRate = async (rate: number | { percentage: number; inclusive: true }, fn: () => Promise<void>) => {
    const saved = fake.taxRates.txr_test_es;
    fake.taxRates.txr_test_es = rate;
    try {
      await fn();
    } finally {
      fake.taxRates.txr_test_es = saved;
    }
  };

  for (const [label, rate] of [['a 20% exclusive rate', 20], ['an inclusive 21% rate', { percentage: 21, inclusive: true }]] as const) {
    it(`${label}: 502 stripe_mismatch with no URL; the session is expired; the attempt is kept so the fixed rate gets a new key`, async () => {
      const o = await withOrder('ES', 2);
      const errors = quietErrors();
      await withRate(rate, async () => {
        const res = await checkout(o.cookie, o.orderId);
        expect(res.status).toBe(502);
        expect(await res.json()).toEqual({ error: 'stripe_mismatch' });
      });
      const [bad] = creates();
      const badId = [...fake.sessions.keys()].at(-1)!;
      expect(fake.sessions.get(badId)!.amount_total).not.toBe((await orderRow(o.orderId))!.total_minor);
      expect(fake.sessions.get(badId)!.status).toBe('expired');
      expect(bad!.idempotencyKey).toBe(`checkout:${o.orderId}:1`);
      expect((await orderRow(o.orderId))!).toMatchObject({ stripe_session_id: badId, checkout_attempts: 1, status: 'pending_payment' });
      expect(await env.DB.prepare("select count(*) as n from funnel_events where kind = 'checkout_started' and order_id = ?").bind(o.orderId).first<number>('n')).toBe(0);
      // Ids only in the log: no amount, no currency, no email, no rate.
      expect(errors.mock.calls.map((c) => c.join(' '))).toEqual([`stripe checkout total mismatch order ${o.orderId} session ${badId}`]);
      const total = String((await orderRow(o.orderId))!.total_minor);
      for (const c of errors.mock.calls.flat().map(String)) for (const leak of [total, String(fake.sessions.get(badId)!.amount_total), 'eur', 'ap@acme', 'txr_']) expect(c.toLowerCase()).not.toContain(leak);

      // Rate fixed: the next try sends a new key and gets a session Stripe charges at the frozen total.
      const sid = await startCheckout(o.cookie, o.orderId);
      expect(creates().at(-1)!.idempotencyKey).toBe(`checkout:${o.orderId}:2`);
      expect(fake.sessions.get(sid)!.amount_total).toBe((await orderRow(o.orderId))!.total_minor);
      expect((await orderRow(o.orderId))!).toMatchObject({ stripe_session_id: sid, checkout_attempts: 2 });
    });
  }

  it('mismatch and the expiry fails: 502 with no URL, the attempt is committed, the session stays open on Stripe, one log line by ids', async () => {
    const o = await withOrder('ES', 1);
    const errors = quietErrors();
    let res!: Response;
    await withRate(20, async () => {
      fake.failNext('expire');
      res = await checkout(o.cookie, o.orderId);
    });
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body).toEqual({ error: 'stripe_mismatch' });
    const badId = [...fake.sessions.keys()].at(-1)!;
    expect(JSON.stringify(body)).not.toContain(badId);
    expect(fake.sessions.get(badId)!.status).toBe('open');
    expect((await orderRow(o.orderId))!).toMatchObject({ stripe_session_id: badId, checkout_attempts: 1, status: 'pending_payment' });
    // The expiry ran after the commit: create, then expire (no retrieve or expire before the create under the lock).
    expect(fake.requests.map((r: Body) => r.kind)).toEqual(['create', 'expire']);
    expect(errors.mock.calls.map((c) => c.join(' '))).toEqual([
      `stripe checkout total mismatch order ${o.orderId} session ${badId}`,
      `stripe expire of mismatched session failed StripeAPIError session ${badId}`,
    ]);
    // The next try (rate fixed) expires the still-open refused session under the lock and makes a fresh one.
    const sid = await startCheckout(o.cookie, o.orderId);
    expect(fake.sessions.get(badId)!.status).toBe('expired');
    expect(creates().at(-1)!.idempotencyKey).toBe(`checkout:${o.orderId}:2`);
    expect(fake.sessions.get(sid)!.amount_total).toBe((await orderRow(o.orderId))!.total_minor);
  });

  it('the checkout transaction raises its own idle-in-transaction limit (set local) for up to four Stripe calls', async () => {
    expect(CHECKOUT_IDLE_MS).toBeGreaterThanOrEqual(4 * STRIPE_TIMEOUT_MS + 5_000);
    const statements: string[] = [];
    const wrap = (d: any): any => new Proxy(d, {
      get(t, k) {
        if (k === 'prepare') return (sql: string) => (statements.push(sql), t.prepare(sql));
        if (k === 'tx') return (fn: (db: unknown) => unknown) => t.tx((inner: unknown) => fn(wrap(inner)));
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const o = await withOrder();
    expect(await startCheckoutLib({ ...env, DB: wrap(env.DB) }, o.userId, o.orderId)).toEqual({ url: expect.stringContaining('/pay/cs_test_') });
    expect(statements[0]).toBe(`set local idle_in_transaction_session_timeout = ${CHECKOUT_IDLE_MS}`);
    // Local to that transaction: the connection's own limit is back afterwards.
    const after = await env.DB.prepare('show idle_in_transaction_session_timeout').first<Record<string, string>>();
    expect(Object.values(after!)[0]).not.toBe(`${CHECKOUT_IDLE_MS / 1000}s`);
  });

  it('sessionTotalMatches compares the amount and the currency', () => {
    const order = { totalMinor: 83490, currency: 'EUR' as const };
    expect(sessionTotalMatches(order, { amount_total: 83490, currency: 'eur' })).toBe(true);
    expect(sessionTotalMatches(order, { amount_total: 83489, currency: 'eur' })).toBe(false);
    expect(sessionTotalMatches(order, { amount_total: 83490, currency: 'usd' })).toBe(false);
    expect(sessionTotalMatches(order, { amount_total: null, currency: 'eur' })).toBe(false);
  });

  it('the Stripe client times out after 8 s', () => {
    expect(STRIPE_TIMEOUT_MS).toBe(8_000);
  });
});

describe('already_paid', () => {
  it('the stored session completed: 409 already_paid, no new session', async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    fake.pay(sid);
    const res = await checkout(o.cookie, o.orderId);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'already_paid' });
    expect(creates()).toHaveLength(1);
    expect((await orderRow(o.orderId))!).toMatchObject({ stripe_session_id: sid, checkout_attempts: 1 });
  });

  it('the session completes between retrieve and expire: the failed expire is 409 already_paid, not 502', async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    fake.before('expire', () => fake.pay(sid));
    const res = await checkout(o.cookie, o.orderId);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'already_paid' });
    expect(fake.requests.map((r: Body) => r.kind)).toEqual(['create', 'retrieve', 'expire', 'retrieve']);
    expect((await orderRow(o.orderId))!).toMatchObject({ stripe_session_id: sid, checkout_attempts: 1 });
  });
});

describe('sessionMatches', () => {
  const order = { id: 'o1', stripeSessionId: 'cs_1', totalMinor: 69000, currency: 'USD' as const };
  const ok = { id: 'cs_1', client_reference_id: 'o1', metadata: { orderId: 'o1' }, amount_total: 69000, currency: 'usd' };
  it('needs the current session id, both references, the amount and the currency', () => {
    expect(sessionMatches(order, ok)).toBe(true);
    expect(sessionMatches(order, { ...ok, id: 'cs_2' })).toBe(false);
    expect(sessionMatches({ ...order, stripeSessionId: null }, ok)).toBe(false);
    expect(sessionMatches(order, { ...ok, client_reference_id: 'o2' })).toBe(false);
    expect(sessionMatches(order, { ...ok, client_reference_id: null })).toBe(false);
    expect(sessionMatches(order, { ...ok, metadata: { orderId: 'o2' } })).toBe(false);
    expect(sessionMatches(order, { ...ok, metadata: null })).toBe(false);
    expect(sessionMatches(order, { ...ok, amount_total: 68999 })).toBe(false);
    expect(sessionMatches(order, { ...ok, amount_total: null })).toBe(false);
    expect(sessionMatches(order, { ...ok, currency: 'eur' })).toBe(false);
  });
});

describe('confirm checks the session', () => {
  const statusOf = async (id: string) => (await orderRow(id))!.status as string;

  it('a paid, matching session marks the order paid (→ data_requested); a second confirm is still paid, with one transition', async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    fake.pay(sid);
    const res = await confirm(o.cookie, o.orderId, sid);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'paid' });
    const row = (await orderRow(o.orderId))!;
    expect(row).toMatchObject({ status: 'data_requested', stripe_payment_intent: `pi_${sid.slice(3)}` });
    expect(row.paid_at).toBeGreaterThan(0);
    expect(row.inputs_requested_at).toBeGreaterThanOrEqual(row.paid_at);
    expect(await (await confirm(o.cookie, o.orderId, sid)).json()).toEqual({ status: 'paid' });
    const ev = await env.DB.prepare('select actor, from_status as f, to_status as t from order_events where order_id = ? order by id').bind(o.orderId).all<Body>();
    expect(ev.results).toEqual([
      { actor: 'client', f: null, t: 'pending_payment' },
      { actor: 'stripe', f: 'pending_payment', t: 'paid' },
      { actor: 'system', f: 'paid', t: 'data_requested' },
    ]);
    expect(await env.DB.prepare('select via from paid_sessions where session_id = ?').bind(sid).first<string>('via')).toBe('return');
  });

  it("another order's session, an earlier session of the same order, another amount or currency: 400 session_mismatch, no transition", async () => {
    const o = await withOrder();
    const mine = await withOrder();
    const earlier = await startCheckout(o.cookie, o.orderId);
    const current = await startCheckout(o.cookie, o.orderId);
    expect(fake.sessions.get(earlier)!.status).toBe('expired');
    // Even marked paid, the earlier session is no longer the order's current one.
    fake.set(earlier, { status: 'complete', payment_status: 'paid' });
    const theirs = await startCheckout(mine.cookie, mine.orderId);
    fake.pay(theirs);
    for (const sid of [theirs, earlier, 'cs_test_unknown']) {
      const res = await confirm(o.cookie, o.orderId, sid);
      expect(res.status, sid).toBe(400);
      expect(await res.json()).toEqual({ error: 'session_mismatch' });
    }
    fake.pay(current);
    fake.set(current, { amount_total: 1 });
    expect((await confirm(o.cookie, o.orderId, current)).status).toBe(400);
    fake.set(current, { amount_total: fake.sessions.get(current)!.amount_subtotal, currency: 'eur' });
    expect((await confirm(o.cookie, o.orderId, current)).status).toBe(400);
    fake.set(current, { currency: 'usd', client_reference_id: mine.orderId });
    expect((await confirm(o.cookie, o.orderId, current)).status).toBe(400);
    fake.set(current, { client_reference_id: o.orderId, metadata: { orderId: mine.orderId } });
    expect((await confirm(o.cookie, o.orderId, current)).status).toBe(400);
    expect(await statusOf(o.orderId)).toBe('pending_payment');
    expect(await statusOf(mine.orderId)).toBe('pending_payment');
    expect(await env.DB.prepare('select count(*) as n from paid_sessions where order_id in (?, ?)').bind(o.orderId, mine.orderId).first<number>('n')).toBe(0);
  });

  it('a paid, matching session for an order that was cancelled meanwhile: its real state (cancelled, Task 11), the order stays cancelled, no row kept', async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    fake.pay(sid);
    await env.DB.prepare("update orders set status = 'cancelled' where id = ?").bind(o.orderId).run();
    expect(await (await confirm(o.cookie, o.orderId, sid)).json()).toEqual({ status: 'cancelled' });
    expect(await statusOf(o.orderId)).toBe('cancelled');
    expect(await env.DB.prepare('select count(*) as n from paid_sessions where session_id = ?').bind(sid).first<number>('n')).toBe(0);
  });

  it('an unpaid open session is pending; an expired unpaid one is not_paid; neither moves the order', async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    expect(await (await confirm(o.cookie, o.orderId, sid)).json()).toEqual({ status: 'pending' });
    fake.expire(sid);
    expect(await (await confirm(o.cookie, o.orderId, sid)).json()).toEqual({ status: 'not_paid' });
    expect(await statusOf(o.orderId)).toBe('pending_payment');
  });

  it("another user's order is 404 and asks Stripe nothing; a bad session id is 400", async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    fake.pay(sid);
    const other = await account();
    const before = fake.requests.length;
    expect((await confirm(other.cookie, o.orderId, sid)).status).toBe(404);
    expect(fake.requests.length).toBe(before);
    for (const bad of [undefined, 42, '', 'x'.repeat(300), 'pi_123']) expect((await confirm(o.cookie, o.orderId, bad)).status).toBe(400);
    expect(await statusOf(o.orderId)).toBe('pending_payment');
  });

  it('Stripe unreachable on retrieve is 502 stripe_unavailable', async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    quietErrors();
    fake.failNext('retrieve');
    const res = await confirm(o.cookie, o.orderId, sid);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'stripe_unavailable' });
  });

  it('the 11th confirm call for an order in an hour is 429 with Retry-After', async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    for (let i = 0; i < 10; i++) expect((await confirm(o.cookie, o.orderId, sid)).status).toBe(200);
    const res = await confirm(o.cookie, o.orderId, sid);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(((await res.json()) as Body).error).toBe('too_many');
    // Another order has its own limit.
    const p = await withOrder();
    const psid = await startCheckout(p.cookie, p.orderId);
    expect((await confirm(p.cookie, p.orderId, psid)).status).toBe(200);
  });
});

describe('markPaid', () => {
  async function pendingOrder() {
    const o = await withOrder('ES', 2);
    const sid = await startCheckout(o.cookie, o.orderId);
    fake.pay(sid);
    return { ...o, sid };
  }

  it('one transaction: pending_payment → paid → data_requested, the invoice job, the paid event, the timers; publishes ids only after commit', async () => {
    const o = await pendingOrder();
    const got: LiveEvent[] = [];
    const admin: LiveEvent[] = [];
    const offU = subscribe({ userId: o.userId, sessionHash: 'u', isAdmin: false }, (e) => got.push(e));
    const offA = subscribe({ userId: 'admin-user', sessionHash: 'a', isAdmin: true }, (e) => admin.push(e));
    try {
      expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: 'pi_1', via: 'webhook', stripeEvent: { id: 'evt_1', type: 'checkout.session.completed' } })).toBe('paid');
    } finally {
      offU();
      offA();
    }
    expect(got).toEqual([{ type: 'order', orderId: o.orderId, status: 'data_requested', change: 'status' }]);
    expect(admin).toEqual([{ type: 'admin', change: 'order_paid', orderId: o.orderId }]);
    const row = (await orderRow(o.orderId))!;
    expect(row).toMatchObject({ status: 'data_requested', stripe_payment_intent: 'pi_1' });
    expect(await env.DB.prepare('select type, order_id as o from stripe_events where id = ?').bind('evt_1').first<Body>()).toEqual({ type: 'checkout.session.completed', o: o.orderId });
    const invoice = await env.DB.prepare("select payload, status from jobs where kind = 'holded-invoice' and payload->>'orderId' = ?").bind(o.orderId).all<Body>();
    expect(invoice.results).toEqual([{ payload: { orderId: o.orderId }, status: 'queued' }]);
    const paid = await env.DB.prepare("select user_id as u, props from funnel_events where kind = 'paid' and order_id = ?").bind(o.orderId).all<Body>();
    expect(paid.results).toEqual([{ u: o.userId, props: { orderId: o.orderId, lines: 2, s: 0, m: 2, l: 0, netMinor: row.net_minor, currency: 'EUR', discountPct: 0, guaranteeOffered: false, via: 'webhook' } }]);
  });

  it('payment enqueues the inputs reminder (+3 days) and the day-60 notice (+60 days) with their dedupe keys', async () => {
    const o = await pendingOrder();
    await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: null, via: 'return' });
    const paidAt = (await orderRow(o.orderId))!.paid_at as number;
    const timers = await env.DB.prepare("select payload, dedupe_key as k, run_at as r from jobs where kind = 'order-timer' and dedupe_key like ? order by run_at")
      .bind(`inputs:${o.orderId}:%`).all<Body>();
    expect(timers.results).toEqual([
      { payload: { action: 'inputs-reminder', orderId: o.orderId }, k: `inputs:${o.orderId}:reminder`, r: paidAt + 3 * DAY },
      { payload: { action: 'inputs-60-day', orderId: o.orderId }, k: `inputs:${o.orderId}:60`, r: paidAt + 60 * DAY },
    ]);
  });

  it('the same session again is already; the same Stripe event again is duplicate_event; one transition, one job, one event', async () => {
    const o = await pendingOrder();
    const ev = { id: 'evt_dup', type: 'checkout.session.completed' };
    expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: null, via: 'return' })).toBe('paid');
    expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: null, via: 'webhook', stripeEvent: ev })).toBe('already');
    expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: null, via: 'webhook', stripeEvent: ev })).toBe('duplicate_event');
    // Another session for an order that is no longer pending_payment changes nothing (and is not_pending, below).
    expect(await markPaid(env, { orderId: o.orderId, sessionId: 'cs_other', paymentIntent: null, via: 'webhook' })).toBe('not_pending');
    expect(await env.DB.prepare("select count(*) as n from order_events where order_id = ? and to_status = 'paid'").bind(o.orderId).first<number>('n')).toBe(1);
    expect(await env.DB.prepare("select count(*) as n from jobs where kind = 'holded-invoice' and payload->>'orderId' = ?").bind(o.orderId).first<number>('n')).toBe(1);
    expect(await env.DB.prepare("select count(*) as n from funnel_events where kind = 'paid' and order_id = ?").bind(o.orderId).first<number>('n')).toBe(1);
  });

  it("not_pending: a NEW session paying an order that moved on changes nothing, keeps no paid_sessions row (so the webhook still sees not_pending), keeps the event row", async () => {
    const o = await pendingOrder();
    expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: null, via: 'webhook' })).toBe('paid');
    const before = (await orderRow(o.orderId))!;
    // The return page gets there first with a second paid session: not_pending, and no row left behind…
    expect(await markPaid(env, { orderId: o.orderId, sessionId: 'cs_second', paymentIntent: null, via: 'return' })).toBe('not_pending');
    expect(await env.DB.prepare('select count(*) as n from paid_sessions where session_id = ?').bind('cs_second').first<number>('n')).toBe(0);
    // …so the webhook for the same session is not_pending too (Task 7 alerts on that), once per Stripe event.
    const ev = { id: 'evt_second', type: 'checkout.session.completed' };
    expect(await markPaid(env, { orderId: o.orderId, sessionId: 'cs_second', paymentIntent: null, via: 'webhook', stripeEvent: ev })).toBe('not_pending');
    expect(await env.DB.prepare('select count(*) as n from stripe_events where id = ?').bind('evt_second').first<number>('n')).toBe(1);
    expect(await markPaid(env, { orderId: o.orderId, sessionId: 'cs_second', paymentIntent: null, via: 'webhook', stripeEvent: ev })).toBe('duplicate_event');
    // The recorded session stays `already`.
    expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: null, via: 'webhook' })).toBe('already');
    const after = (await orderRow(o.orderId))!;
    expect(after).toMatchObject({ status: before.status, paid_at: before.paid_at, stripe_payment_intent: before.stripe_payment_intent });
    expect(await env.DB.prepare("select count(*) as n from order_events where order_id = ? and to_status = 'paid'").bind(o.orderId).first<number>('n')).toBe(1);
  });

  it('a throw after the stripe_events insert rolls everything back, the event row included; the redelivery then succeeds', async () => {
    const o = await pendingOrder();
    await env.DB.exec(`create or replace function fail_order_event() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$;
      create trigger fail_order_event before insert on order_events for each row execute function fail_order_event();`);
    const ev = { id: 'evt_boom', type: 'checkout.session.completed' };
    try {
      await expect(markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: null, via: 'webhook', stripeEvent: ev })).rejects.toThrow();
    } finally {
      await env.DB.exec('drop trigger fail_order_event on order_events; drop function fail_order_event();');
    }
    expect(await env.DB.prepare('select count(*) as n from stripe_events where id = ?').bind('evt_boom').first<number>('n')).toBe(0);
    expect(await env.DB.prepare('select count(*) as n from paid_sessions where session_id = ?').bind(o.sid).first<number>('n')).toBe(0);
    expect((await orderRow(o.orderId))!.status).toBe('pending_payment');
    expect(await env.DB.prepare("select count(*) as n from jobs where payload->>'orderId' = ? and kind <> 'order-timer'").bind(o.orderId).first<number>('n')).toBe(0);
    expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: null, via: 'webhook', stripeEvent: ev })).toBe('paid');
  });
});

describe('GET /api/orders and /api/orders/:id', () => {
  it('the owner gets the order with lines, status, events and visible files; anyone else 404', async () => {
    const o = await withOrder('US', 2);
    await env.DB.prepare(
      `insert into order_files (id, order_id, kind, name, file_key, size, items, created_at, deleted_at) values
       ('f1', ?, 'input', 'inputs.json', 'k1', 10, 12, 1, null), ('f2', ?, 'fixed', 'fixed.json', 'k2', 10, null, 2, null),
       ('f3', ?, 'input', 'old.json', 'k3', 10, 3, 3, 5)`,
    ).bind(o.orderId, o.orderId, o.orderId).run();
    const res = await call('GET', `/api/orders/${o.orderId}`, undefined, o.cookie);
    expect(res.status).toBe(200);
    const b = (await res.json()) as Body;
    const row = (await orderRow(o.orderId))!;
    expect(b).toMatchObject({ id: o.orderId, number: row.number, status: 'pending_payment', currency: 'USD', totalMinor: row.total_minor, netMinor: row.net_minor, billingEmail: 'ap@acme.example', dueDate: null });
    expect(b.lines).toHaveLength(2);
    expect(b.lines[0]).toMatchObject({ size: 'M', amountMinor: 69000, guarantee: { offered: false } });
    expect(b.events).toEqual([{ at: row.created_at, from: null, to: 'pending_payment' }]);
    // fixed/report files only once delivered (P24); removed files never.
    expect(b.files).toEqual([{ id: 'f1', kind: 'input', name: 'inputs.json', size: 10, items: 12, createdAt: 1 }]);
    for (const k of ['stripeSessionId', 'stripePaymentIntent', 'adminNote', 'holdedInvoiceId', 'userId', 'checkoutAttempts']) expect(b).not.toHaveProperty(k);
    const other = await account();
    expect((await call('GET', `/api/orders/${o.orderId}`, undefined, other.cookie)).status).toBe(404);
    expect((await call('GET', `/api/orders/${o.orderId}`)).status).toBe(401);
  });

  it("the list has the account's own orders only", async () => {
    const o = await withOrder();
    await withOrder();
    const res = await call('GET', '/api/orders', undefined, o.cookie);
    expect(res.status).toBe(200);
    const b = (await res.json()) as Body;
    expect(b.orders).toHaveLength(1);
    expect(b.orders[0]).toMatchObject({ id: o.orderId, status: 'pending_payment', currency: 'USD', totalMinor: 69000 });
    // Task 8: each order comes with its details (the Orders page renders from this one read).
    expect(b.orders[0].lines).toHaveLength(1);
  });
});

describe('reserveKeySlot (P13)', () => {
  it('limits a raw key; reserveNetworkSlot is the same limit keyed by scope and network', async () => {
    const key = `confirm:test-${Math.random()}`;
    for (let i = 0; i < 3; i++) expect(await reserveKeySlot(env, key, 3, 60_000)).toEqual({ ok: true });
    const r = await reserveKeySlot(env, key, 3, 60_000);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.retryAfter).toBeGreaterThanOrEqual(1);
    const ip = '203.0.113.77';
    expect(await reserveKeySlot(env, `scan:${ip}`, 1, 60_000)).toEqual({ ok: true });
    expect((await reserveNetworkSlot(env, 'scan', ip, 1, 60_000)).ok).toBe(false);
  });
});

describe('loadOwnOrder still answers', () => {
  it('after payment the order keeps its session id', async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    expect((await loadOwnOrder(env, o.userId, o.orderId))!.stripeSessionId).toBe(sid);
  });
});
