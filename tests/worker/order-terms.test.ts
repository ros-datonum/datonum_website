// Plan 4, Task 3 and ruling T2-r2: the terms an order was sold under are frozen on it at creation. The guarantee period
// (orders.guarantee_days), the Terms version (orders.terms_version), the past-inputs range (orders.inputs_min/max) and each
// line's delivery days (order_lines.delivery_min/max). A Save afterwards changes new orders only; a row from before the
// freeze (nulls) reads the live settings.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from './env';
import { call } from './helpers';
import { account, admin, count, paidOrder, putSettings, resetSettings, useFakes, withOrder, type Body } from './orderSetup';
import { readFileSync } from 'node:fs';
import { runEmailJob } from '../../worker/lib/emailJob';
import { testMailer } from '../../worker/lib/mailer';
import { markPaid } from '../../worker/lib/orders';

beforeEach(async () => {
  useFakes();
  testMailer.reset();
  await resetSettings();
});
afterEach(resetSettings);

const one = <T = Body>(q: string, ...a: unknown[]) => env.DB.prepare(q).bind(...a).first<T>();
const terms = (orderId: string) =>
  one('select guarantee_days as days, terms_version as version, inputs_min as "inputsMin", inputs_max as "inputsMax" from orders where id = ?', orderId);
const lineDelivery = (orderId: string) => one('select delivery_min as min, delivery_max as max from order_lines where order_id = ?', orderId);

async function requested() {
  const o = await paidOrder();
  expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: 'pi_1', via: 'webhook' })).toBe('paid');
  return o;
}

describe('order creation freezes the terms', () => {
  it('with no saved settings: 90 days, Terms version 0, inputs 10–20, M delivery 10–10', async () => {
    const o = await withOrder();
    expect(await terms(o.orderId)).toEqual({ days: 90, version: 0, inputsMin: 10, inputsMax: 20 });
    expect(await lineDelivery(o.orderId)).toEqual({ min: 10, max: 10 });
  });

  it('after a Save: the saved guarantee days, the Terms version, inputs and delivery of that save; a later Save leaves the order as it was', async () => {
    const saved = await putSettings((s) => {
      s.guarantee.days = 120;
      s.inputs = { min: 5, max: 15, maxFileMb: 8 };
      s.delivery.M = { min: 8, max: 12 };
    });
    expect(saved.termsVersion).toBe(1);
    const o = await withOrder();
    expect(await terms(o.orderId)).toEqual({ days: 120, version: 1, inputsMin: 5, inputsMax: 15 });
    expect(await lineDelivery(o.orderId)).toEqual({ min: 8, max: 12 });

    const later = await putSettings((s) => (s.guarantee.days = 60));
    expect(later.termsVersion).toBe(2);
    expect(await terms(o.orderId)).toEqual({ days: 120, version: 1, inputsMin: 5, inputsMax: 15 });
    // A price-only Save keeps the Terms version (PF4-2): an order created after it carries version 2.
    await putSettings((s) => {
      s.guarantee.days = 60;
      s.prices.M.USD = 700;
    });
    expect((await terms((await withOrder()).orderId))!.version).toBe(2);
  });

  it('GET /api/orders/:id returns the order\'s own period, Terms version, inputs range and line delivery', async () => {
    const o = await withOrder();
    await putSettings((s) => {
      s.guarantee.days = 60;
      s.inputs = { min: 5, max: 15, maxFileMb: 8 };
      s.delivery.M = { min: 20, max: 30 };
    });
    const d = (await (await call('GET', `/api/orders/${o.orderId}`, undefined, o.cookie)).json()) as Body;
    expect(d).toMatchObject({ guaranteeDays: 90, termsVersion: 0, inputs: { min: 10, max: 20 } });
    expect(d.lines[0].delivery).toEqual({ min: 10, max: 10 });
  });

  it('a row from before the freeze (nulls) reads the live settings for its inputs and delivery', async () => {
    const o = await withOrder();
    await env.DB.prepare('update orders set inputs_min = null, inputs_max = null where id = ?').bind(o.orderId).run();
    await env.DB.prepare('update order_lines set delivery_min = null, delivery_max = null where order_id = ?').bind(o.orderId).run();
    await putSettings((s) => {
      s.inputs = { min: 5, max: 15, maxFileMb: 8 };
      s.delivery.M = { min: 20, max: 30 };
    });
    const d = (await (await call('GET', `/api/orders/${o.orderId}`, undefined, o.cookie)).json()) as Body;
    expect(d.inputs).toEqual({ min: 5, max: 15 });
    expect(d.lines[0].delivery).toEqual({ min: 20, max: 30 });
  });

  it('a custom quote\'s line keeps the quote\'s delivery days', async () => {
    const a = await admin();
    const s = await withOrder();
    const res = await call('POST', '/api/admin/quotes', {
      email: s.email, workflows: 14, aiNodes: 61, amountMinor: 450000, currency: 'USD', deliveryDays: 15, title: 'Support stack',
      validUntil: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10),
    }, a.cookie);
    expect(res.status).toBe(201);
    const { quoteId } = (await res.json()) as { quoteId: string };
    const acc = await call('POST', `/api/quotes/${quoteId}/accept`, { acceptTerms: true }, s.cookie);
    expect(acc.status).toBe(201);
    const { orderId } = (await acc.json()) as { orderId: string };
    expect(await lineDelivery(orderId)).toEqual({ min: 15, max: 15 });
    expect(await terms(orderId)).toEqual({ days: 90, version: 0, inputsMin: 10, inputsMax: 20 });
  });

  it('the admin order detail names the Terms version and its date', async () => {
    const v0 = await withOrder();
    const saved = await putSettings((s) => (s.guarantee.days = 120));
    const v1 = await withOrder();
    const a = await admin();
    const d0 = (await (await call('GET', `/api/admin/orders/${v0.orderId}`, undefined, a.cookie)).json()) as Body;
    expect(d0).toMatchObject({ guaranteeDays: 90, termsVersion: 0, termsDate: null, termsLabel: 'Terms version 0' });
    const d1 = (await (await call('GET', `/api/admin/orders/${v1.orderId}`, undefined, a.cookie)).json()) as Body;
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date(saved.savedAt!));
    expect(d1).toMatchObject({ guaranteeDays: 120, termsVersion: 1, termsDate: day });
    expect(d1.termsLabel).toMatch(/^Terms version 1 of \d{1,2} [A-Z][a-z]+ \d{4}$/);
    expect(d1.lines[0]).toMatchObject({ deliveryMin: 10, deliveryMax: 10 });
  });
});

/* ---------- F-r2: the order is only made on the Terms the client's page showed ---------- */

const demo = () => JSON.parse(readFileSync('tests/fixtures/demo-1-before.json', 'utf8')) as Body;
/** An account with billing and one saved M workflow; `order(body)` posts POST /api/orders for it with `body` added. */
async function orderer() {
  const a = await account();
  const workflow = demo();
  workflow.id = `wf-${Math.random().toString(36).slice(2)}`;
  const up = await call('POST', '/api/workflows', { items: [{ fileName: 'flow.json', workflow }], source: 'upload' }, a.cookie);
  expect(up.status).toBe(200);
  const id = ((await up.json()) as { saved: { id: string }[] }).saved[0]!.id;
  return { ...a, order: (extra: Body) => call('POST', '/api/orders', { workflowIds: [id], currency: 'USD', acceptTerms: true, ...extra }, a.cookie) };
}
/** A custom quote for `email` (admin), returned by id. */
async function quoteFor(email: string): Promise<string> {
  const res = await call('POST', '/api/admin/quotes', {
    email, workflows: 14, aiNodes: 61, amountMinor: 450000, currency: 'USD', deliveryDays: 15, title: 'Support stack',
    validUntil: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10),
  }, (await admin()).cookie);
  expect(res.status).toBe(201);
  return ((await res.json()) as { quoteId: string }).quoteId;
}
const accept = (cookie: string | undefined, id: string, extra: Body) => call('POST', `/api/quotes/${id}/accept`, { acceptTerms: true, ...extra }, cookie);

describe('POST /api/orders checks the Terms version the page showed (F-r2)', () => {
  it('no Save yet: version 0 and a missing version (a page cached from before the check) both make the order', async () => {
    const a = await orderer();
    expect((await a.order({ termsVersion: 0 })).status).toBe(201);
    expect((await a.order({})).status).toBe(201);
    expect(await count('orders where user_id = ?', a.userId)).toBe(2);
  });

  it('after a Save that changes the Terms: the live version makes the order with those terms; an older or missing one is 409 terms_changed and nothing is made', async () => {
    const a = await orderer();
    const saved = await putSettings((s) => (s.guarantee.days = 60));
    expect(saved.termsVersion).toBe(1);
    for (const extra of [{ termsVersion: 0 }, {}, { termsVersion: null }, { termsVersion: '1' }, { termsVersion: 2 }]) {
      const res = await a.order(extra);
      expect(res.status, JSON.stringify(extra)).toBe(409);
      expect(await res.json()).toEqual({ error: 'terms_changed' });
    }
    expect(await count('orders where user_id = ?', a.userId)).toBe(0);
    const res = await a.order({ termsVersion: 1 });
    expect(res.status).toBe(201);
    const { orderId } = (await res.json()) as { orderId: string };
    expect(await terms(orderId)).toMatchObject({ days: 60, version: 1 });
    // A price-only Save keeps the Terms version: a page built before it still orders.
    await putSettings((s) => ((s.guarantee.days = 60), (s.prices.M.USD = 700)));
    expect((await a.order({ termsVersion: 1 })).status).toBe(201);
  });
});

describe('POST /api/quotes/:id/accept checks the Terms version the page showed (F-r2)', () => {
  it('the live version makes the order; another one is 409 terms_changed, no order, and the quote stays open', async () => {
    const a = await account();
    const id = await quoteFor(a.email);
    expect((await accept(a.cookie, id, { termsVersion: 0 })).status).toBe(201);

    const b = await account();
    const qb = await quoteFor(b.email);
    await putSettings((s) => (s.delivery.S = { min: 4, max: 6 }));
    for (const extra of [{ termsVersion: 0 }, {}]) {
      const res = await accept(b.cookie, qb, extra);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'terms_changed' });
    }
    expect(await count('orders where user_id = ?', b.userId)).toBe(0);
    expect((await one('select accepted_order_id as a from quotes where id = ?', qb))!.a).toBeNull();
    const ok = await accept(b.cookie, qb, { termsVersion: 1 });
    expect(ok.status).toBe(201);
    expect(await terms(((await ok.json()) as { orderId: string }).orderId)).toMatchObject({ version: 1 });
  });
});

describe('the inputs emails print the order\'s own range (T2-r2)', () => {
  it('a Save to 5–15 after payment leaves the reminder at 10–20; a row from before the freeze takes 5–15', async () => {
    const o = await requested();
    await putSettings((s) => {
      s.inputs = { min: 5, max: 15, maxFileMb: 8 };
      s.delivery.M = { min: 20, max: 30 };
    });
    testMailer.reset();
    await runEmailJob(env, { template: 'inputs-reminder', orderId: o.orderId });
    const mail = testMailer.sent.find((m) => m.to === o.email)!;
    expect(mail.text).toContain('until we have 10–20 past inputs.');
    expect(mail.text).toContain('Delivery takes 10 working days');
    expect(mail.text).not.toContain('5–15');

    const legacy = await requested();
    await env.DB.prepare('update orders set inputs_min = null, inputs_max = null where id = ?').bind(legacy.orderId).run();
    await env.DB.prepare('update order_lines set delivery_min = null, delivery_max = null where order_id = ?').bind(legacy.orderId).run();
    testMailer.reset();
    await runEmailJob(env, { template: 'inputs-reminder', orderId: legacy.orderId });
    const old = testMailer.sent.find((m) => m.to === legacy.email)!;
    expect(old.text).toContain('until we have 5–15 past inputs.');
    expect(old.text).toContain('Delivery takes 20–30 working days');
  });

  it('email 3 (order confirmed, the inputs request) after a Save to 5–15 still asks for 10–20', async () => {
    const o = await requested();
    await putSettings((s) => (s.inputs = { min: 5, max: 15, maxFileMb: 8 }));
    // The invoice job (queued by markPaid) creates the Holded invoice and queues email 3.
    const { runDueJobs } = await import('../../worker/lib/jobs');
    await runDueJobs(env);
    const mail = testMailer.sent.find((m) => m.to === o.email && /order/i.test(m.subject))!;
    expect(mail.text).toContain('10–20 past inputs for each workflow');
    expect(mail.text).not.toContain('5–15');
  });
});
