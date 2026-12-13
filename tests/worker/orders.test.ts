// Plan 3, Task 5: the server quote, the guarantee basis, order creation and the status map.
// POST /api/orders/quote and POST /api/orders price everything on the server; the browser never sends a price.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import { call as envCall, env, NO_NETWORK } from './env';
import { call, signIn } from './helpers';
import { subscribe, type LiveEvent } from '../../worker/lib/bus';
import type { Env } from '../../worker/env';
import { jsonError } from '../../worker/lib/http';
import { ALLOWED, OrderNotFoundError, TransitionError, loadOwnOrder, onTransition, transition } from '../../worker/lib/orders';
import { serverQuote } from '../../worker/lib/pricing';
import { hmacHex } from '../../worker/lib/codes';
import { ORDERS_PER_HOUR, QUOTES_PER_HOUR } from '../../worker/routes/orders';
import { taxForLines } from '../../worker/lib/tax';
import { ORDER_STATUSES, type OrderStatus } from '../../worker/lib/orderStatus';
import { estimatedMonthlySpend } from '../../src/lib/spend';
import { scanWorkflow } from '../../src/lib/scanner/scan';
import { currencyFor } from '../../src/lib/currency';

type Body = Record<string, any>;
const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', `${name}.json`), 'utf8'));

let viesCalls = 0;
let viesAnswer: 'valid' | 'invalid' | 'down' | 'timeout' = 'valid';
/** Runs inside the VIES call, before the answer: a test's concurrent billing save. */
let onViesCall: (() => Promise<void>) | null = null;
const OUTBOUND: Env['OUTBOUND'] = {
  ...NO_NETWORK,
  fetch: async (input, init) => {
    if (!String(input).endsWith('/check-vat-number')) throw new Error(`unexpected outbound call: ${String(input)}`);
    viesCalls += 1;
    await onViesCall?.();
    if (viesAnswer === 'down') return new Response('{}', { status: 503 });
    // What AbortSignal.timeout(5 s) does to the fetch.
    if (viesAnswer === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    // Like VIES: a consultation number only when the request names a requester (DATONUM_VAT_ID set).
    const requestIdentifier = JSON.parse(String(init?.body)).requesterNumber ? 'WAPIAAAAW7654321' : '';
    return new Response(JSON.stringify({ valid: viesAnswer === 'valid', requestIdentifier }), { status: 200, headers: { 'content-type': 'application/json' } });
  },
};

beforeEach(async () => {
  viesCalls = 0;
  viesAnswer = 'valid';
  onViesCall = null;
  env.OUTBOUND = OUTBOUND;
  env.DATONUM_VAT_ID = '';
  env.FEATURES = { orders: true, billing: true, n8n: true };
});

const userIdOf = async (email: string) => (await env.DB.prepare('select id from users where email = ?').bind(email).first<{ id: string }>())!.id;

/** Saves one fixture to the account (a distinct `id` makes a distinct workflow key) and returns the row id. */
async function seed(cookie: string, name: string, wfId?: string): Promise<string> {
  const workflow = fixture(name);
  if (wfId) workflow.id = wfId;
  const res = await call('POST', '/api/workflows', { items: [{ fileName: `${name}.json`, workflow }], source: 'upload' }, cookie);
  expect(res.status).toBe(200);
  return ((await res.json()) as { saved: { id: string }[] }).saved[0]!.id;
}

/** A billing row written directly, so a test controls viesValid. */
async function billing(userId: string, o: { country: string; vatId?: string | null; viesValid?: boolean | null; company?: string; currency?: string }) {
  await env.DB.prepare(
    `insert into billing (user_id, company_name, vat_id, vies_valid, billing_email, country, address_line1, city, postcode, currency, updated_at)
     values (?, ?, ?, ?, 'ap@acme.example', ?, '1 Street', 'Town', '1000', ?, 1)
     on conflict (user_id) do update set company_name = excluded.company_name, vat_id = excluded.vat_id, vies_valid = excluded.vies_valid,
       country = excluded.country, currency = excluded.currency`,
  ).bind(userId, o.company ?? 'Acme Ltd', o.vatId ?? null, o.viesValid ?? null, o.country, o.currency ?? currencyFor(o.country)).run();
}

/** A signed-in account with billing details (US, so USD, unless given; the currency follows the country unless given). */
async function account(country = 'US', extra: { vatId?: string | null; viesValid?: boolean | null; currency?: string } = {}) {
  const s = await signIn();
  const userId = await userIdOf(s.email);
  await billing(userId, { country, ...extra });
  return { ...s, userId };
}

const quote = (cookie: string, b: Body) => call('POST', '/api/orders/quote', b, cookie);
const create = (cookie: string, b: Body) => call('POST', '/api/orders', b, cookie);

describe('orders: access', () => {
  it('needs a session', async () => {
    expect((await call('POST', '/api/orders/quote', { workflowIds: ['x'], currency: 'USD' })).status).toBe(401);
    expect((await call('POST', '/api/orders', { workflowIds: ['x'], currency: 'USD', acceptTerms: true })).status).toBe(401);
  });
  it('is 404 when the orders feature is off', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'demo-1-before');
    env.FEATURES = { orders: false, billing: true, n8n: true };
    expect((await quote(a.cookie, { workflowIds: [id], currency: 'USD' })).status).toBe(404);
    expect((await create(a.cookie, { workflowIds: [id], currency: 'USD', acceptTerms: true })).status).toBe(404);
    expect(await env.DB.prepare('select count(*) as n from orders where user_id = ?').bind(a.userId).first<number>('n')).toBe(0);
  });
});

describe('server prices only', () => {
  it('ignores price, amount and guarantee fields in the body', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'demo-1-before');
    const clean = (await (await quote(a.cookie, { workflowIds: [id], currency: 'USD' })).json()) as Body;
    const junk = { price: 1, amount: 1, amountMinor: 1, totalMinor: 1, unitMinor: 1, guarantee: { offered: true }, lines: [{ workflowId: id, unitMinor: 1 }] };
    const res = await quote(a.cookie, { workflowIds: [id], currency: 'USD', ...junk });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(clean);
    expect(clean).toMatchObject({ subtotalMinor: 69000, netMinor: 69000, taxMinor: 0, totalMinor: 69000 });
    expect(clean.lines[0]).toMatchObject({ workflowId: id, size: 'M', unitMinor: 69000, amountMinor: 69000, taxMinor: 0 });
    expect(clean.lines[0].guarantee.offered).toBe(false);

    const made = await create(a.cookie, { workflowIds: [id], currency: 'USD', acceptTerms: true, ...junk });
    expect(made.status).toBe(201);
    const { orderId } = (await made.json()) as { orderId: string };
    const o = await env.DB.prepare('select subtotal_minor as s, net_minor as n, total_minor as t from orders where id = ?').bind(orderId).first<Body>();
    expect(o).toEqual({ s: 69000, n: 69000, t: 69000 });
    const l = await env.DB.prepare('select unit_minor as u, amount_minor as a, guarantee_offered as g from order_lines where order_id = ?').bind(orderId).first<Body>();
    expect(l).toEqual({ u: 69000, a: 69000, g: false });
  });

  it("another user's workflow id is 404, on the quote and on create", async () => {
    const a = await account();
    const b = await account();
    const theirs = await seed(b.cookie, 'demo-1-before');
    const mine = await seed(a.cookie, 'demo-2-before');
    for (const ids of [[theirs], [mine, theirs], ['nope']]) {
      const q = await quote(a.cookie, { workflowIds: ids, currency: 'USD' });
      expect(q.status).toBe(404);
      expect(await q.json()).toEqual({ error: 'not_found' });
      expect((await create(a.cookie, { workflowIds: ids, currency: 'USD', acceptTerms: true })).status).toBe(404);
    }
    expect(await env.DB.prepare('select count(*) as n from orders where user_id = ?').bind(a.userId).first<number>('n')).toBe(0);
  });

  it('a custom-size, no-AI or hotspot-free workflow is 400 not_orderable', async () => {
    const a = await account();
    const noAi = await seed(a.cookie, 'with-secrets');
    const calm = await seed(a.cookie, 'demo-2-after');
    const custom = await seed(a.cookie, 'demo-1-before');
    await env.DB.prepare("update workflows set size = 'custom' where id = ?").bind(custom).run();
    for (const id of [noAi, calm, custom]) {
      const q = await quote(a.cookie, { workflowIds: [id], currency: 'USD' });
      expect(q.status).toBe(400);
      expect(await q.json()).toEqual({ error: 'not_orderable' });
      expect((await create(a.cookie, { workflowIds: [id], currency: 'USD', acceptTerms: true })).status).toBe(400);
    }
  });

  it('3 workflows: every line at list price in minor units; total = sum of lines + per-line tax', async () => {
    const a = await account('ES');
    const ids = [await seed(a.cookie, 'demo-3-before'), await seed(a.cookie, 'demo-1-before'), await seed(a.cookie, 'gemini-classifier')];
    const q = (await (await quote(a.cookie, { workflowIds: ids, currency: 'EUR' })).json()) as Body;
    expect(q.lines.map((l: Body) => [l.size, l.unitMinor, l.amountMinor])).toEqual([
      ['S', 17900, 17900],
      ['M', 63900, 63900],
      ['S', 17900, 17900],
    ]);
    expect(q.lines.map((l: Body) => l.taxMinor)).toEqual([3759, 13419, 3759]);
    expect(q.subtotalMinor).toBe(99700);
    expect(q.netMinor).toBe(99700);
    expect(q.taxMinor).toBe(3759 + 13419 + 3759);
    expect(q.totalMinor).toBe(q.netMinor + q.taxMinor);
    expect(q.tax).toEqual({ kind: 'spanish-vat', ratePct: 21, note: null });
  });

  it('€639 M is unit_minor 63900 on the order line', async () => {
    const a = await account('DE');
    const id = await seed(a.cookie, 'demo-1-before');
    const made = await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true });
    expect(made.status).toBe(201);
    const { orderId } = (await made.json()) as { orderId: string };
    expect(await env.DB.prepare('select unit_minor as u from order_lines where order_id = ?').bind(orderId).first<number>('u')).toBe(63900);
    expect(await env.DB.prepare('select currency from orders where id = ?').bind(orderId).first<string>('currency')).toBe('EUR');
  });

  it('a currency outside availableCurrencies() is 400', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'demo-1-before');
    for (const currency of ['JPY', 'usd', null, 5]) {
      expect((await quote(a.cookie, { workflowIds: [id], currency })).status).toBe(400);
      expect((await create(a.cookie, { workflowIds: [id], currency, acceptTerms: true })).status).toBe(400);
    }
  });

  it('bad workflowIds or a bad stated spend are 400', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'demo-1-before');
    for (const b of [{ workflowIds: [] }, { workflowIds: 'x' }, { workflowIds: [id, id] }, { workflowIds: [5] }, { workflowIds: [id], statedMonthlySpend: -1 }, { workflowIds: [id], statedMonthlySpend: 'lots' }]) {
      expect((await quote(a.cookie, { currency: 'USD', ...b })).status).toBe(400);
    }
  });
});

describe('tax per line (P7)', () => {
  it('taxForLines rounds each line, then adds', () => {
    expect(taxForLines([44965, 44965, 44965, 44965, 44965], 21)).toEqual({ perLine: [9443, 9443, 9443, 9443, 9443], total: 47215 });
    expect(taxForLines([1000, 2000], 0)).toEqual({ perLine: [0, 0], total: 0 });
    expect(taxForLines([], 21)).toEqual({ perLine: [], total: 0 });
  });

  it('five GBP M lines with spanish-vat: per-line tax 11,109, taxMinor 55,545, on the quote and on the frozen order', async () => {
    // A GBP billing row with Spanish VAT, written directly (PUT /api/billing sets EUR for Spain).
    const a = await account('ES', { currency: 'GBP' });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await seed(a.cookie, 'demo-1-before', `wf-gbp-${i}`));
    const q = (await (await quote(a.cookie, { workflowIds: ids, currency: 'GBP' })).json()) as Body;
    expect(q.lines.map((l: Body) => l.amountMinor)).toEqual([52900, 52900, 52900, 52900, 52900]);
    expect(q.lines.map((l: Body) => l.taxMinor)).toEqual([11109, 11109, 11109, 11109, 11109]);
    expect(q.taxMinor).toBe(55545);
    expect(q.totalMinor).toBe(264500 + 55545);

    const { orderId } = (await (await create(a.cookie, { workflowIds: ids, currency: 'GBP', acceptTerms: true })).json()) as { orderId: string };
    const o = await env.DB.prepare('select tax_minor as t, total_minor as total, tax_kind as k, tax_rate_pct as r from orders where id = ?').bind(orderId).first<Body>();
    expect(o).toEqual({ t: 55545, total: 320045, k: 'spanish-vat', r: 21 });
    const lines = await env.DB.prepare('select tax_minor as t from order_lines where order_id = ? order by id').bind(orderId).all<{ t: number }>();
    expect(lines.results.map((r) => r.t)).toEqual([11109, 11109, 11109, 11109, 11109]);
  });
});

describe('the guarantee basis', () => {
  it('a stated spend on an L line is never offered', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'three-agents-l');
    const q = (await (await quote(a.cookie, { workflowIds: [id], currency: 'USD', statedMonthlySpend: 50000 })).json()) as Body;
    expect(q.lines[0].size).toBe('L');
    expect(q.lines[0].guarantee).toEqual({ minMinor: null, offered: false, basis: 'stated', monthlyMinor: 5000000 });
  });

  it('stated 1000 on M is offered, basis stated; 999 is not', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'demo-2-before');
    const q = (await (await quote(a.cookie, { workflowIds: [id], currency: 'USD', statedMonthlySpend: 1000 })).json()) as Body;
    expect(q.lines[0].guarantee).toEqual({ minMinor: 100000, offered: true, basis: 'stated', monthlyMinor: 100000 });
    const low = (await (await quote(a.cookie, { workflowIds: [id], currency: 'USD', statedMonthlySpend: 999 })).json()) as Body;
    expect(low.lines[0].guarantee.offered).toBe(false);
    // QA1: the same number in the order's currency, no FX.
    const de = await account('DE');
    const deId = await seed(de.cookie, 'demo-2-before');
    const eur = (await (await quote(de.cookie, { workflowIds: [deId], currency: 'EUR', statedMonthlySpend: 1000 })).json()) as Body;
    expect(eur.lines[0].guarantee).toMatchObject({ offered: true, minMinor: 100000 });
  });

  it('a dollar-view estimate of $320 on S is offered, basis estimate', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'demo-3-before');
    const wf = fixture('demo-3-before');
    const perMillion = estimatedMonthlySpend(wf, scanWorkflow(wf), 1_000_000, null)!;
    const runs = Math.round((320 / perMillion) * 1_000_000);
    expect(runs).toBeGreaterThan(0);
    expect((await call('PATCH', `/api/workflows/${id}`, { runsPerMonth: runs }, a.cookie)).status).toBe(200);
    const q = (await (await quote(a.cookie, { workflowIds: [id], currency: 'USD' })).json()) as Body;
    expect(q.lines[0].size).toBe('S');
    expect(q.lines[0].guarantee).toMatchObject({ minMinor: 30000, offered: true, basis: 'estimate' });
    expect(Math.abs(q.lines[0].guarantee.monthlyMinor - 32000)).toBeLessThan(100);
    // A higher stated figure wins the basis; a lower one does not.
    const stated = (await (await quote(a.cookie, { workflowIds: [id], currency: 'USD', statedMonthlySpend: 5000 })).json()) as Body;
    expect(stated.lines[0].guarantee).toMatchObject({ basis: 'stated', monthlyMinor: 500000, offered: true });
    const lower = (await (await quote(a.cookie, { workflowIds: [id], currency: 'USD', statedMonthlySpend: 10 })).json()) as Body;
    expect(lower.lines[0].guarantee.basis).toBe('estimate');
  });

  it('runs read from n8n executions count with basis n8n', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'demo-2-before');
    await env.DB.prepare('update workflows set n8n_runs_per_month = 2000000 where id = ?').bind(id).run();
    const q = (await (await quote(a.cookie, { workflowIds: [id], currency: 'USD' })).json()) as Body;
    expect(q.lines[0].guarantee.basis).toBe('n8n');
    expect(q.lines[0].guarantee.monthlyMinor).toBeGreaterThan(0);
  });

  it('no spend known: not offered, no basis', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'demo-1-before');
    const q = (await (await quote(a.cookie, { workflowIds: [id], currency: 'USD' })).json()) as Body;
    expect(q.lines[0].guarantee).toEqual({ minMinor: 100000, offered: false, basis: null, monthlyMinor: null });
  });

  it('the guarantee is frozen on the order line', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'demo-2-before');
    const { orderId } = (await (await create(a.cookie, { workflowIds: [id], currency: 'USD', statedMonthlySpend: 1200, acceptTerms: true })).json()) as { orderId: string };
    const l = await env.DB.prepare('select guarantee_min_minor as m, guarantee_offered as o, spend_basis as b, spend_monthly_minor as s, kind, size from order_lines where order_id = ?').bind(orderId).first<Body>();
    expect(l).toEqual({ m: 100000, o: true, b: 'stated', s: 120000, kind: 'fix', size: 'M' });
  });
});

describe('POST /api/orders', () => {
  it('needs acceptTerms: true', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'demo-1-before');
    for (const acceptTerms of [undefined, false, 'yes', 1]) {
      const res = await create(a.cookie, { workflowIds: [id], currency: 'USD', acceptTerms });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'terms_required' });
    }
    expect(await env.DB.prepare('select count(*) as n from orders where user_id = ?').bind(a.userId).first<number>('n')).toBe(0);
  });

  it('no billing details is 409 billing_required (create and quote)', async () => {
    const s = await signIn();
    const id = await seed(s.cookie, 'demo-1-before');
    for (const res of [await create(s.cookie, { workflowIds: [id], currency: 'USD', acceptTerms: true }), await quote(s.cookie, { workflowIds: [id], currency: 'USD' })]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'billing_required' });
    }
  });

  it('creates the order in pending_payment with frozen lines, totals, snapshot, an event and the unpaid timer; publishes ids only', async () => {
    const a = await account('GB');
    const ids = [await seed(a.cookie, 'demo-1-before'), await seed(a.cookie, 'demo-3-before')];
    const got: LiveEvent[] = [];
    const off = subscribe({ userId: a.userId, sessionHash: 's', isAdmin: false }, (e) => got.push(e));
    const before = Date.now();
    let orderId: string;
    try {
      const res = await create(a.cookie, { workflowIds: ids, currency: 'GBP', acceptTerms: true });
      expect(res.status).toBe(201);
      const body = (await res.json()) as Body;
      expect(Object.keys(body)).toEqual(['orderId']);
      orderId = body.orderId;
      expect(got).toEqual([{ type: 'order', orderId, status: 'pending_payment', change: 'status' }]);
    } finally {
      off();
    }
    const o = await env.DB.prepare('select * from orders where id = ?').bind(orderId).first<Body>();
    expect(o).toMatchObject({
      user_id: a.userId, status: 'pending_payment', currency: 'GBP', subtotal_minor: 52900 + 14900, net_minor: 67800,
      tax_kind: 'not-subject', tax_rate_pct: 0, tax_minor: 0, total_minor: 67800, uses_n8n: false,
    });
    expect(o!.number).toBeGreaterThanOrEqual(1001);
    expect(o!.accepted_terms_at).toBeGreaterThanOrEqual(before);
    expect(o!.created_at).toBeGreaterThanOrEqual(before);
    expect(o!.billing_snapshot).toMatchObject({ companyName: 'Acme Ltd', country: 'GB', vatId: null, viesValid: null, billingEmail: 'ap@acme.example', tax: { kind: 'not-subject', ratePct: 0 } });
    const lines = await env.DB.prepare('select workflow_id as w, name, size, unit_minor as u, amount_minor as a, tax_minor as t from order_lines where order_id = ? order by id').bind(orderId).all<Body>();
    expect(lines.results).toEqual([
      { w: ids[0], name: 'demo-1-before.json', size: 'M', u: 52900, a: 52900, t: 0 },
      { w: ids[1], name: 'demo-3-before.json', size: 'S', u: 14900, a: 14900, t: 0 },
    ]);
    const ev = await env.DB.prepare('select actor, from_status as f, to_status as t from order_events where order_id = ?').bind(orderId).all<Body>();
    expect(ev.results).toEqual([{ actor: 'client', f: null, t: 'pending_payment' }]);
    const job = await env.DB.prepare("select kind, payload, dedupe_key as k, run_at as r, status from jobs where dedupe_key = ?").bind(`unpaid:${orderId}`).first<Body>();
    expect(job).toMatchObject({ kind: 'order-timer', payload: { action: 'remove-unpaid', orderId }, k: `unpaid:${orderId}`, status: 'queued' });
    expect(job!.r - o!.created_at).toBe(30 * 24 * 3600 * 1000);
  });

  it('billing with viesValid null: VIES called once on create (stored on billing and in the snapshot), never on the quote', async () => {
    const a = await account('DE', { vatId: 'DE123456789', viesValid: null });
    const id = await seed(a.cookie, 'demo-1-before');
    const q = (await (await quote(a.cookie, { workflowIds: [id], currency: 'EUR' })).json()) as Body;
    expect(viesCalls).toBe(0);
    // P43: null counts as not valid on the preview.
    expect(q.tax.kind).toBe('spanish-vat');
    await serverQuote(env, a.userId, { workflowIds: [id], currency: 'EUR' });
    expect(viesCalls).toBe(0);

    const { orderId } = (await (await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true })).json()) as { orderId: string };
    expect(viesCalls).toBe(1);
    const b = await env.DB.prepare('select vies_valid as v, vies_checked_at as at from billing where user_id = ?').bind(a.userId).first<Body>();
    expect(b!.v).toBe(true);
    expect(b!.at).toBeGreaterThan(0);
    const o = await env.DB.prepare('select tax_kind as k, tax_minor as t, billing_snapshot as s from orders where id = ?').bind(orderId).first<Body>();
    expect(o!.k).toBe('reverse-charge');
    expect(o!.t).toBe(0);
    expect(o!.s).toMatchObject({ vatId: 'DE123456789', viesValid: true, tax: { kind: 'reverse-charge', note: 'Inversión del sujeto pasivo' } });

    // A known answer is not asked again.
    await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true });
    expect(viesCalls).toBe(1);
  });

  it('QA44: VIES times out on create for an EU business with a VAT number: 503 vies_unavailable, no order, no job', async () => {
    const a = await account('FR', { vatId: 'FR12345678901', viesValid: null });
    const id = await seed(a.cookie, 'demo-1-before');
    viesAnswer = 'timeout';
    const jobs = await env.DB.prepare('select count(*) as n from jobs').first<number>('n');
    const res = await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'vies_unavailable' });
    expect(viesCalls).toBe(1);
    expect(await env.DB.prepare('select count(*) as n from orders where user_id = ?').bind(a.userId).first<number>('n')).toBe(0);
    expect(await env.DB.prepare('select count(*) as n from jobs').first<number>('n')).toBe(jobs);
    expect(await env.DB.prepare('select vies_valid as v from billing where user_id = ?').bind(a.userId).first<boolean | null>('v')).toBeNull();
    // A VIES that answers with an error status is the same.
    viesAnswer = 'down';
    expect((await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true })).status).toBe(503);
    // The preview never calls VIES and still prices it with 21% (P43).
    const q = (await (await quote(a.cookie, { workflowIds: [id], currency: 'EUR' })).json()) as Body;
    expect(q.tax.kind).toBe('spanish-vat');
    expect(viesCalls).toBe(2);
    // VIES back and valid: the order is frozen without Spanish VAT.
    viesAnswer = 'valid';
    const made = await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true });
    expect(made.status).toBe(201);
    const { orderId } = (await made.json()) as { orderId: string };
    expect(await env.DB.prepare('select tax_kind as k, tax_minor as t, total_minor as total, net_minor as n from orders where id = ?').bind(orderId).first<Body>())
      .toEqual({ k: 'reverse-charge', t: 0, total: q.netMinor, n: q.netMinor });
  });

  it('C7: the answer is stored with its consultation number', async () => {
    env.DATONUM_VAT_ID = 'ES12345678Z';
    const a = await account('DE', { vatId: 'DE123456789', viesValid: null });
    const id = await seed(a.cookie, 'demo-1-before');
    const { orderId } = (await (await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true })).json()) as { orderId: string };
    expect(await env.DB.prepare('select vies_valid as v, vies_request_id as r from billing where user_id = ?').bind(a.userId).first<Body>())
      .toEqual({ v: true, r: 'WAPIAAAAW7654321' });
    const o = await env.DB.prepare('select billing_snapshot as s from orders where id = ?').bind(orderId).first<Body>();
    expect(o!.s).toMatchObject({ viesValid: true, viesRequestId: 'WAPIAAAAW7654321' });
  });

  it('C7 reloaded row still unknown', async () => {
    const a = await account('DE', { vatId: 'DE123456789', viesValid: null });
    const id = await seed(a.cookie, 'demo-1-before');
    // VIES answers for DE123456789, but a save with another number (VIES unanswered) lands before the reload.
    onViesCall = async () => {
      await env.DB.prepare('update billing set vat_id = ?, vies_valid = null, vies_checked_at = null where user_id = ?').bind('DE987654321', a.userId).run();
    };
    const res = await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'vies_unavailable' });
    expect(viesCalls).toBe(1);
    expect(await env.DB.prepare('select count(*) as n from orders where user_id = ?').bind(a.userId).first<number>('n')).toBe(0);
    // The answer for the old number was not written onto the new one.
    expect(await env.DB.prepare('select vat_id as id, vies_valid as v from billing where user_id = ?').bind(a.userId).first<Body>()).toEqual({ id: 'DE987654321', v: null });
  });

  it('QA44: a VAT number VIES says is invalid still orders, with 21% Spanish VAT (only an unanswered check refuses)', async () => {
    const a = await account('FR', { vatId: 'FR12345678901', viesValid: null });
    viesAnswer = 'invalid';
    const id = await seed(a.cookie, 'demo-1-before');
    const { orderId } = (await (await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true })).json()) as { orderId: string };
    const o = await env.DB.prepare('select tax_kind as k, tax_minor as t from orders where id = ?').bind(orderId).first<Body>();
    expect(o).toEqual({ k: 'spanish-vat', t: 13419 });
  });

  it('Spanish and non-EU accounts never call VIES', async () => {
    for (const country of ['ES', 'US']) {
      const a = await account(country, { vatId: country === 'ES' ? 'ESB12345678' : 'US123', viesValid: null });
      const id = await seed(a.cookie, 'demo-1-before');
      expect((await create(a.cookie, { workflowIds: [id], currency: currencyFor(country), acceptTerms: true })).status).toBe(201);
    }
    expect(viesCalls).toBe(0);
  });
});

describe('private orders (plan 3b, Task 4): the consent to start at once', () => {
  const CONSENT = '2026-12-13';
  /** A signed-in private person (Ana López) with billing details in `country`. */
  async function person(country = 'ES') {
    const s = await signIn();
    const userId = await userIdOf(s.email);
    await env.DB.prepare(
      `insert into billing (user_id, kind, full_name, billing_email, country, address_line1, city, postcode, currency, updated_at)
       values (?, 'private', 'Ana López', 'ana@example.com', ?, 'Calle 1', 'Alicante', '03001', ?, 1)`,
    ).bind(userId, country, currencyFor(country)).run();
    return { ...s, userId };
  }
  const consentOf = (orderId: string) =>
    env.DB.prepare('select withdrawal_consent_at as at, withdrawal_consent_version as v, withdrawn_at as w from orders where id = ?').bind(orderId).first<Body>();
  const ordersOf = (userId: string) => env.DB.prepare('select count(*) as n from orders where user_id = ?').bind(userId).first<number>('n');

  it('private order needs consent: none or an old version is 400 withdrawal_consent_required (no order); the current one is recorded', async () => {
    const a = await person();
    const id = await seed(a.cookie, 'demo-1-before');
    for (const extra of [{}, { withdrawalConsent: '2026-01-01' }, { withdrawalConsent: true }, { withdrawalConsent: null }]) {
      const res = await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true, ...extra });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'withdrawal_consent_required' });
    }
    expect(await ordersOf(a.userId)).toBe(0);
    // The terms come first: no acceptTerms is still terms_required.
    expect(await (await create(a.cookie, { workflowIds: [id], currency: 'EUR', withdrawalConsent: CONSENT })).json()).toEqual({ error: 'terms_required' });

    const before = Date.now();
    const res = await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true, withdrawalConsent: CONSENT });
    expect(res.status).toBe(201);
    const { orderId } = (await res.json()) as { orderId: string };
    const c = await consentOf(orderId);
    expect(c!.at).toBeGreaterThanOrEqual(before);
    expect(c!.at).toBeLessThanOrEqual(Date.now());
    expect(c!.v).toBe(CONSENT);
    expect(c!.w).toBeNull();
  });

  it('the consent is judged on the row frozen: billing switched to private during the VIES call → 400 withdrawal_consent_required, no order', async () => {
    const a = await account('DE', { vatId: 'DE123456789', viesValid: null });
    const id = await seed(a.cookie, 'demo-1-before');
    onViesCall = async () => {
      await env.DB.prepare(
        "update billing set kind = 'private', full_name = 'Ana López', company_name = null, vat_id = null, vies_valid = null, vies_request_id = null where user_id = ?",
      ).bind(a.userId).run();
    };
    const res = await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true });
    expect(viesCalls).toBe(1);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'withdrawal_consent_required' });
    expect(await ordersOf(a.userId)).toBe(0);
    // With the consent the same switch orders as a private person, with the consent recorded.
    await env.DB.prepare("update billing set kind = 'business', full_name = null, company_name = 'Acme GmbH', vat_id = 'DE123456789' where user_id = ?").bind(a.userId).run();
    const ok = await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true, withdrawalConsent: CONSENT });
    expect(ok.status).toBe(201);
    const { orderId } = (await ok.json()) as { orderId: string };
    expect((await consentOf(orderId))!.v).toBe(CONSENT);
    expect((await env.DB.prepare('select billing_snapshot as s from orders where id = ?').bind(orderId).first<Body>())!.s).toMatchObject({ kind: 'private', fullName: 'Ana López' });
  });

  it('business order ignores consent: with or without the field, 201 and both columns null', async () => {
    const a = await account('ES');
    const id = await seed(a.cookie, 'demo-1-before');
    for (const extra of [{}, { withdrawalConsent: CONSENT }]) {
      const res = await create(a.cookie, { workflowIds: [id], currency: 'EUR', acceptTerms: true, ...extra });
      expect(res.status).toBe(201);
      const { orderId } = (await res.json()) as { orderId: string };
      expect(await consentOf(orderId)).toEqual({ at: null, v: null, w: null });
    }
  });

  it('order freezes the buyer at creation: a private snapshot with Spanish VAT per line, unchanged when billing becomes a business', async () => {
    const a = await person('ES');
    const ids = [await seed(a.cookie, 'demo-1-before'), await seed(a.cookie, 'demo-3-before')];
    const { orderId } = (await (await create(a.cookie, { workflowIds: ids, currency: 'EUR', acceptTerms: true, withdrawalConsent: CONSENT })).json()) as { orderId: string };
    const o = await env.DB.prepare('select * from orders where id = ?').bind(orderId).first<Body>();
    expect(o!.billing_snapshot).toMatchObject({ kind: 'private', fullName: 'Ana López', companyName: null, vatId: null, viesValid: null, tax: { kind: 'spanish-vat', ratePct: 21 } });
    const { perLine, total } = taxForLines([63900, 17900], 21);
    expect(o).toMatchObject({ tax_kind: 'spanish-vat', tax_rate_pct: 21, net_minor: 81800, tax_minor: total, total_minor: 81800 + total });
    const lines = await env.DB.prepare('select tax_minor as t from order_lines where order_id = ? order by id').bind(orderId).all<{ t: number }>();
    expect(lines.results.map((r) => r.t)).toEqual(perLine);

    await env.DB.prepare("update billing set kind = 'business', full_name = null, company_name = 'Ana SL' where user_id = ?").bind(a.userId).run();
    const after = await env.DB.prepare('select billing_snapshot as s from orders where id = ?').bind(orderId).first<Body>();
    expect(after!.s).toEqual(o!.billing_snapshot);
    const detail = (await (await call('GET', `/api/orders/${orderId}`, undefined, a.cookie)).json()) as Body;
    expect(detail).toMatchObject({ buyerKind: 'private', buyerName: 'Ana López', withdrawnAt: null, billingEmail: 'ana@example.com' });
    expect(detail).not.toHaveProperty('companyName');
  });

  it('GET /api/orders returns buyer: the billing row\'s kind now, null without one; and the account email (Task 6)', async () => {
    const s = await signIn();
    expect(((await (await call('GET', '/api/orders', undefined, s.cookie)).json()) as Body).buyer).toBeNull();
    const p = await person();
    expect(((await (await call('GET', '/api/orders', undefined, p.cookie)).json()) as Body).buyer).toBe('private');
    const b = await account();
    const list = (await (await call('GET', '/api/orders', undefined, b.cookie)).json()) as Body;
    expect(list).toEqual({ orders: [], quotes: [], buyer: 'business', email: b.email });
  });
});

describe('final fix 2: per-account limits', () => {
  it('POST /api/orders: 30 an hour per account, then 429 too_many with Retry-After; another account is not affected', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'demo-1-before');
    for (let i = 0; i < ORDERS_PER_HOUR; i++) expect((await create(a.cookie, { workflowIds: [id], currency: 'USD', acceptTerms: true })).status).toBe(201);
    const res = await create(a.cookie, { workflowIds: [id], currency: 'USD', acceptTerms: true });
    expect(res.status).toBe(429);
    const b = (await res.json()) as Body;
    expect(b.error).toBe('too_many');
    expect(b.retryAfter).toBeGreaterThan(0);
    expect(res.headers.get('retry-after')).toBe(String(b.retryAfter));
    expect(await env.DB.prepare('select count(*) as n from orders where user_id = ?').bind(a.userId).first<number>('n')).toBe(ORDERS_PER_HOUR);
    const other = await account();
    const theirs = await seed(other.cookie, 'demo-1-before');
    expect((await create(other.cookie, { workflowIds: [theirs], currency: 'USD', acceptTerms: true })).status).toBe(201);
  });

  it('POST /api/orders/quote: 300 an hour per account, then 429 too_many', async () => {
    expect(ORDERS_PER_HOUR).toBe(30);
    expect(QUOTES_PER_HOUR).toBe(300);
    const a = await account();
    const id = await seed(a.cookie, 'demo-1-before');
    // 299 earlier quotes in the window (the stored key is the hmac of `quote:{userId}`, as reserveKeySlot writes it).
    const key = await hmacHex(env.CODE_PEPPER, `quote:${a.userId}`);
    const now = Date.now();
    for (let i = 0; i < QUOTES_PER_HOUR - 1; i++) await env.DB.prepare('insert into rate_events (key, at) values (?, ?)').bind(key, now - 1000 - i).run();
    expect((await quote(a.cookie, { workflowIds: [id], currency: 'USD' })).status).toBe(200);
    const res = await quote(a.cookie, { workflowIds: [id], currency: 'USD' });
    expect(res.status).toBe(429);
    expect(((await res.json()) as Body).error).toBe('too_many');
    // Orders keep their own limit.
    expect((await create(a.cookie, { workflowIds: [id], currency: 'USD', acceptTerms: true })).status).toBe(201);
  });
});

describe('hardening (QA22)', () => {
  it('a refused request never reaches VIES: workflows are checked first', async () => {
    const a = await account('DE', { vatId: 'DE123456789', viesValid: null });
    const other = await account();
    const theirs = await seed(other.cookie, 'demo-1-before');
    const noAi = await seed(a.cookie, 'with-secrets');
    expect((await create(a.cookie, { workflowIds: [theirs], currency: 'EUR', acceptTerms: true })).status).toBe(404);
    expect((await create(a.cookie, { workflowIds: [noAi], currency: 'EUR', acceptTerms: true })).status).toBe(400);
    expect(viesCalls).toBe(0);
    expect(await env.DB.prepare('select vies_valid as v from billing where user_id = ?').bind(a.userId).first<boolean | null>('v')).toBeNull();
  });

  it('bodies over 16 KiB are 413, with or without a Content-Length', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'demo-1-before');
    const big = { workflowIds: [id], currency: 'USD', acceptTerms: true, pad: 'x'.repeat(17 * 1024) };
    for (const path of ['/api/orders/quote', '/api/orders']) {
      const res = await call('POST', path, big, a.cookie);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: 'too_large' });
      // A streamed body with no Content-Length is cut at the limit too.
      const text = JSON.stringify(big);
      const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } });
      const res2 = await envCall(path, { method: 'POST', headers: { Origin: 'https://datonum.com', cookie: a.cookie, 'content-type': 'application/json' }, body: stream, duplex: 'half' } as RequestInit);
      expect(res2.status).toBe(413);
    }
    expect(await env.DB.prepare('select count(*) as n from orders where user_id = ?').bind(a.userId).first<number>('n')).toBe(0);
  });

  it('the line name falls back to the workflow name when the file name is empty', async () => {
    const a = await account();
    const id = await seed(a.cookie, 'demo-1-before');
    await env.DB.prepare("update workflows set file_name = '', name = 'Lead qualifier' where id = ?").bind(id).run();
    const q = (await (await quote(a.cookie, { workflowIds: [id], currency: 'USD' })).json()) as Body;
    expect(q.lines[0].name).toBe('Lead qualifier');
  });
});

describe('the order currency is the billing currency (QA19)', () => {
  it('a GBP billing row with a USD request is 400 currency_mismatch on both routes; nothing is created and VIES is not asked', async () => {
    const a = await account('GB');
    const id = await seed(a.cookie, 'demo-1-before');
    for (const res of [await quote(a.cookie, { workflowIds: [id], currency: 'USD' }), await create(a.cookie, { workflowIds: [id], currency: 'USD', acceptTerms: true })]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'currency_mismatch' });
    }
    expect(await env.DB.prepare('select count(*) as n from orders where user_id = ?').bind(a.userId).first<number>('n')).toBe(0);
    const ok = (await (await quote(a.cookie, { workflowIds: [id], currency: 'GBP' })).json()) as Body;
    expect(ok.lines[0].unitMinor).toBe(52900);

    const de = await account('DE', { vatId: 'DE123456789', viesValid: null });
    const deId = await seed(de.cookie, 'demo-1-before');
    expect((await create(de.cookie, { workflowIds: [deId], currency: 'USD', acceptTerms: true })).status).toBe(400);
    expect(viesCalls).toBe(0);
  });

  it('an unavailable currency is still bad_currency, before the billing check', async () => {
    const a = await account('GB');
    const id = await seed(a.cookie, 'demo-1-before');
    expect(await (await quote(a.cookie, { workflowIds: [id], currency: 'JPY' })).json()).toEqual({ error: 'bad_currency' });
  });
});

describe('statuses: ALLOWED, transition, loadOwnOrder', () => {
  const PAIRS: [OrderStatus, OrderStatus[]][] = [
    ['pending_payment', ['paid']],
    ['paid', ['data_requested', 'cancelled', 'refunded']],
    ['data_requested', ['in_progress', 'cancelled', 'refunded']],
    ['in_progress', ['delivered', 'refunded', 'cancelled']],
    ['delivered', ['measuring', 'done', 'refunded']],
    ['measuring', ['done', 'refunded']],
    ['done', ['refunded']],
    ['refunded', []],
    ['cancelled', []],
  ];
  const AT: Partial<Record<OrderStatus, string>> = {
    paid: 'paid_at', data_requested: 'inputs_requested_at', in_progress: 'inputs_received_at', delivered: 'delivered_at',
    measuring: 'live_at', done: 'done_at', refunded: 'refunded_at', cancelled: 'cancelled_at',
  };

  it('ALLOWED is exactly the brief map (P42)', () => {
    expect(Object.keys(ALLOWED).sort()).toEqual([...ORDER_STATUSES].sort());
    for (const [from, to] of PAIRS) expect([...ALLOWED[from]].sort(), from).toEqual([...to].sort());
  });

  async function orderIn(status: OrderStatus): Promise<{ id: string; userId: string }> {
    const a = await account();
    const wf = await seed(a.cookie, 'demo-1-before');
    const { orderId } = (await (await create(a.cookie, { workflowIds: [wf], currency: 'USD', acceptTerms: true })).json()) as { orderId: string };
    await env.DB.prepare('update orders set status = ? where id = ?').bind(status, orderId).run();
    return { id: orderId, userId: a.userId };
  }

  it('accepts every listed pair: status, order_events and the *_at column', async () => {
    for (const [from, tos] of PAIRS) {
      for (const to of tos) {
        const { id } = await orderIn(from);
        const before = Date.now();
        const o = await transition(env.DB, id, to, 'admin', 'by test');
        expect(o.status).toBe(to);
        const row = await env.DB.prepare(`select status, ${AT[to]} as at from orders where id = ?`).bind(id).first<Body>();
        expect(row!.status).toBe(to);
        expect(row!.at).toBeGreaterThanOrEqual(before);
        const ev = await env.DB.prepare('select actor, from_status as f, to_status as t, note from order_events where order_id = ? order by id desc limit 1').bind(id).first<Body>();
        expect(ev).toEqual({ actor: 'admin', f: from, t: to, note: 'by test' });
      }
    }
  });

  it('rejects pending_payment → done with a TransitionError (409) and changes nothing', async () => {
    const { id } = await orderIn('pending_payment');
    const err = await transition(env.DB, id, 'done', 'admin').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransitionError);
    expect((err as TransitionError).status).toBe(409);
    expect((err as TransitionError).code).toBe('invalid_transition');
    expect(await env.DB.prepare('select status from orders where id = ?').bind(id).first<string>('status')).toBe('pending_payment');
    expect(await env.DB.prepare('select count(*) as n from order_events where order_id = ?').bind(id).first<number>('n')).toBe(1);
    for (const to of ['refunded', 'cancelled', 'delivered'] as const) await expect(transition(env.DB, id, to, 'admin')).rejects.toBeInstanceOf(TransitionError);
    const end = await orderIn('refunded');
    await expect(transition(env.DB, end.id, 'paid', 'admin')).rejects.toBeInstanceOf(TransitionError);
  });

  it('a transition of a missing order is a not-found (404), not a 409', async () => {
    const err = await transition(env.DB, 'no-such-order', 'paid', 'stripe').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OrderNotFoundError);
    expect(err).not.toBeInstanceOf(TransitionError);
    expect((err as OrderNotFoundError).status).toBe(404);
    expect((err as OrderNotFoundError).code).toBe('not_found');
    const app = new Hono();
    app.onError(jsonError);
    app.get('/x', () => {
      throw new OrderNotFoundError('no-such-order');
    });
    const res = await app.request('/x');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });

  it('a TransitionError reaching the app error handler answers 409 invalid_transition', async () => {
    const app = new Hono();
    app.onError(jsonError);
    app.get('/x', () => {
      throw new TransitionError('pending_payment', 'done');
    });
    const res = await app.request('/x');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'invalid_transition' });
  });

  it('a transition inside a transaction rolls back with it', async () => {
    const { id } = await orderIn('pending_payment');
    await expect(env.DB.tx(async (db) => {
      await transition(db, id, 'paid', 'stripe');
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await env.DB.prepare('select status from orders where id = ?').bind(id).first<string>('status')).toBe('pending_payment');
  });

  it('onTransition enqueues the payment timers only on entering data_requested (P22, Task 6)', async () => {
    const { id } = await orderIn('paid');
    // Only the payment timers are counted here: `delivered` starts a spend-proof timer of its own (Task 12).
    const paymentTimers = () => env.DB.prepare('select count(*) as n from jobs where dedupe_key like ?').bind(`inputs:${id}:%`).first<number>('n');
    expect(await paymentTimers()).toBe(0);
    const o = (await loadOwnOrder(env, (await env.DB.prepare('select user_id from orders where id = ?').bind(id).first<string>('user_id'))!, id))!;
    for (const [from, to] of [['pending_payment', 'paid'], ['data_requested', 'in_progress'], ['in_progress', 'delivered']] as const) await onTransition(env.DB, o, from, to);
    expect(await paymentTimers()).toBe(0);
    await onTransition(env.DB, o, 'paid', 'data_requested');
    const keys = (await env.DB.prepare('select dedupe_key as k from jobs where dedupe_key like ? order by k').bind(`inputs:${id}:%`).all<{ k: string }>()).results;
    expect(keys.map((r) => r.k)).toEqual([`inputs:${id}:60`, `inputs:${id}:reminder`]);
  });

  it('loadOwnOrder: the owner gets the order, anyone else null', async () => {
    const { id, userId } = await orderIn('pending_payment');
    const other = await account();
    const o = await loadOwnOrder(env, userId, id);
    expect(o).toMatchObject({ id, userId, status: 'pending_payment', currency: 'USD', totalMinor: 69000, taxKind: 'not-subject' });
    expect(await loadOwnOrder(env, other.userId, id)).toBeNull();
    expect(await loadOwnOrder(env, userId, 'missing')).toBeNull();
  });
});
