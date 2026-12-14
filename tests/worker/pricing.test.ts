// Plan 4, Task 2: the server quote and the orders read the live settings (Review Focus 1). A Save moves the price of every
// new quote and order at once; an order created before it keeps the total stored at creation, and so does its Stripe
// Checkout session.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from './env';
import { call } from './helpers';
import { account, orderRow, putSettings, resetSettings, startCheckout, stripe, useFakes, withOrder, type Body } from './orderSetup';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', `${name}.json`), 'utf8'));

beforeEach(async () => {
  useFakes();
  await resetSettings();
});
afterEach(resetSettings);

async function saved(cookie: string, name: string): Promise<{ id: string; size: string }> {
  const workflow = fixture(name);
  workflow.id = `wf-${Math.random().toString(36).slice(2)}`;
  const res = await call('POST', '/api/workflows', { items: [{ fileName: `${name}.json`, workflow }], source: 'upload' }, cookie);
  expect(res.status).toBe(200);
  const row = ((await res.json()) as { saved: Body[] }).saved[0]!;
  return { id: row.id, size: row.size };
}

describe('prices from settings', () => {
  it('after an admin PUT raising prices.S.USD to 249, a new server quote for an S workflow is 24900 minor', async () => {
    const a = await account('US');
    const w = await saved(a.cookie, 'demo-3-before');
    expect(w.size).toBe('S');
    const before = (await (await call('POST', '/api/orders/quote', { workflowIds: [w.id], currency: 'USD' }, a.cookie)).json()) as Body;
    expect(before.lines[0].unitMinor).toBe(19900);

    await putSettings((s) => (s.prices.S.USD = 249));
    const after = (await (await call('POST', '/api/orders/quote', { workflowIds: [w.id], currency: 'USD' }, a.cookie)).json()) as Body;
    expect(after.lines[0].unitMinor).toBe(24900);
    expect(after.totalMinor).toBe(24900);

    // A new order is priced the same way.
    const res = await call('POST', '/api/orders', { workflowIds: [w.id], currency: 'USD', acceptTerms: true }, a.cookie);
    expect(res.status).toBe(201);
    const { orderId } = (await res.json()) as { orderId: string };
    expect((await orderRow(orderId))!.total_minor).toBe(24900);
  });

  it('Review Focus 1: an order created before the PUT keeps its stored total and its Checkout session amount', async () => {
    const o = await withOrder('US'); // one M line at $690, not subject to VAT: 69000
    const before = await orderRow(o.orderId);
    expect(before!.total_minor).toBe(69000);

    await putSettings((s) => ((s.prices.M.USD = 990), (s.prices.S.USD = 249)));
    // The Save is live: the same workflow quoted now costs the new price…
    const lineOf = await env.DB.prepare('select workflow_id as w from order_lines where order_id = ?').bind(o.orderId).first<{ w: string }>();
    const now = (await (await call('POST', '/api/orders/quote', { workflowIds: [lineOf!.w], currency: 'USD' }, o.cookie)).json()) as Body;
    expect(now.totalMinor).toBe(99000);
    // …but the order made before it is charged what it stored.
    const sid = await startCheckout(o.cookie, o.orderId);
    const session = stripe.sessions.get(sid)!;
    expect(session.amount_total).toBe(69000);
    const req = stripe.requests.find((r: Body) => r.path === '/v1/checkout/sessions' && r.method === 'POST');
    expect(req!.params.line_items.map((l: Body) => l.price_data.unit_amount)).toEqual(['69000']);
    const after = await orderRow(o.orderId);
    expect(after!.total_minor).toBe(69000);
    expect(after!.net_minor).toBe(69000);
    const lines = (await env.DB.prepare('select unit_minor as u, amount_minor as a from order_lines where order_id = ?').bind(o.orderId).all<Body>()).results;
    expect(lines).toEqual([{ u: 69000, a: 69000 }]);
  });

  it('a currency the settings no longer offer for every size is refused (400 bad_currency)', async () => {
    const a = await account('GB');
    const w = await saved(a.cookie, 'demo-3-before');
    await putSettings((s) => (s.prices.L.GBP = null));
    const res = await call('POST', '/api/orders/quote', { workflowIds: [w.id], currency: 'GBP' }, a.cookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'bad_currency' });
  });

  it('the guarantee threshold of a new quote is the saved minimum spend', async () => {
    const a = await account('US');
    const w = await saved(a.cookie, 'demo-3-before');
    const spend = (await (await call('POST', '/api/orders/quote', { workflowIds: [w.id], currency: 'USD', statedMonthlySpend: 400 }, a.cookie)).json()) as Body;
    expect(spend.lines[0].guarantee).toMatchObject({ minMinor: 30000, offered: true });
    await putSettings((s) => (s.guarantee.minSpend.S = 500));
    const raised = (await (await call('POST', '/api/orders/quote', { workflowIds: [w.id], currency: 'USD', statedMonthlySpend: 400 }, a.cookie)).json()) as Body;
    expect(raised.lines[0].guarantee).toMatchObject({ minMinor: 50000, offered: false });
  });
});
