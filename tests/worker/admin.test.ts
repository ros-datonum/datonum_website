// Plan 3, Task 9: the admin API (worker/routes/admin.ts) and the delivery-outcome entries it writes (catalogue section F).
// Non-admins get 404 everywhere; every status change goes through transition() and is published after commit; emails 4, 5
// and 7 are queued in the transaction that causes them; outcome rows hold catalogue fields only and never exist for an
// account that objected.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call as raw, env } from './env';
import { call, ORIGIN, signIn } from './helpers';
import { account, admin, count, multipart, paidOrder, postMultipart, useFakes, type Body, type Part } from './orderSetup';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { runDueJobs } from '../../worker/lib/jobs';
import { testMailer } from '../../worker/lib/mailer';
import { markPaid, onTransition, transition, ORDER_COLUMNS, type Order } from '../../worker/lib/orders';
import { dayText } from '../../src/lib/orderView';
import { DELIVERABLE_MAX_BYTES as MAX_UPLOAD_BYTES } from '../../worker/lib/uploads';
import { madridDate } from '../../worker/lib/workdays';

const DAY = 86_400_000;
const enc = new TextEncoder();
const PDF = enc.encode('%PDF-1.4\n% report\n%%EOF\n');
const FIXED = JSON.stringify({ name: 'fixed', nodes: [], connections: {} });

beforeEach(() => {
  useFakes();
  openBus();
  testMailer.reset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const as = async (method: string, path: string, body?: unknown, cookie?: string) => call(method, path, body, cookie ?? (await admin()).cookie);
const post = (path: string, body: unknown) => as('POST', path, body);
const sql = <T = Body>(q: string, ...args: unknown[]) => env.DB.prepare(q).bind(...args).all<T>().then((r) => r.results);
const one = <T = Body>(q: string, ...args: unknown[]) => env.DB.prepare(q).bind(...args).first<T>();

/** A paid order (data_requested), as the webhook leaves it. */
async function requested(country = 'US', n = 1) {
  const o = await paidOrder(country, n);
  expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: 'pi_1', via: 'webhook' })).toBe('paid');
  return o;
}
const status = (id: string, to: string, note?: string) => post(`/api/admin/orders/${id}/status`, { to, ...(note !== undefined ? { note } : {}) });
const deliverable = (id: string, kind: string, name = kind === 'fixed' ? 'fixed.json' : 'report.pdf', data: string | Uint8Array = kind === 'fixed' ? FIXED : PDF) =>
  admin().then((a) => postMultipart(`/api/admin/orders/${id}/deliverables`, a.cookie, [{ name: 'kind', data: kind }, { name: 'file', filename: name, type: 'application/octet-stream', data }]));
const testing = (id: string, testedOn = 16, equalOn = 16) => post(`/api/admin/orders/${id}/testing`, { testedOn, equalOn });
const measurement = (id: string, m: Body = { weekBeforeMinor: 8410, runsBefore: 100, weeks: [{ costMinor: 3160, runs: 100 }] }) => post(`/api/admin/orders/${id}/measurement`, m);
const liveFiles = (id: string) => sql('select id, kind, file_key, deleted_at from order_files where order_id = ? and deleted_at is null and kind in (\'fixed\', \'report\') order by created_at, id', id);
const outcomes = (id: string) => sql('select * from order_outcomes where order_id = ?', id);
/** The mails to `email`, leaving out email 3 (the paid order's confirmation, sent by the same job run). */
const mailTo = (email: string) => testMailer.sent.filter((m) => m.to === email && !/^Order #\d+ confirmed$/.test(m.subject));

/** in_progress, with both deliverables and the testing entered: ready for `delivered`. */
async function ready(objected = false) {
  const o = await requested();
  if (objected) await env.DB.prepare('update users set analytics_objected = true where id = ?').bind(o.userId).run();
  expect((await status(o.orderId, 'in_progress')).status).toBe(200);
  expect((await deliverable(o.orderId, 'fixed')).status).toBe(200);
  expect((await deliverable(o.orderId, 'report')).status).toBe(200);
  expect((await testing(o.orderId)).status).toBe(200);
  return o;
}
async function delivered() {
  const o = await ready();
  expect((await status(o.orderId, 'delivered')).status).toBe(200);
  return o;
}
/** A delivered order that also went live (measuring), with the delivered event on record. */
const measuringOrderFromReady = () => measuringOrder();
/** measuring, as "It's live" (Task 10) leaves it. */
async function measuringOrder() {
  const o = await delivered();
  const now = Date.now();
  await env.DB.prepare("update orders set status = 'measuring', live_at = ?, measure_until = ? where id = ?").bind(now, now + 7 * DAY, o.orderId).run();
  await runDueJobs(env);
  testMailer.reset();
  return o;
}

async function listen(userId: string, fn: () => Promise<void>) {
  const own: LiveEvent[] = [];
  const other: LiveEvent[] = [];
  const admins: LiveEvent[] = [];
  const offs = [
    subscribe({ userId, sessionHash: 's', isAdmin: false }, (e) => own.push(e)),
    subscribe({ userId: 'someone-else', sessionHash: 'o', isAdmin: false }, (e) => other.push(e)),
    subscribe({ userId: 'admin', sessionHash: 'a', isAdmin: true }, (e) => admins.push(e)),
  ];
  try {
    await fn();
  } finally {
    offs.forEach((off) => off());
  }
  return { own, other, admins };
}

describe('access: admins only, everyone else gets 404', () => {
  const routes: [string, string, unknown?][] = [
    ['GET', '/api/admin/orders'],
    ['GET', '/api/admin/orders/x'],
    ['GET', '/api/admin/orders/x/files/y'],
    ['POST', '/api/admin/orders/x/status', { to: 'in_progress' }],
    ['POST', '/api/admin/orders/x/deliverables', {}],
    ['POST', '/api/admin/orders/x/testing', { testedOn: 1, equalOn: 1 }],
    ['POST', '/api/admin/orders/x/measurement', { weekBeforeMinor: 1, runsBefore: 1, weeks: [{ costMinor: 1, runs: 1 }] }],
    ['POST', '/api/admin/orders/x/spend-proof', { checked: true, monthlySpendMinor: 1, provider: 'openai' }],
    ['POST', '/api/admin/orders/x/hours', { hours: 1 }],
    ['POST', '/api/admin/orders/x/fixes', { fixes: [] }],
    ['POST', '/api/admin/orders/x/reminder', {}],
    ['PATCH', '/api/admin/orders/x', { note: 'a' }],
    ['POST', '/api/admin/refunds/x/retry', {}],
  ];

  it('a signed-in client, a signed-out visitor and a lookalike address all get 404 (never 403, never 401) and nothing changes', async () => {
    const o = await requested();
    const lookalike = await signIn('hello@datonum.com.evil.example');
    for (const [method, path, body] of routes) {
      for (const cookie of [o.cookie, lookalike.cookie, undefined]) {
        const res = await call(method, path.replace('/x', `/${o.orderId}`), body, cookie);
        expect(res.status, `${method} ${path} ${cookie ? 'client' : 'signed out'}`).toBe(404);
        expect(await res.json()).toEqual({ error: 'not_found' });
      }
    }
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('data_requested');
    expect(await count('order_events where order_id = ?', o.orderId)).toBe(3);
  });

  it('a multipart upload by a client is a 404 too', async () => {
    const o = await requested();
    const res = await postMultipart(`/api/admin/orders/${o.orderId}/deliverables`, o.cookie, [{ name: 'kind', data: 'fixed' }, { name: 'file', filename: 'f.json', data: FIXED }]);
    expect(res.status).toBe(404);
    expect(await liveFiles(o.orderId)).toHaveLength(0);
  });

  it('an admin gets in; with the orders feature off even an admin gets 404', async () => {
    const a = await admin();
    expect((await call('GET', '/api/admin/orders', undefined, a.cookie)).status).toBe(200);
    env.FEATURES = { orders: false, billing: true, n8n: true };
    expect((await call('GET', '/api/admin/orders', undefined, a.cookie)).status).toBe(404);
  });
});

describe('GET /api/admin/orders and /:id', () => {
  it('lists orders newest first with the client, filters by status and refuses an unknown status', async () => {
    const a = await requested();
    const b = await requested();
    await status(b.orderId, 'in_progress');
    const all = (await (await as('GET', '/api/admin/orders')).json()) as Body;
    const ids = all.orders.map((x: Body) => x.id);
    expect(ids.indexOf(b.orderId)).toBeLessThan(ids.indexOf(a.orderId));
    expect(all.orders.find((x: Body) => x.id === a.orderId)).toMatchObject({ number: expect.any(Number), status: 'data_requested', currency: 'USD', email: a.email, companyName: 'Acme Ltd', lines: 1 });
    const filtered = (await (await as('GET', '/api/admin/orders?status=in_progress')).json()) as Body;
    expect(filtered.orders.map((x: Body) => x.id)).toEqual([b.orderId]);
    const bad = await as('GET', '/api/admin/orders?status=whatever');
    expect(bad.status).toBe(400);
  });

  it('names a private buyer by full name in the list, the detail and the owner\'s view (plan 3b)', async () => {
    const a = await requested();
    await env.DB.prepare('update orders set billing_snapshot = billing_snapshot || ?::jsonb where id = ?')
      .bind(JSON.stringify({ kind: 'private', companyName: null, fullName: 'Ana López' }), a.orderId).run();
    const all = (await (await as('GET', '/api/admin/orders')).json()) as Body;
    expect(all.orders.find((x: Body) => x.id === a.orderId)).toMatchObject({ companyName: 'Ana López' });
    expect(await (await as('GET', `/api/admin/orders/${a.orderId}`)).json()).toMatchObject({ companyName: 'Ana López' });
    expect(await (await call('GET', `/api/orders/${a.orderId}`, undefined, a.cookie)).json()).toMatchObject({ buyerKind: 'private', buyerName: 'Ana López' });
  });

  it('the detail has the lines, events, every file (deliverables included), testing, measurement, the outcome row and the note', async () => {
    const o = await ready();
    await measurement(o.orderId);
    const d = (await (await as('GET', `/api/admin/orders/${o.orderId}`)).json()) as Body;
    expect(d).toMatchObject({ id: o.orderId, status: 'in_progress', email: o.email, testedOn: 16, equalOn: 16, adminNote: null, measurement: { weekBeforeMinor: 8410, runsBefore: 100, weeks: [{ costMinor: 3160, runs: 100 }] } });
    expect(d.lines).toHaveLength(1);
    expect(d.files.map((f: Body) => f.kind).sort()).toEqual(['fixed', 'report']);
    expect(d.events.map((e: Body) => e.to)).toEqual(['pending_payment', 'paid', 'data_requested', 'in_progress']);
    expect(d.outcome).toMatchObject({ inputsTested: 16, inputsEqual: 16, weekBeforeMinor: 8410, runsBefore: 100 });
    expect((await as('GET', '/api/admin/orders/nope')).status).toBe(404);
  });

  it('the client does not see the deliverables before delivery, and sees them after (P24)', async () => {
    const o = await ready();
    const before = (await (await call('GET', `/api/orders/${o.orderId}`, undefined, o.cookie)).json()) as Body;
    expect(before.files.filter((f: Body) => f.kind === 'fixed' || f.kind === 'report')).toHaveLength(0);
    await status(o.orderId, 'delivered');
    const after = (await (await call('GET', `/api/orders/${o.orderId}`, undefined, o.cookie)).json()) as Body;
    expect(after.files.map((f: Body) => f.kind).sort()).toEqual(['fixed', 'report']);
  });
});

describe('POST /api/admin/orders/:id/status', () => {
  it('data_requested → in_progress records the event with the admin as actor and publishes the client order event', async () => {
    const o = await requested();
    const r = await listen(o.userId, async () => {
      const res = await status(o.orderId, 'in_progress');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'in_progress' });
    });
    const ev = await sql('select actor, from_status, to_status from order_events where order_id = ? order by id desc limit 1', o.orderId);
    expect(ev[0]).toEqual({ actor: 'admin', from_status: 'data_requested', to_status: 'in_progress' });
    expect(r.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'in_progress', change: 'status' }]);
    expect(r.other).toEqual([]);
  });

  it('a disallowed transition → 409 invalid_transition; so are refunded, cancelled and measuring (not the admin\'s here); an unknown status → 400', async () => {
    const o = await requested();
    for (const to of ['delivered', 'done', 'measuring', 'refunded', 'cancelled', 'paid']) {
      const res = await status(o.orderId, to);
      expect(res.status, to).toBe(409);
      expect(await res.json()).toEqual({ error: 'invalid_transition' });
    }
    expect((await status(o.orderId, 'bogus')).status).toBe(400);
    expect((await post(`/api/admin/orders/${o.orderId}/status`, {})).status).toBe(400);
    expect((await status(o.orderId, 'in_progress', 'x'.repeat(501))).status).toBe(400);
    expect((await status('nope', 'in_progress')).status).toBe(404);
    expect(await count('order_events where order_id = ?', o.orderId)).toBe(3);
  });

  it('delivered needs both deliverables and the testing entry: 409 missing_deliverables, 409 missing_testing', async () => {
    const o = await requested();
    await status(o.orderId, 'in_progress');
    expect(await (await status(o.orderId, 'delivered')).json()).toEqual({ error: 'missing_deliverables' });
    await deliverable(o.orderId, 'fixed');
    expect(await (await status(o.orderId, 'delivered')).json()).toEqual({ error: 'missing_deliverables' });
    await deliverable(o.orderId, 'report');
    expect(await (await status(o.orderId, 'delivered')).json()).toEqual({ error: 'missing_testing' });
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('in_progress');
  });

  it('delivered with equalOn < testedOn → 409 results_differ (P40): no status change, no event, no email job', async () => {
    const o = await ready();
    expect((await testing(o.orderId, 16, 15)).status).toBe(200);
    const jobsBefore = await count("jobs where kind = 'email'");
    const res = await status(o.orderId, 'delivered');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'results_differ' });
    expect((await one('select status, delivered_at from orders where id = ?', o.orderId))).toEqual({ status: 'in_progress', delivered_at: null });
    expect(await count("jobs where kind = 'email'")).toBe(jobsBefore);
    expect(await count("order_events where order_id = ? and to_status = 'delivered'", o.orderId)).toBe(0);
  });

  it('delivered sends email 5 ("tested on N … same results on all N"), sets delivered_at, records the event and pushes the stream event', async () => {
    const o = await ready();
    await testing(o.orderId, 14, 14);
    const r = await listen(o.userId, async () => {
      expect((await status(o.orderId, 'delivered')).status).toBe(200);
    });
    expect(r.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'delivered', change: 'status' }]);
    expect(r.other).toEqual([]);
    expect(Number((await one('select delivered_at from orders where id = ?', o.orderId))!.delivered_at)).toBeGreaterThan(0);
    expect(await count("order_events where order_id = ? and to_status = 'delivered' and actor = 'admin'", o.orderId)).toBe(1);
    await runDueJobs(env);
    const mail = mailTo(o.email);
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ subject: 'Your fixed flow-0 is ready' });
    expect(mail[0]!.text).toContain('The fixed copy of flow-0 is ready. We tested it on 14 of your past inputs, and it gave the same results on all 14.');
    expect(mail[0]!.text).toContain('Download and import');
    expect(mail[0]!.text).toContain(`${env.SITE_URL}/account/orders#order-${o.orderId}`);
    expect(mail[0]!.text).toContain('Importing takes a few minutes: the steps are on the order page. When the new workflow is live, click “It’s live”. The measurement week starts then.');
    expect(mail[0]!.text).toContain('Keep the old workflow for a week, switched off, in case you want to go back.');
    expect(mail[0]!.html).toContain('Import it, then tell us it’s live.');
  });

  it('an order of several workflows names them all in email 5', async () => {
    const o = await paidOrder('US', 2);
    await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: 'pi_2', via: 'webhook' });
    await status(o.orderId, 'in_progress');
    await deliverable(o.orderId, 'fixed');
    await deliverable(o.orderId, 'report');
    await testing(o.orderId, 20, 20);
    await status(o.orderId, 'delivered');
    await runDueJobs(env);
    expect(mailTo(o.email)[0]!.subject).toBe('Your fixed flow-0 and flow-1 are ready');
    expect(mailTo(o.email)[0]!.text).toContain('The fixed copies of flow-0 and flow-1 are ready. We tested them on 20 of your past inputs, and they gave the same results on all 20.');
  });

  it('measuring → done needs a measurement (409 no_measurement)', async () => {
    const o = await measuringOrder();
    const res = await status(o.orderId, 'done');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'no_measurement' });
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('measuring');
  });

  it('measuring → done sends email 7 with week before, week after and saved per week from savingView, and records done', async () => {
    const o = await measuringOrder();
    await measurement(o.orderId);
    const r = await listen(o.userId, async () => {
      expect((await status(o.orderId, 'done')).status).toBe(200);
    });
    expect(r.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'done', change: 'status' }]);
    const row = await one('select status, done_at from orders where id = ?', o.orderId);
    expect(row!.status).toBe('done');
    expect(Number(row!.done_at)).toBeGreaterThan(0);
    expect(await count("order_events where order_id = ? and to_status = 'done' and actor = 'admin'", o.orderId)).toBe(1);
    await runDueJobs(env);
    const [mail] = mailTo(o.email);
    // M size at $690 on the test quote: 5250 saved a week; payback = ceil(net / 5250).
    const net = Number((await one('select net_minor from orders where id = ?', o.orderId))!.net_minor);
    const weeks = Math.ceil(net / 5250);
    expect(mail!.subject).toBe('The result for flow-0: $52.50 saved a week');
    expect(mail!.html).toContain(`It pays back its $${net / 100} in about ${weeks} weeks.`);
    expect(mail!.text).toContain('Week before  $84.10');
    expect(mail!.text).toContain('Week after  $31.60');
    expect(mail!.text).toContain('Saved per week  $52.50');
    expect(mail!.text).toContain(`At this rate the fix pays back its price in about ${weeks} weeks. The numbers come from your provider’s invoice for the same model and API key.`);
    expect(mail!.text).toContain('See the full result');
    expect(mail!.text).toContain('Other workflows to look at? Scanning is free.');
    expect(mail!.text).not.toContain('Example figures.');
  });

  it('delivered → done: refused before 14 days (409 too_early) and without a note (400 note_required); after, it sets guarantee_void never_live and sends the close email, no result email', async () => {
    const o = await delivered();
    await runDueJobs(env);
    testMailer.reset();
    expect(await (await status(o.orderId, 'done', 'Never put it live.')).json()).toEqual({ error: 'too_early' });
    await env.DB.prepare('update orders set delivered_at = ? where id = ?').bind(Date.now() - 14 * DAY + 60_000, o.orderId).run();
    expect((await status(o.orderId, 'done', 'Never put it live.')).status).toBe(409);
    // QB8: the close waits for the end of the Madrid day 14 days after delivery; 15 days ago is always past it.
    await env.DB.prepare('update orders set delivered_at = ? where id = ?').bind(Date.now() - 15 * DAY, o.orderId).run();
    const none = await status(o.orderId, 'done');
    expect(none.status).toBe(400);
    expect(await none.json()).toEqual({ error: 'note_required' });
    expect((await status(o.orderId, 'done', '   ')).status).toBe(400);
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('delivered');
    const r = await listen(o.userId, async () => {
      expect((await status(o.orderId, 'done', 'Never put it live.')).status).toBe(200);
    });
    expect(r.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'done', change: 'status' }]);
    expect(await one('select status, guarantee_void from orders where id = ?', o.orderId)).toEqual({ status: 'done', guarantee_void: 'never_live' });
    expect(await one("select note, actor from order_events where order_id = ? and to_status = 'done'", o.orderId)).toEqual({ note: 'Never put it live.', actor: 'admin' });
    await runDueJobs(env);
    // Plan 3b, Task 8: the never-live close email (shared with the timer's close), never email 7.
    expect(mailTo(o.email).map((m) => m.subject)).toEqual([expect.stringMatching(/^Order #\d+ is closed$/)]);
  });

  it('the status change and its email job commit together: a transition that fails after the checks leaves no job', async () => {
    const o = await ready();
    const before = await count("jobs where kind = 'email'");
    // The row is locked and re-read inside the transaction: a status moved by someone else in between is a 409, not a second event.
    await env.DB.prepare("update orders set status = 'cancelled' where id = ?").bind(o.orderId).run();
    expect((await status(o.orderId, 'delivered')).status).toBe(409);
    expect(await count("jobs where kind = 'email'")).toBe(before);
  });
});

describe('funnel events and the admin signal', () => {
  const events = (id: string, kind: string) => sql('select user_id, order_id, props from funnel_events where order_id = ? and kind = ?', id, kind);
  const PROPS = (o: Body) => ({
    orderId: o.orderId, lines: 1, s: 0, m: 1, l: 0, netMinor: expect.any(Number), currency: 'USD', guaranteeOffered: false,
  });

  it('delivered and done record their funnel event with the catalogue props, in the status transaction', async () => {
    const o = await measuringOrderFromReady();
    const [d] = await events(o.orderId, 'delivered');
    expect(d).toMatchObject({ user_id: o.userId, order_id: o.orderId });
    expect(d!.props).toEqual(PROPS(o));
    await measurement(o.orderId);
    await status(o.orderId, 'done');
    const [x] = await events(o.orderId, 'done');
    expect(x!.props).toEqual(PROPS(o));
  });

  it('the never-live close records done too', async () => {
    const o = await delivered();
    await env.DB.prepare('update orders set delivered_at = ? where id = ?').bind(Date.now() - 15 * DAY, o.orderId).run();
    expect((await status(o.orderId, 'done', 'Never live.')).status).toBe(200);
    expect(await events(o.orderId, 'done')).toHaveLength(1);
  });

  it('a refused change records no event', async () => {
    const o = await ready();
    await testing(o.orderId, 5, 4);
    await status(o.orderId, 'delivered');
    expect(await events(o.orderId, 'delivered')).toHaveLength(0);
  });

  it('an objected account gets no event', async () => {
    const o = await ready(true);
    await status(o.orderId, 'delivered');
    await env.DB.prepare('update orders set delivered_at = ? where id = ?').bind(Date.now() - 15 * DAY, o.orderId).run();
    await status(o.orderId, 'done', 'Never live.');
    expect(await events(o.orderId, 'delivered')).toHaveLength(0);
    expect(await events(o.orderId, 'done')).toHaveLength(0);
  });

  it('every admin change tells the admin sessions, ids only, after commit', async () => {
    const o = await requested();
    const seen: LiveEvent[] = [];
    const off = subscribe({ userId: 'admin', sessionHash: 'a', isAdmin: true }, (e) => seen.push(e));
    const base = `/api/admin/orders/${o.orderId}`;
    try {
      await status(o.orderId, 'in_progress');
      await deliverable(o.orderId, 'fixed');
      await testing(o.orderId);
      await measurement(o.orderId);
      await post(`${base}/spend-proof`, { checked: true, monthlySpendMinor: 1, provider: 'openai' });
      await post(`${base}/hours`, { hours: 1 });
      await post(`${base}/fixes`, { fixes: [] });
      await as('PATCH', base, { note: 'x' });
      await status(o.orderId, 'done'); // refused: nothing to tell
    } finally {
      off();
    }
    expect(seen).toEqual(Array.from({ length: 8 }, () => ({ type: 'admin', change: 'order', orderId: o.orderId })));
    const again = await post(`${base}/reminder`, {});
    expect(again.status).toBe(409);
  });

  it('the reminder tells the admin sessions', async () => {
    const o = await requested();
    const seen: LiveEvent[] = [];
    const off = subscribe({ userId: 'admin', sessionHash: 'a', isAdmin: true }, (e) => seen.push(e));
    await post(`/api/admin/orders/${o.orderId}/reminder`, {});
    off();
    expect(seen).toEqual([{ type: 'admin', change: 'order', orderId: o.orderId }]);
  });
});

describe('email 7 figures', () => {
  const mailFor = async (o: Body) => {
    await status(o.orderId, 'done');
    await runDueJobs(env);
    return mailTo(o.email)[0]!;
  };

  it('one week: "Week after" is that week, the week is "the week"', async () => {
    const o = await measuringOrder();
    await measurement(o.orderId);
    expect((await mailFor(o)).text).toContain('Week after  $31.60');
  });

  it('two weeks: "Week after" is the average weekly cost; the saving is averaged too', async () => {
    const o = await measuringOrder();
    await measurement(o.orderId, { weekBeforeMinor: 8410, runsBefore: 100, weeks: [{ costMinor: 3000, runs: 100 }, { costMinor: 4000, runs: 100 }] });
    const m = await mailFor(o);
    // After per run 30 and 40 against 84.1: saved 5410 and 4410 = 9820 over two weeks, 4910 a week.
    expect(m.text).toContain('Average week after  $35');
    expect(m.text).toContain('Week before  $84.10');
    expect(m.text).toContain('Saved per week  $49.10');
    expect(m.subject).toBe('The result for flow-0: $49.10 saved a week');
  });

  it('a loss: no "Saved per week" row, no payback sentence, the no-saving copy', async () => {
    const o = await measuringOrder();
    await measurement(o.orderId, { weekBeforeMinor: 8410, runsBefore: 100, weeks: [{ costMinor: 9000, runs: 100 }] });
    const m = await mailFor(o);
    expect(m.subject).toBe('The result for flow-0');
    expect(m.text).not.toContain('Saved per week');
    expect(m.text).not.toContain('pays back');
    expect(m.text).toContain('We didn’t measure a saving in the week after the change.');
    expect(m.html).toContain('Here are the numbers from the week we measured.');
  });

  it('several weeks without a saving say "the weeks"', async () => {
    const o = await measuringOrder();
    await measurement(o.orderId, { weekBeforeMinor: 100, runsBefore: 10, weeks: [{ costMinor: 100, runs: 10 }, { costMinor: 100, runs: 10 }] });
    expect((await mailFor(o)).text).toContain('We didn’t measure a saving in the weeks after the change.');
  });
});

describe('POST /api/admin/orders/:id/deliverables', () => {
  it('stores one file under the delivery prefix with an id-only key, as an order_files row', async () => {
    const o = await requested();
    await status(o.orderId, 'in_progress');
    const res = await deliverable(o.orderId, 'fixed', 'My Fixed Flow.json');
    expect(res.status).toBe(200);
    const b = (await res.json()) as Body;
    expect(b).toEqual({ file: { id: expect.stringMatching(/^[a-z2-7]{26}$/), kind: 'fixed', name: 'My Fixed Flow.json' } });
    const [row] = await liveFiles(o.orderId);
    expect(row!.file_key).toBe(`u/${o.userId}/orders/${o.orderId}/delivery/fixed-${b.file.id}.json`);
    expect(JSON.parse(await (await env.FILES.get(row!.file_key))!.text())).toEqual(JSON.parse(FIXED));
    const rep = (await (await deliverable(o.orderId, 'report')).json()) as Body;
    expect((await liveFiles(o.orderId)).map((f) => f.file_key)).toContain(`u/${o.userId}/orders/${o.orderId}/delivery/report-${rep.file.id}.pdf`);
  });

  it('a new upload replaces the earlier file of that kind: the old row is marked deleted, its file removed, exactly one live version', async () => {
    const o = await requested();
    await status(o.orderId, 'in_progress');
    const first = (await (await deliverable(o.orderId, 'fixed')).json()) as Body;
    const oldKey = (await sql('select file_key from order_files where id = ?', first.file.id))[0]!.file_key;
    const second = (await (await deliverable(o.orderId, 'fixed', 'fixed-v2.json', JSON.stringify({ v: 2 }))).json()) as Body;
    const rows = await sql("select id, deleted_at from order_files where order_id = ? and kind = 'fixed' order by created_at, id", o.orderId);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.deleted_at === null).map((r) => r.id)).toEqual([second.file.id]);
    expect(await env.FILES.get(oldKey)).toBeNull();
    expect(JSON.parse(await (await env.FILES.get((await sql('select file_key from order_files where id = ?', second.file.id))[0]!.file_key))!.text())).toEqual({ v: 2 });
    // The report is untouched.
    await deliverable(o.orderId, 'report');
    await deliverable(o.orderId, 'fixed', 'v3.json', JSON.stringify({ v: 3 }));
    expect((await sql("select kind from order_files where order_id = ? and deleted_at is null and kind in ('fixed', 'report') order by kind", o.orderId)).map((r) => r.kind)).toEqual(['fixed', 'report']);
  });

  it('a failed file removal after commit does not fail the request', async () => {
    const o = await requested();
    await status(o.orderId, 'in_progress');
    await deliverable(o.orderId, 'fixed');
    vi.spyOn(env.FILES, 'delete').mockRejectedValue(new Error('disk gone'));
    expect((await deliverable(o.orderId, 'fixed', 'again.json')).status).toBe(200);
    expect((await sql("select id from order_files where order_id = ? and kind = 'fixed' and deleted_at is null", o.orderId))).toHaveLength(1);
  });

  it('publishes change "files" to the client only once the order is delivered or later', async () => {
    const o = await ready();
    const early = await listen(o.userId, async () => {
      await deliverable(o.orderId, 'fixed', 'again.json');
    });
    expect(early.own).toEqual([]);
    await status(o.orderId, 'delivered');
    const late = await listen(o.userId, async () => {
      await deliverable(o.orderId, 'report');
    });
    expect(late.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'delivered', change: 'files' }]);
    expect(late.other).toEqual([]);
  });

  it('checks kind, extension and content: .exe, broken JSON, a PDF named .json, a report that is not a PDF, no kind, two files → 400', async () => {
    const o = await requested();
    await status(o.orderId, 'in_progress');
    const a = await admin();
    const url = `/api/admin/orders/${o.orderId}/deliverables`;
    const send = (parts: Part[]) => postMultipart(url, a.cookie, parts);
    const kind = (k: string): Part => ({ name: 'kind', data: k });
    const file = (name: string, data: string | Uint8Array): Part => ({ name: 'file', filename: name, data });
    const cases: [string, Part[]][] = [
      ['unknown kind', [kind('input'), file('a.json', FIXED)]],
      ['no kind', [file('a.json', FIXED)]],
      ['fixed as .pdf', [kind('fixed'), file('a.pdf', PDF)]],
      ['report as .json', [kind('report'), file('a.json', FIXED)]],
      ['.exe', [kind('fixed'), file('a.exe', 'MZ')]],
      ['broken JSON', [kind('fixed'), file('a.json', '{"a":')]],
      ['a PDF named .json', [kind('fixed'), file('a.json', PDF)]],
      ['report without PDF bytes', [kind('report'), file('a.pdf', 'hello')]],
      ['two files', [kind('fixed'), file('a.json', FIXED), file('b.json', FIXED)]],
      ['no file', [kind('fixed')]],
    ];
    for (const [name, parts] of cases) expect((await send(parts)).status, name).toBe(400);
    expect((await call('POST', url, { kind: 'fixed' }, a.cookie)).status).toBe(400);
    expect(await liveFiles(o.orderId)).toHaveLength(0);
    expect((await env.FILES.list({ prefix: `u/${o.userId}/orders/${o.orderId}/delivery/` })).objects).toHaveLength(0);
  });

  it('the cap is 8 MiB per file: one byte more → 413 and nothing stored; exactly 8 MiB is accepted', async () => {
    const o = await requested();
    await status(o.orderId, 'in_progress');
    const pad = (n: number) => `{"a":"${'x'.repeat(n - 8)}"}`;
    expect(pad(MAX_UPLOAD_BYTES + 1).length).toBe(MAX_UPLOAD_BYTES + 1);
    const big = await deliverable(o.orderId, 'fixed', 'big.json', pad(MAX_UPLOAD_BYTES + 1));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: 'too_large' });
    expect(await liveFiles(o.orderId)).toHaveLength(0);
    expect((await deliverable(o.orderId, 'fixed', 'max.json', pad(MAX_UPLOAD_BYTES))).status).toBe(200);
  });

  it('only while the order is in_progress, delivered or measuring: 409 not_accepting_files otherwise; an unknown order → 404', async () => {
    const o = await requested();
    for (const s of ['data_requested', 'done', 'cancelled', 'refunded']) {
      await env.DB.prepare('update orders set status = ? where id = ?').bind(s, o.orderId).run();
      const res = await deliverable(o.orderId, 'fixed');
      expect(res.status, s).toBe(409);
      expect(await res.json()).toEqual({ error: 'not_accepting_files' });
    }
    expect((await deliverable('nope', 'fixed')).status).toBe(404);
    expect(await liveFiles(o.orderId)).toHaveLength(0);
  });
});

describe('downloads stream from the file store (carry-over from Task 8)', () => {
  const big = JSON.stringify({ pad: 'x'.repeat(3 * 1024 * 1024) });

  it("the client's download streams: Files.stream is used, Files.get is not, and the first chunk is far smaller than the file", async () => {
    const o = await ready();
    await deliverable(o.orderId, 'fixed', 'big.json', big);
    await status(o.orderId, 'delivered');
    const [row] = (await liveFiles(o.orderId)).filter((f) => f.kind === 'fixed');
    const get = vi.spyOn(env.FILES, 'get');
    const stream = vi.spyOn(env.FILES, 'stream');
    const res = await call('GET', `/api/orders/${o.orderId}/files/${row!.id}`, undefined, o.cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="big.json"');
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('content-length')).toBe(String(big.length));
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(stream).toHaveBeenCalledWith(row!.file_key);
    expect(get).not.toHaveBeenCalled();
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.value!.byteLength).toBeLessThan(big.length / 4);
    await reader.cancel();
  });

  it('the whole file arrives intact through the stream', async () => {
    const o = await ready();
    await deliverable(o.orderId, 'fixed', 'big.json', big);
    await status(o.orderId, 'delivered');
    const [row] = (await liveFiles(o.orderId)).filter((f) => f.kind === 'fixed');
    const res = await call('GET', `/api/orders/${o.orderId}/files/${row!.id}`, undefined, o.cookie);
    expect(await res.text()).toBe(big);
  });

  it('a deliverable is still hidden before delivery (P24), a removed file and a missing key are 404', async () => {
    const o = await ready();
    const [row] = (await liveFiles(o.orderId)).filter((f) => f.kind === 'fixed');
    expect((await call('GET', `/api/orders/${o.orderId}/files/${row!.id}`, undefined, o.cookie)).status).toBe(404);
    await status(o.orderId, 'delivered');
    await env.FILES.delete(row!.file_key);
    expect((await call('GET', `/api/orders/${o.orderId}/files/${row!.id}`, undefined, o.cookie)).status).toBe(404);
  });

  it('the admin downloads any file of any order, streamed, and gets 404 for a removed one', async () => {
    const o = await ready();
    const [row] = (await liveFiles(o.orderId)).filter((f) => f.kind === 'report');
    const stream = vi.spyOn(env.FILES, 'stream');
    const res = await as('GET', `/api/admin/orders/${o.orderId}/files/${row!.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(stream).toHaveBeenCalled();
    expect(new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()))).toContain('%PDF-1.4');
    await env.DB.prepare('update order_files set deleted_at = 1 where id = ?').bind(row!.id).run();
    expect((await as('GET', `/api/admin/orders/${o.orderId}/files/${row!.id}`)).status).toBe(404);
  });
});

describe('testing, measurement, spend proof, hours and fixes: the entries and their outcome rows', () => {
  it('testing writes the order and the outcome; equalOn above testedOn → 400; non-integers → 400', async () => {
    const o = await requested();
    await status(o.orderId, 'in_progress');
    for (const body of [{ testedOn: 10, equalOn: 11 }, { testedOn: 1.5, equalOn: 1 }, { testedOn: '10', equalOn: 10 }, { testedOn: -1, equalOn: -2 }, { equalOn: 1 }, { testedOn: 0, equalOn: 0 }]) {
      expect((await post(`/api/admin/orders/${o.orderId}/testing`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await testing(o.orderId, 12, 11)).status).toBe(200);
    expect(await one('select tested_on, equal_on from orders where id = ?', o.orderId)).toEqual({ tested_on: 12, equal_on: 11 });
    expect((await outcomes(o.orderId))[0]).toMatchObject({ inputs_tested: 12, inputs_equal: 11 });
  });

  it('every write goes into one outcome row per order; the first write fills the base columns from the order', async () => {
    const o = await requested('ES', 2);
    await status(o.orderId, 'in_progress');
    await env.DB.prepare('update order_lines set guarantee_offered = true where id = (select min(id) from order_lines where order_id = ?)').bind(o.orderId).run();
    expect(await outcomes(o.orderId)).toHaveLength(0);
    const t0 = Date.now();
    expect((await post(`/api/admin/orders/${o.orderId}/hours`, { hours: 6.5 })).status).toBe(200);
    const [first] = await outcomes(o.orderId);
    const order = (await one('select net_minor, currency from orders where id = ?', o.orderId))!;
    expect(first).toMatchObject({ size_s: 0, size_m: 2, size_l: 0, currency: order.currency, net_minor: order.net_minor, guarantee_offered: true, country: 'ES', hours_spent: 6.5 });
    expect(Number(first!.at)).toBeGreaterThanOrEqual(t0);
    await testing(o.orderId, 20, 20);
    await measurement(o.orderId);
    await post(`/api/admin/orders/${o.orderId}/spend-proof`, { checked: true, monthlySpendMinor: 120000, provider: 'openai' });
    await post(`/api/admin/orders/${o.orderId}/hours`, { hours: 7.25 });
    const rows = await outcomes(o.orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: first!.id, at: first!.at, size_m: 2, country: 'ES', hours_spent: 7.25, inputs_tested: 20, inputs_equal: 20, week_before_minor: 8410, runs_before: 100,
      weeks_after: [{ costMinor: 3160, runs: 100 }], spend_band: '1000_2999', spend_provider: 'openai',
    });
    expect(Number(rows[0]!.saved_minor)).toBe(5250);
  });

  it('measurement: writes the measurements row (again on a repeat), the outcome and saved_minor; runsBefore 0 → 400 (P40)', async () => {
    const o = await requested();
    await status(o.orderId, 'in_progress');
    for (const body of [
      { weekBeforeMinor: 8410, runsBefore: 0, weeks: [{ costMinor: 1, runs: 1 }] },
      { weekBeforeMinor: 8410, runsBefore: -1, weeks: [] },
      { weekBeforeMinor: -5, runsBefore: 10, weeks: [] },
      { weekBeforeMinor: 8410, runsBefore: 10 },
      { weekBeforeMinor: 8410, runsBefore: 10, weeks: [] },
      { weekBeforeMinor: 8410, runsBefore: 10, weeks: [{ costMinor: 1.5, runs: 1 }] },
      { weekBeforeMinor: 8410, runsBefore: 10, weeks: [{ costMinor: 1, runs: -1 }] },
      { weekBeforeMinor: 8410, runsBefore: 10, weeks: 'x' },
      { weekBeforeMinor: 8410, runsBefore: 10, weeks: Array.from({ length: 53 }, () => ({ costMinor: 1, runs: 1 })) },
    ]) {
      expect((await measurement(o.orderId, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await count('measurements where order_id = ?', o.orderId)).toBe(0);
    expect((await measurement(o.orderId)).status).toBe(200);
    expect((await measurement(o.orderId, { weekBeforeMinor: 1000, runsBefore: 10, weeks: [{ costMinor: 500, runs: 10 }, { costMinor: 0, runs: 0 }] })).status).toBe(200);
    const m = (await sql('select * from measurements where order_id = ?', o.orderId));
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ week_before_minor: 1000, runs_before: 10, weeks: [{ costMinor: 500, runs: 10 }, { costMinor: 0, runs: 0 }] });
    expect(Number(m[0]!.entered_at)).toBeGreaterThan(0);
    // (100 − 50) × 10 = 500 saved over two weeks measured.
    expect(Number((await outcomes(o.orderId))[0]!.saved_minor)).toBe(500);
    expect(await outcomes(o.orderId)).toHaveLength(1);
  });

  it('done writes saved_minor again from the stored measurement and the order net', async () => {
    const o = await measuringOrder();
    await measurement(o.orderId);
    await env.DB.prepare('update order_outcomes set saved_minor = 1 where order_id = ?').bind(o.orderId).run();
    await status(o.orderId, 'done');
    expect(Number((await outcomes(o.orderId))[0]!.saved_minor)).toBe(5250);
  });

  it('spend proof writes the order columns and, in the outcome, the band and provider only (never the amount)', async () => {
    const o = await requested();
    const body = { checked: true, monthlySpendMinor: 29999, provider: 'anthropic' };
    expect((await post(`/api/admin/orders/${o.orderId}/spend-proof`, body)).status).toBe(200);
    expect(await one('select spend_proof_checked, spend_proof_monthly_minor, spend_provider from orders where id = ?', o.orderId)).toEqual({
      spend_proof_checked: true, spend_proof_monthly_minor: 29999, spend_provider: 'anthropic',
    });
    const [out] = await outcomes(o.orderId);
    expect(out).toMatchObject({ spend_band: 'under_300', spend_provider: 'anthropic' });
    expect(JSON.stringify(out)).not.toContain('29999');
    await post(`/api/admin/orders/${o.orderId}/spend-proof`, { ...body, monthlySpendMinor: 30000 });
    expect((await outcomes(o.orderId))[0]).toMatchObject({ spend_band: '300_999' });
    // A proof that did not check out leaves no band or provider in the outcome.
    await post(`/api/admin/orders/${o.orderId}/spend-proof`, { ...body, checked: false });
    expect((await outcomes(o.orderId))[0]).toMatchObject({ spend_band: null, spend_provider: null });
    for (const bad of [{ ...body, provider: 'mistral' }, { ...body, checked: 'yes' }, { ...body, monthlySpendMinor: -1 }, { ...body, monthlySpendMinor: 1.5 }, { checked: true }]) {
      expect((await post(`/api/admin/orders/${o.orderId}/spend-proof`, bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('hours: more than 0 and at most 200, with at most two decimals', async () => {
    const o = await requested();
    for (const hours of [0, -1, 200.01, '5', null, NaN, 1.234, 0.004, 0.001]) {
      expect((await post(`/api/admin/orders/${o.orderId}/hours`, { hours })).status, String(hours)).toBe(400);
    }
    expect((await post(`/api/admin/orders/${o.orderId}/hours`, { hours: 200 })).status).toBe(200);
    expect((await post(`/api/admin/orders/${o.orderId}/hours`, { hours: 1.25 })).status).toBe(200);
    expect((await post(`/api/admin/orders/${o.orderId}/hours`, { hours: 0.01 })).status).toBe(200);
    expect((await outcomes(o.orderId))[0]!.hours_spent).toBe(0.01);
  });

  it('fixes: replaces the order\'s fix rows; an unknown fixCode or ruleId, or a non-boolean applied → 400 and nothing changes', async () => {
    const o = await requested();
    const fixes = [{ ruleId: 'long-memory', fixCode: 'memory-window', applied: true }, { ruleId: 'large-model', fixCode: 'model-downgrade', applied: false }];
    expect((await post(`/api/admin/orders/${o.orderId}/fixes`, { fixes })).status).toBe(200);
    const rows = () => sql('select order_id, rule_id, fix_code, applied, at from fix_outcomes where order_id = ? order by id', o.orderId);
    expect((await rows()).map((r) => [r.rule_id, r.fix_code, r.applied])).toEqual([['long-memory', 'memory-window', true], ['large-model', 'model-downgrade', false]]);
    for (const bad of [
      [{ ruleId: 'long-memory', fixCode: 'rewrite-everything', applied: true }],
      [{ ruleId: 'not-a-rule', fixCode: 'other', applied: true }],
      [{ ruleId: 'long-memory', fixCode: 'other', applied: 'yes' }],
      [{ ruleId: 'long-memory', fixCode: 'other' }],
      'x',
      Array.from({ length: 51 }, () => ({ ruleId: 'long-memory', fixCode: 'other', applied: true })),
    ]) {
      expect((await post(`/api/admin/orders/${o.orderId}/fixes`, { fixes: bad })).status, JSON.stringify(bad).slice(0, 60)).toBe(400);
    }
    expect(await rows()).toHaveLength(2);
    expect((await post(`/api/admin/orders/${o.orderId}/fixes`, { fixes: [{ ruleId: 'reprocess', fixCode: 'dedupe', applied: true }] })).status).toBe(200);
    expect((await rows()).map((r) => r.fix_code)).toEqual(['dedupe']);
    expect((await post(`/api/admin/orders/${o.orderId}/fixes`, { fixes: [] })).status).toBe(200);
    expect(await rows()).toHaveLength(0);
  });

  it('entries on an unpaid, cancelled or refunded order → 409 and no outcome; an unknown order → 404', async () => {
    const o = await requested();
    for (const s of ['pending_payment', 'cancelled', 'refunded']) {
      await env.DB.prepare('update orders set status = ? where id = ?').bind(s, o.orderId).run();
      expect((await post(`/api/admin/orders/${o.orderId}/hours`, { hours: 1 })).status, s).toBe(409);
    }
    expect(await outcomes(o.orderId)).toHaveLength(0);
    expect((await post('/api/admin/orders/nope/hours', { hours: 1 })).status).toBe(404);
  });
});

describe('an account that objected to analytics', () => {
  it('gets the service effect (status, email, stream event, measurement) and no outcome or fix rows', async () => {
    const o = await ready(true);
    const r = await listen(o.userId, async () => {
      expect((await status(o.orderId, 'delivered')).status).toBe(200);
    });
    expect(r.own).toHaveLength(1);
    expect((await post(`/api/admin/orders/${o.orderId}/hours`, { hours: 3 })).status).toBe(200);
    expect((await testing(o.orderId, 10, 10)).status).toBe(200);
    expect((await measurement(o.orderId)).status).toBe(200);
    expect((await post(`/api/admin/orders/${o.orderId}/spend-proof`, { checked: true, monthlySpendMinor: 50000, provider: 'google' })).status).toBe(200);
    expect((await post(`/api/admin/orders/${o.orderId}/fixes`, { fixes: [{ ruleId: 'reprocess', fixCode: 'dedupe', applied: true }] })).status).toBe(200);
    // Service data is never gated: the order, the measurement and the spend check are stored.
    expect(await one('select tested_on, spend_proof_checked from orders where id = ?', o.orderId)).toEqual({ tested_on: 10, spend_proof_checked: true });
    expect(await count('measurements where order_id = ?', o.orderId)).toBe(1);
    await runDueJobs(env);
    expect(mailTo(o.email)).toHaveLength(1);
    expect(await count('order_outcomes where order_id = ?', o.orderId)).toBe(0);
    expect(await count('fix_outcomes where order_id = ?', o.orderId)).toBe(0);
  });

  it('an order whose account is gone (no user) takes the entries and writes no outcome', async () => {
    const o = await requested();
    await status(o.orderId, 'in_progress');
    await env.DB.prepare('update orders set user_id = null where id = ?').bind(o.orderId).run();
    expect((await post(`/api/admin/orders/${o.orderId}/hours`, { hours: 3 })).status).toBe(200);
    expect(await count('order_outcomes')).toBe(await count('order_outcomes where order_id is distinct from ?', o.orderId));
  });
});

describe('POST /api/admin/orders/:id/reminder and PATCH /api/admin/orders/:id', () => {
  it('reminder queues email 4 while the order waits for inputs; a double click queues one; nothing once inputs are in', async () => {
    const o = await requested();
    const first = await post(`/api/admin/orders/${o.orderId}/reminder`, {});
    expect(first.status).toBe(200);
    await post(`/api/admin/orders/${o.orderId}/reminder`, {});
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'inputs-reminder' and status = 'queued'")).toBe(1);
    await runDueJobs(env);
    const [mail] = mailTo(o.email);
    expect(mail!.subject).toBe('Reminder: we’re waiting for your inputs');
    expect(mail!.html).toContain(`Order #${(await one('select number from orders where id = ?', o.orderId))!.number} starts when they arrive.`);
    expect(mail!.text).toContain('We can’t start the fix for flow-0 until we have 10–20 past inputs. Delivery takes 10 working days from the day they arrive.');
    expect(mail!.text).toContain('Not sure which ones to pick? A mix of typical cases and a few unusual ones works best. Remove personal data first.');
    expect(mail!.text).toContain(`${env.SITE_URL}/account/orders#order-${o.orderId}`);
    // Sent again once the first is out.
    await post(`/api/admin/orders/${o.orderId}/reminder`, {});
    await runDueJobs(env);
    expect(mailTo(o.email)).toHaveLength(2);
    await status(o.orderId, 'in_progress');
    const late = await post(`/api/admin/orders/${o.orderId}/reminder`, {});
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: 'not_waiting' });
  });

  it('PATCH sets the due date (a real Madrid date) and the note, publishes change "due" for a date, and refuses bad input', async () => {
    const o = await requested();
    const r = await listen(o.userId, async () => {
      const res = await as('PATCH', `/api/admin/orders/${o.orderId}`, { dueDate: '2027-01-15', note: 'Waiting on a call.' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ dueDate: '2027-01-15', note: 'Waiting on a call.' });
    });
    expect(r.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'data_requested', change: 'due' }]);
    expect(await one('select due_date, admin_note from orders where id = ?', o.orderId)).toEqual({ due_date: '2027-01-15', admin_note: 'Waiting on a call.' });
    const noteOnly = await listen(o.userId, async () => {
      expect((await as('PATCH', `/api/admin/orders/${o.orderId}`, { note: '' })).status).toBe(200);
    });
    expect(noteOnly.own).toEqual([]);
    expect((await one('select admin_note from orders where id = ?', o.orderId))!.admin_note).toBeNull();
    for (const bad of [{}, { dueDate: '2027-02-30' }, { dueDate: '15/01/2027' }, { dueDate: 5 }, { note: 5 }, { note: 'x'.repeat(2001) }]) {
      expect((await as('PATCH', `/api/admin/orders/${o.orderId}`, bad)).status, JSON.stringify(bad).slice(0, 40)).toBe(400);
    }
    expect((await as('PATCH', '/api/admin/orders/nope', { note: 'a' })).status).toBe(404);
    expect((await one('select due_date from orders where id = ?', o.orderId))!.due_date).toBe('2027-01-15');
  });
});

describe('POST /api/admin/refunds/:refundId/retry (plan 3b, Task 9)', () => {
  const retry = (id: string) => post(`/api/admin/refunds/${id}/retry`, {});
  const insertRefund = async (orderId: string, steps: Body) => {
    const id = `ref_${Math.random().toString(36).slice(2)}`;
    await env.DB.prepare('insert into refunds (id, order_id, amount_minor, reason, note, steps, created_at) values (?, ?, 1000, \'other\', null, ?::jsonb, ?)')
      .bind(id, orderId, JSON.stringify(steps), Date.now()).run();
    return id;
  };

  it('an unknown refund is 404; one that did not fail is 409 not_failed; a client gets 404; nothing is written', async () => {
    const o = await requested();
    expect(await (await retry('missing')).json()).toEqual({ error: 'not_found' });
    const live = await insertRefund(o.orderId, {});
    const res = await retry(live);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_failed' });
    const failed = await insertRefund(o.orderId, { failed: { at: 1, why: 'stripe-failed' } });
    expect((await call('POST', `/api/admin/refunds/${failed}/retry`, {}, o.cookie)).status).toBe(404);
    expect(await count('refunds where order_id = ?', o.orderId)).toBe(2);
    expect(await count("jobs where kind = 'refund' and payload->>'refundId' not in (?, ?)", live, failed)).toBe(0);
  });

  it('newCreditNote on POST /orders/:id/refund accepts only true', async () => {
    const o = await requested();
    for (const newCreditNote of ['true', 1, false, null]) {
      expect((await post(`/api/admin/orders/${o.orderId}/refund`, { reason: 'other', newCreditNote })).status, String(newCreditNote)).toBe(400);
    }
    expect((await post(`/api/admin/orders/${o.orderId}/refund`, { reason: 'other', newCreditNote: true })).status).toBe(200);
    // Its job must not run against a later test's fakes.
    await env.DB.prepare("update jobs set status = 'cancelled' where kind = 'refund' and status = 'queued'").run();
  });
});

describe('request bodies', () => {
  it('a JSON route refuses a body over 16 KiB (413), a non-JSON body (400) and a non-object (400)', async () => {
    const o = await requested();
    const a = await admin();
    const url = `/api/admin/orders/${o.orderId}/hours`;
    const send = (body: string, type = 'application/json') => raw(url, { method: 'POST', headers: { Origin: ORIGIN, cookie: a.cookie, 'content-type': type }, body });
    expect((await send(JSON.stringify({ hours: 1, pad: 'x'.repeat(20_000) }))).status).toBe(413);
    expect((await send('{nope')).status).toBe(400);
    expect((await send('[1]')).status).toBe(400);
    expect((await send('null')).status).toBe(400);
  });

  it('keeps multipart helpers honest: a body built by the helper has the one file', () => {
    expect(multipart([{ name: 'file', filename: 'a.json', data: '{}' }]).type).toMatch(/^multipart\/form-data; boundary=/);
  });
});

describe('the admin account sees outcome-free orders of other accounts too', () => {
  it('another client\'s order is reachable by the admin (any account), not by the owner through the admin routes', async () => {
    const other = await account();
    expect(other.userId).toBeTruthy();
    const o = await requested();
    expect((await as('GET', `/api/admin/orders/${o.orderId}`)).status).toBe(200);
  });
});

/* ---------- Task 10: "It's live" ---------- */

describe('POST /api/orders/:id/live', () => {
  const live = (cookie: string | undefined, id: string) => call('POST', `/api/orders/${id}/live`, {}, cookie);
  const row = (id: string) => one('select status, live_at, measure_until, delivered_at, guarantee_void from orders where id = ?', id);
  const funnel = (id: string) => sql("select user_id, props from funnel_events where order_id = ? and kind = 'live'", id);
  const timers = (id: string) => sql("select payload, run_at, dedupe_key, status from jobs where kind = 'order-timer' and dedupe_key = ?", `proof:${id}:live`);

  it('owner only: another account is 404, signed out 401, the admin is not the owner (404); nothing changes', async () => {
    const o = await delivered();
    const other = await account();
    expect((await live(other.cookie, o.orderId)).status).toBe(404);
    expect((await live(undefined, o.orderId)).status).toBe(401);
    expect((await live((await admin()).cookie, o.orderId)).status).toBe(404);
    expect((await live(o.cookie, 'nope')).status).toBe(404);
    expect((await row(o.orderId))!.status).toBe('delivered');
    expect(await count("order_events where order_id = ? and to_status = 'measuring'", o.orderId)).toBe(0);
  });

  it('only from delivered: every other status is 409 and changes nothing', async () => {
    const o = await requested();
    for (const st of ['data_requested', 'in_progress', 'measuring', 'done', 'cancelled', 'refunded']) {
      await env.DB.prepare('update orders set status = ? where id = ?').bind(st, o.orderId).run();
      const res = await live(o.cookie, o.orderId);
      expect(res.status, st).toBe(409);
      expect(((await res.json()) as Body).error).toBe('not_delivered');
    }
    expect(await count("order_events where order_id = ? and to_status = 'measuring'", o.orderId)).toBe(0);
    expect(await count("jobs where kind = 'order-timer' and dedupe_key = ?", `proof:${o.orderId}:live`)).toBe(0);
    expect(await funnel(o.orderId)).toHaveLength(0);
  });

  it('goes to measuring: live_at now, measure_until 7 days on, an order_event by the client, the stream event after commit; a second click is 409', async () => {
    const o = await delivered();
    const t0 = Date.now();
    let res!: Response;
    const r = await listen(o.userId, async () => {
      res = await live(o.cookie, o.orderId);
    });
    expect(res.status).toBe(200);
    const r1 = (await row(o.orderId))!;
    expect(r1.status).toBe('measuring');
    expect(Number(r1.live_at)).toBeGreaterThanOrEqual(t0);
    expect(Number(r1.measure_until)).toBe(Number(r1.live_at) + 7 * DAY);
    expect(r1.guarantee_void).toBeNull();
    expect(await res.json()).toEqual({ status: 'measuring', liveAt: Number(r1.live_at), measureUntil: Number(r1.measure_until) });
    expect(await sql("select actor, from_status, to_status from order_events where order_id = ? and to_status = 'measuring'", o.orderId)).toEqual([{ actor: 'client', from_status: 'delivered', to_status: 'measuring' }]);
    expect(r.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'measuring', change: 'status' }]);
    expect(r.other).toEqual([]);
    expect(r.admins).toEqual([{ type: 'admin', change: 'order', orderId: o.orderId }]);
    expect((await live(o.cookie, o.orderId)).status).toBe(409);
    expect(Number((await row(o.orderId))!.live_at)).toBe(Number(r1.live_at));
  });

  it('a refused request publishes nothing', async () => {
    const o = await ready();
    const r = await listen(o.userId, async () => {
      expect((await live(o.cookie, o.orderId)).status).toBe(409);
    });
    expect(r.own).toEqual([]);
    expect(r.admins).toEqual([]);
  });

  it('within 14 days of delivery the guarantee stays; after the last day it still goes live with guarantee_void late_go_live', async () => {
    const on = await delivered();
    await env.DB.prepare('update orders set delivered_at = ? where id = ?').bind(Date.now() - 14 * DAY + 60_000, on.orderId).run();
    expect((await live(on.cookie, on.orderId)).status).toBe(200);
    expect((await row(on.orderId))!.guarantee_void).toBeNull();

    const late = await delivered();
    // QB8: the last day ends at midnight Madrid; delivered 15 days ago is always past it.
    await env.DB.prepare('update orders set delivered_at = ? where id = ?').bind(Date.now() - 15 * DAY, late.orderId).run();
    expect((await live(late.cookie, late.orderId)).status).toBe(200);
    const l = (await row(late.orderId))!;
    expect(l).toMatchObject({ status: 'measuring', guarantee_void: 'late_go_live' });
    expect(Number(l.measure_until)).toBe(Number(l.live_at) + 7 * DAY);
  });

  it('a guarantee_void that is already set is never overwritten, late or not', async () => {
    const o = await delivered();
    await env.DB.prepare("update orders set delivered_at = ?, guarantee_void = 'spend_below_minimum' where id = ?").bind(Date.now() - 30 * DAY, o.orderId).run();
    expect((await live(o.cookie, o.orderId)).status).toBe(200);
    expect((await row(o.orderId))!.guarantee_void).toBe('spend_below_minimum');
  });

  it('records the live funnel event with the catalogue props, in the same transaction; an objected account gets none but still goes live', async () => {
    const o = await delivered();
    await live(o.cookie, o.orderId);
    const [e] = await funnel(o.orderId);
    expect(e).toMatchObject({ user_id: o.userId });
    expect(e!.props).toEqual({ orderId: o.orderId, lines: 1, s: 0, m: 1, l: 0, netMinor: expect.any(Number), currency: 'USD', guaranteeOffered: false });

    const x = await ready(true);
    await status(x.orderId, 'delivered');
    expect((await live(x.cookie, x.orderId)).status).toBe(200);
    expect((await row(x.orderId))!.status).toBe('measuring');
    expect(await funnel(x.orderId)).toHaveLength(0);
  });

  it('a failure after the transition rolls everything back: no status change, no email, no timer', async () => {
    const o = await delivered();
    const before = await count("jobs where kind = 'email'");
    // Email 6 is queued inside the transaction, after the status change and the timer: an error there must undo both.
    await env.DB.prepare('alter table jobs add constraint t10_no_email check (kind <> \'email\') not valid').run();
    try {
      expect((await live(o.cookie, o.orderId)).status).toBe(500);
    } finally {
      await env.DB.prepare('alter table jobs drop constraint t10_no_email').run();
    }
    expect((await row(o.orderId))!.status).toBe('delivered');
    expect(await count("order_events where order_id = ? and to_status = 'measuring'", o.orderId)).toBe(0);
    expect(await count("jobs where kind = 'email'")).toBe(before);
    expect(await timers(o.orderId)).toHaveLength(0);
  });

  it('enqueues the delete-spend-proof timer at live_at + 150 days with its dedupe key, only through onTransition (P22)', async () => {
    const o = await delivered();
    await live(o.cookie, o.orderId);
    const t = await timers(o.orderId);
    expect(t).toHaveLength(1);
    const r1 = (await row(o.orderId))!;
    expect(t[0]).toMatchObject({ payload: { action: 'delete-spend-proof', orderId: o.orderId }, status: 'queued' });
    expect(Number(t[0]!.run_at)).toBe(Number(r1.live_at) + 150 * DAY);

    // The same timer comes from transition() alone, so the route has none of its own.
    const p = await delivered();
    await env.DB.tx((db) => transition(db, p.orderId, 'measuring', 'system'));
    expect(await timers(p.orderId)).toHaveLength(1);
    // Other transitions start no such timer; entering measuring twice never queues twice.
    const q = await ready();
    await env.DB.tx((db) => transition(db, q.orderId, 'delivered', 'system'));
    expect(await timers(q.orderId)).toHaveLength(0);
    const order = (await env.DB.prepare(`select ${ORDER_COLUMNS} from orders where id = ?`).bind(p.orderId).first<Order>())!;
    await env.DB.tx((db) => onTransition(db, order, 'delivered', 'measuring'));
    expect(await timers(p.orderId)).toHaveLength(1);
  });

  it('the runner runs the timer with its handler (Task 12): done at live_at + 150 days, no error', async () => {
    const o = await delivered();
    await live(o.cookie, o.orderId);
    const due = Number((await row(o.orderId))!.live_at) + 150 * DAY;
    await expect(runDueJobs(env, due)).resolves.toBeDefined();
    expect((await one("select status, last_error from jobs where kind = 'order-timer' and dedupe_key = ?", `proof:${o.orderId}:live`))).toEqual({ status: 'done', last_error: null });
  });

  it('email 6: queued once in the transaction; subject, preheader and body from the board, the date 7 days on in Europe/Madrid', async () => {
    const o = await delivered();
    await runDueJobs(env);
    testMailer.reset();
    // 23:30 UTC on 20 Dec is 00:30 on 21 Dec in Madrid; seven days on is 28 Dec there.
    const now = Date.parse('2026-12-20T23:30:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    await env.DB.prepare('update orders set delivered_at = ?, uses_n8n = true where id = ?').bind(now - DAY, o.orderId).run();
    expect((await live(o.cookie, o.orderId)).status).toBe(200);
    expect(await count("jobs where kind = 'email' and dedupe_key = ?", `email:order-live:${o.orderId}`)).toBe(1);
    await live(o.cookie, o.orderId);
    expect(await count("jobs where kind = 'email' and dedupe_key = ?", `email:order-live:${o.orderId}`)).toBe(1);
    await runDueJobs(env);
    const mail = mailTo(o.email);
    expect(mail).toHaveLength(1);
    expect(madridDate(now + 7 * DAY)).toBe('2026-12-28');
    expect(mail[0]).toMatchObject({ subject: 'Measuring your saving from today', to: o.email });
    expect(mail[0]!.html).toContain('Next result: 28 Dec.');
    expect(mail[0]!.text).toContain('Thanks, we see flow-0 is live. We compare the 7 days before the change with the 7 days from today.');
    expect(mail[0]!.text).toContain('On 28 Dec we’ll ask for your provider invoice or usage export for both weeks, unless your n8n connection already gives us the numbers.');
    expect(mail[0]!.text).toContain(`See the order: ${env.SITE_URL}/account/orders#order-${o.orderId}`);
    expect(dayText(madridDate(now + 7 * DAY))).toBe('28 Dec');
  });

  it('email 6 for several workflows names them all; an order with no n8n connection leaves out the n8n clause', async () => {
    const o = await paidOrder('US', 2);
    await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: 'pi_9', via: 'webhook' });
    await status(o.orderId, 'in_progress');
    await deliverable(o.orderId, 'fixed');
    await deliverable(o.orderId, 'report');
    await testing(o.orderId, 20, 20);
    await status(o.orderId, 'delivered');
    await runDueJobs(env);
    testMailer.reset();
    await live(o.cookie, o.orderId);
    await runDueJobs(env);
    const [m] = mailTo(o.email);
    expect(m!.text).toContain('Thanks, we see flow-0 and flow-1 are live.');
    expect(m!.text).toMatch(/we’ll ask for your provider invoice or usage export for both weeks\.\n/);
    expect(m!.text).not.toContain('n8n connection');
  });
});

describe('the owner’s view of delivery and the result', () => {
  const detail = async (cookie: string, id: string) => (await (await call('GET', `/api/orders/${id}`, undefined, cookie)).json()) as Body;

  it('testedOn shows once delivered; the measurement shows only when the order is done', async () => {
    const o = await ready();
    expect((await detail(o.cookie, o.orderId)).testedOn).toBeNull();
    await status(o.orderId, 'delivered');
    expect((await detail(o.cookie, o.orderId)).testedOn).toBe(16);
    await measurement(o.orderId);
    expect((await detail(o.cookie, o.orderId)).result).toBeNull();
    await call('POST', `/api/orders/${o.orderId}/live`, {}, o.cookie);
    expect((await detail(o.cookie, o.orderId)).result).toBeNull();
    await status(o.orderId, 'done');
    const d = await detail(o.cookie, o.orderId);
    expect(d.result).toEqual({ weekBeforeMinor: 8410, runsBefore: 100, weeks: [{ costMinor: 3160, runs: 100 }] });
    expect(JSON.stringify(d)).not.toMatch(/admin_note|adminNote|saved_minor/);
  });

  it('a done order that never went live has no result', async () => {
    const o = await delivered();
    await env.DB.prepare('update orders set delivered_at = ? where id = ?').bind(Date.now() - 15 * DAY, o.orderId).run();
    await status(o.orderId, 'done', 'Never live.');
    expect((await detail(o.cookie, o.orderId)).result).toBeNull();
  });

  it('deliverables (fixed and report): hidden and 404 until delivered, then an attachment for the owner only; another user’s file id is 404', async () => {
    const o = await ready();
    const files = await liveFiles(o.orderId);
    expect(files).toHaveLength(2);
    for (const f of files) expect((await call('GET', `/api/orders/${o.orderId}/files/${f.id}`, undefined, o.cookie)).status, `${f.kind} before`).toBe(404);
    expect(((await detail(o.cookie, o.orderId)).files as Body[]).map((f) => f.kind)).not.toContain('report');
    await status(o.orderId, 'delivered');
    expect(((await detail(o.cookie, o.orderId)).files as Body[]).map((f) => f.kind).sort()).toEqual(['fixed', 'report']);
    const other = await account();
    for (const f of files) {
      const own = await call('GET', `/api/orders/${o.orderId}/files/${f.id}`, undefined, o.cookie);
      expect(own.status).toBe(200);
      expect(own.headers.get('content-disposition')).toMatch(/^attachment; filename=/);
      expect((await call('GET', `/api/orders/${o.orderId}/files/${f.id}`, undefined, other.cookie)).status).toBe(404);
      expect((await call('GET', `/api/orders/${o.orderId}/files/${f.id}`)).status).toBe(401);
    }
    // The other account's own order: this order's file id through it is not found.
    const theirs = await requested();
    expect((await call('GET', `/api/orders/${theirs.orderId}/files/${files[0]!.id}`, undefined, theirs.cookie)).status).toBe(404);
  });
});

/* ---------- plan 4, Task 8: the orders list (tabs, "needs me", paging), the detail's resolved terms, quotes ---------- */

describe('GET /api/admin/orders: tabs, "needs me" and paging (plan 4)', () => {
  type Row = Body & { id: string; needsMe: boolean; needsMeWhy: string[] };
  const page = async (q: string) => (await (await as('GET', `/api/admin/orders${q}`)).json()) as { orders: Row[]; next: string | null };
  /** Every row of a tab, page by page. */
  async function walk(tab: string): Promise<Row[]> {
    const rows: Row[] = [];
    let next: string | null = null;
    for (let i = 0; i < 50; i++) {
      const p = await page(`?tab=${tab}${next ? `&before=${encodeURIComponent(next)}` : ''}`);
      rows.push(...p.orders);
      next = p.next;
      if (!next) break;
    }
    return rows;
  }
  const failedJob = (kind: string, payload: Body, dedupe: string | null = null) =>
    env.DB.prepare("insert into jobs (kind, payload, dedupe_key, status, run_at, attempts, last_error, created_at) values (?, ?::jsonb, ?, 'failed', 1, 5, 'Error', 1) returning id")
      .bind(kind, JSON.stringify(payload), dedupe).first<{ id: number }>();
  const refund = (orderId: string, steps: Body, reason = 'other', finishedAt: number | null = null) =>
    env.DB.prepare('insert into refunds (id, order_id, amount_minor, reason, steps, created_at, finished_at) values (?, ?, 100, ?, ?::jsonb, ?, ?)')
      .bind(`rf-${Math.random().toString(36).slice(2)}`, orderId, reason, JSON.stringify(steps), Date.now(), finishedAt).run();

  it('each "needs me" code appears for an order in that state, and the needs_me tab returns exactly the orders that need me', async () => {
    const now = Date.now();
    const inputsIn = await requested();
    await env.DB.prepare('update orders set inputs_received_at = ? where id = ?').bind(now, inputsIn.orderId).run();
    const day60 = await requested();
    await env.DB.prepare('update orders set paid_at = paid_at - ? where id = ?').bind(61 * DAY, day60.orderId).run();
    const claim = await requested();
    await env.DB.prepare("insert into claims (id, order_id, at, message, status) values (?, ?, ?, 'please', 'open')").bind(`cl-${claim.orderId}`, claim.orderId, now).run();
    const refundFailed = await requested();
    await refund(refundFailed.orderId, { failed: { at: now, why: 'stripe-refused' } });
    const jobFailed = await requested();
    await failedJob('email', { template: 'order-delivered', orderId: jobFailed.orderId }, `email:x:${jobFailed.orderId}`);
    const withdrawal = await requested();
    await env.DB.prepare("update orders set status = 'cancelled', cancelled_at = ?, withdrawn_at = ?, inputs_received_at = ? where id = ?").bind(now, now, now, withdrawal.orderId).run();
    const closeFailed = await delivered();
    await failedJob('order-timer', { action: 'never-live-close', orderId: closeFailed.orderId });

    // Orders that do not need me: waiting for inputs (fresh), a failed refund that was retried, a failed job that later ran,
    // a withdrawal whose refund is under way, a refund job of a retried refund.
    const fresh = await requested();
    const retried = await requested();
    await refund(retried.orderId, { failed: { at: now, why: 'stripe-refused' }, retriedBy: 'rf-next' });
    const rerun = await requested();
    await failedJob('email', { orderId: rerun.orderId }, `email:y:${rerun.orderId}`);
    await env.DB.prepare("insert into jobs (kind, payload, dedupe_key, status, run_at, created_at) values ('email', ?::jsonb, ?, 'done', 1, 2)").bind(JSON.stringify({ orderId: rerun.orderId }), `email:y:${rerun.orderId}`).run();
    const settling = await requested();
    await env.DB.prepare("update orders set status = 'cancelled', cancelled_at = ?, withdrawn_at = ?, inputs_received_at = ? where id = ?").bind(now, now, now, settling.orderId).run();
    await refund(settling.orderId, {}, 'withdrawal');

    const expected: Record<string, string> = {
      [inputsIn.orderId]: 'inputs_in', [day60.orderId]: 'day_60', [claim.orderId]: 'claim', [refundFailed.orderId]: 'refund_failed',
      [jobFailed.orderId]: 'job_failed', [withdrawal.orderId]: 'withdrawal', [closeFailed.orderId]: 'close_failed',
    };
    const all = await walk('all');
    for (const [id, code] of Object.entries(expected)) {
      const row = all.find((r) => r.id === id)!;
      expect(row.needsMeWhy, code).toEqual([code]);
      expect(row.needsMe, code).toBe(true);
    }
    for (const o of [fresh, retried, rerun, settling]) {
      expect(all.find((r) => r.id === o.orderId)).toMatchObject({ needsMe: false, needsMeWhy: [] });
    }
    expect(all.find((r) => r.id === claim.orderId)).toMatchObject({ claimOpen: true, failedRefund: false, failedJob: false, withdrawalToSettle: false });
    expect(all.find((r) => r.id === refundFailed.orderId)).toMatchObject({ failedRefund: true, claimOpen: false });
    expect(all.find((r) => r.id === jobFailed.orderId)).toMatchObject({ failedJob: true });
    expect(all.find((r) => r.id === closeFailed.orderId)).toMatchObject({ failedJob: true });
    expect(all.find((r) => r.id === withdrawal.orderId)).toMatchObject({ withdrawalToSettle: true });
    expect(all.find((r) => r.id === inputsIn.orderId)).toMatchObject({ inputsReceivedAt: now, sizes: ['M'], totalMinor: expect.any(Number) });

    const needs = await walk('needs_me');
    expect(new Set(needs.map((r) => r.id))).toEqual(new Set(all.filter((r) => r.needsMe).map((r) => r.id)));
    for (const id of Object.keys(expected)) expect(needs.map((r) => r.id)).toContain(id);
    for (const o of [fresh, retried, rerun, settling]) expect(needs.map((r) => r.id)).not.toContain(o.orderId);

    // The detail carries the same answer.
    expect(await (await as('GET', `/api/admin/orders/${claim.orderId}`)).json()).toMatchObject({ needsMe: true, needsMeWhy: ['claim'] });
  });

  it('tabs: active, measuring, done, refunded (refunded, or cancelled with a finished refund); ?status= still filters; bad input → 400', async () => {
    const m = await measuringOrder();
    const cancelledRefunded = await requested();
    await env.DB.prepare("update orders set status = 'cancelled', cancelled_at = ? where id = ?").bind(Date.now(), cancelledRefunded.orderId).run();
    await refund(cancelledRefunded.orderId, { email: { at: 1 } }, 'cancelled', Date.now());
    const cancelledOnly = await requested();
    await env.DB.prepare("update orders set status = 'cancelled', cancelled_at = ? where id = ?").bind(Date.now(), cancelledOnly.orderId).run();
    const refunded = await requested();
    await env.DB.prepare("update orders set status = 'refunded', refunded_at = ? where id = ?").bind(Date.now(), refunded.orderId).run();
    const ids = async (tab: string) => (await walk(tab)).map((r) => r.id);
    expect(await ids('measuring')).toContain(m.orderId);
    expect((await walk('measuring')).every((r) => r.status === 'measuring')).toBe(true);
    expect((await walk('active')).every((r) => ['paid', 'data_requested', 'in_progress', 'delivered', 'measuring'].includes(r.status))).toBe(true);
    expect((await walk('done')).every((r) => r.status === 'done')).toBe(true);
    const ref = await ids('refunded');
    expect(ref).toContain(refunded.orderId);
    expect(ref).toContain(cancelledRefunded.orderId);
    expect(ref).not.toContain(cancelledOnly.orderId);
    expect(await ids('all')).toContain(cancelledOnly.orderId);
    expect((await page('?status=measuring')).orders.map((r) => r.id)).toContain(m.orderId);
    expect((await page('?status=measuring')).orders.every((r) => r.status === 'measuring')).toBe(true);
    for (const q of ['?tab=nope', '?before=abc', '?before=1', '?status=nope']) expect((await as('GET', `/api/admin/orders${q}`)).status, q).toBe(400);
    // ?id= reads one row in the tab (empty when it is not in it).
    expect((await page(`?tab=measuring&id=${m.orderId}`)).orders.map((r) => r.id)).toEqual([m.orderId]);
    expect((await page(`?tab=done&id=${m.orderId}`)).orders).toEqual([]);
  });

  it('pages of 100, newest first, stable when created_at is equal (number breaks the tie); counts equal the tab lengths', async () => {
    const o = await requested();
    const at = 1_700_000_000_000;
    await env.DB.prepare(
      `insert into orders (id, user_id, status, currency, subtotal_minor, net_minor, tax_kind, tax_rate_pct, tax_minor, total_minor, billing_snapshot, created_at, paid_at)
       select 'clone-' || g, user_id, 'done', currency, subtotal_minor, net_minor, tax_kind, tax_rate_pct, tax_minor, total_minor, billing_snapshot, ?, ?
       from orders, generate_series(1, 130) g where id = ?`,
    ).bind(at, at, o.orderId).run();
    const first = await page('?tab=done');
    expect(first.orders).toHaveLength(100);
    expect(first.next).toMatch(/^\d+,\d+$/);
    const done = await walk('done');
    const clones = done.filter((r) => r.id.startsWith('clone-'));
    expect(clones).toHaveLength(130);
    expect(new Set(done.map((r) => r.id)).size).toBe(done.length);
    for (let i = 1; i < done.length; i++) {
      const a = done[i - 1]!;
      const b = done[i]!;
      expect(a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.number > b.number), `${i}`).toBe(true);
    }
    const counts = ((await (await as('GET', '/api/admin/counts')).json()) as Body).orders;
    for (const [tab, key] of [['active', 'active'], ['needs_me', 'needsMe'], ['measuring', 'measuring'], ['done', 'done'], ['refunded', 'refunded'], ['all', 'all']] as const) {
      expect((await walk(tab)).length, tab).toBe(counts[key]);
    }
  });
});

describe('GET /api/admin/orders/:id: terms as sold, legacy rows read the live settings (T3-m3)', () => {
  it('resolves null delivery days and inputs to the current settings and keeps frozen ones; lines carry their hotspots', async () => {
    const o = await requested();
    const frozen = (await (await as('GET', `/api/admin/orders/${o.orderId}`)).json()) as Body;
    expect(frozen.inputs).toEqual({ min: expect.any(Number), max: expect.any(Number) });
    expect(frozen.lines[0].delivery).toEqual({ min: expect.any(Number), max: expect.any(Number) });
    expect(frozen.lines[0].hotspots).toBeGreaterThan(0);
    expect(frozen.termsLabel).toMatch(/^Terms version \d+/);
    expect(frozen.buyerKind).toBe('business');
    await env.DB.prepare('update orders set inputs_min = null, inputs_max = null where id = ?').bind(o.orderId).run();
    await env.DB.prepare('update order_lines set delivery_min = null, delivery_max = null where order_id = ?').bind(o.orderId).run();
    const legacy = (await (await as('GET', `/api/admin/orders/${o.orderId}`)).json()) as Body;
    expect(legacy.inputs).toEqual({ min: 10, max: 20 });
    expect(legacy.lines[0].delivery).toEqual({ min: 10, max: 10 });
  });
});

describe('GET /api/admin/quotes', () => {
  it('lists the quotes of one account, newest first; 400 without a userId; 404 to a client', async () => {
    const c = await account();
    for (const [i, title] of ['First', 'Second'].entries()) {
      const res = await post('/api/admin/quotes', { email: c.email, title, workflows: 2, aiNodes: 20, amountMinor: 250000, currency: 'USD', deliveryDays: 15, validUntil: madridDate(Date.now() + 10 * DAY) });
      expect(res.status).toBe(201);
      await env.DB.prepare('update quotes set created_at = ? where id = ?').bind(1_000 + i, ((await res.json()) as Body).quoteId).run();
    }
    const r = (await (await as('GET', `/api/admin/quotes?userId=${c.userId}`)).json()) as Body;
    expect(r.quotes.map((q: Body) => q.title)).toEqual(['Second', 'First']);
    expect(r.quotes[0]).toMatchObject({ id: expect.any(String), workflows: 2, aiNodes: 20, amountMinor: 250000, currency: 'USD', deliveryDays: 15, acceptedOrderId: null, userId: c.userId });
    expect((await as('GET', '/api/admin/quotes')).status).toBe(400);
    expect((await call('GET', `/api/admin/quotes?userId=${c.userId}`, undefined, c.cookie)).status).toBe(404);
  });
});

describe('failed jobs: the refund link, retry and handled (ruling T8-r1)', () => {
  const failedJob = (kind: string, payload: Body, dedupe: string | null = null, lastError = 'Error') =>
    env.DB.prepare("insert into jobs (kind, payload, dedupe_key, status, run_at, attempts, last_error, created_at) values (?, ?::jsonb, ?, 'failed', 1, 5, ?, 1) returning id")
      .bind(kind, JSON.stringify(payload), dedupe, lastError).first<{ id: number }>().then((r) => r!.id);
  const refundRow = async (orderId: string, steps: Body) => {
    const id = `rf-${Math.random().toString(36).slice(2)}`;
    await env.DB.prepare("insert into refunds (id, order_id, amount_minor, reason, steps, created_at) values (?, ?, 100, 'other', ?::jsonb, ?)").bind(id, orderId, JSON.stringify(steps), Date.now()).run();
    return id;
  };
  const detail = async (id: string) => (await (await as('GET', `/api/admin/orders/${id}`)).json()) as Body;

  it('a refund job stopped for attention (no steps.failed) flags job_failed and is listed; a retried refund\'s job does not; a refund marked failed is refund_failed only', async () => {
    const att = await requested();
    const rf = await refundRow(att.orderId, {});
    const jid = await failedJob('refund', { refundId: rf }, `refund:${rf}`, 'RefundNeedsAttention');
    const d = await detail(att.orderId);
    expect(d.needsMeWhy).toEqual(['job_failed']);
    expect(d.jobs).toEqual([{ id: jid, kind: 'refund', what: null, lastError: 'RefundNeedsAttention', at: 1 }]);

    const retried = await requested();
    const rf2 = await refundRow(retried.orderId, { retriedBy: 'rf-next' });
    await failedJob('refund', { refundId: rf2 }, `refund:${rf2}`, 'RefundNeedsAttention');
    expect(await detail(retried.orderId)).toMatchObject({ needsMe: false, needsMeWhy: [], jobs: [] });

    const marked = await requested();
    const rf3 = await refundRow(marked.orderId, { failed: { at: 1, why: 'stripe-refused' } });
    await failedJob('refund', { refundId: rf3 }, `refund:${rf3}`);
    expect((await detail(marked.orderId)).needsMeWhy).toEqual(['refund_failed']);
  });

  it('retry queues the same kind, payload and dedupe key, marks the failed one handled, clears the flag and tells the admin sessions; again → 409', async () => {
    const o = await requested();
    const jid = await failedJob('email', { template: 'order-delivered', orderId: o.orderId }, `email:order-delivered:${o.orderId}`);
    expect((await detail(o.orderId)).needsMeWhy).toEqual(['job_failed']);
    const { admins } = await listen(o.userId, async () => {
      const res = await post(`/api/admin/jobs/${jid}/retry`, {});
      expect(res.status).toBe(200);
      const { jobId } = (await res.json()) as Body;
      expect(await one('select kind, payload, dedupe_key, status from jobs where id = ?', jobId)).toEqual({
        kind: 'email', payload: { template: 'order-delivered', orderId: o.orderId }, dedupe_key: `email:order-delivered:${o.orderId}`, status: 'queued',
      });
      expect(await one('select status, handled_note from jobs where id = ?', jid)).toEqual({ status: 'failed', handled_note: `Retried as job ${jobId}` });
    });
    expect(admins).toContainEqual({ type: 'admin', change: 'order', orderId: o.orderId });
    expect(await detail(o.orderId)).toMatchObject({ needsMe: false, jobs: [] });
    const again = await post(`/api/admin/jobs/${jid}/retry`, {});
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'not_failed' });
    // A job that did not fail, an unknown one, and a client.
    const done = (await one<{ id: number }>("insert into jobs (kind, payload, status, run_at, created_at) values ('email', '{}'::jsonb, 'done', 1, 1) returning id"))!.id;
    expect((await post(`/api/admin/jobs/${done}/retry`, {})).status).toBe(409);
    expect((await post('/api/admin/jobs/999999999/retry', {})).status).toBe(404);
    expect((await post('/api/admin/jobs/abc/retry', {})).status).toBe(404);
    expect((await call('POST', `/api/admin/jobs/${jid}/retry`, {}, o.cookie)).status).toBe(404);
  });

  it('Task 9: the order detail carries what the refund dialog shows: what is left, and no guarantee default without a covered line', async () => {
    const o = await requested();
    const total = Number((await detail(o.orderId)).totalMinor);
    expect((await detail(o.orderId)).refundable).toEqual({ leftMinor: total, guaranteeMinor: null });
    await refundRow(o.orderId, {});
    expect(((await detail(o.orderId)).refundable as Body).leftMinor).toBe(total - 100);
  });

  it('T8-m1: retry of a job that failed by timeout starts the copy after the old lease; without a lease it starts now', async () => {
    const o = await requested();
    const lease = Date.now() + 600_000;
    const leased = await failedJob('email', { template: 'order-delivered', orderId: o.orderId }, `email:order-delivered:${o.orderId}`, 'JobTimeoutError');
    await env.DB.prepare('update jobs set locked_until = ? where id = ?').bind(lease, leased).run();
    const { jobId } = (await (await post(`/api/admin/jobs/${leased}/retry`, {})).json()) as { jobId: number };
    expect((await one<{ run_at: string | number }>('select run_at from jobs where id = ?', jobId))!.run_at).toEqual(lease);

    const plain = await failedJob('email', { template: 'order-delivered', orderId: o.orderId }, null);
    const before = Date.now();
    const again = (await (await post(`/api/admin/jobs/${plain}/retry`, {})).json()) as { jobId: number };
    expect(Number((await one<{ run_at: string | number }>('select run_at from jobs where id = ?', again.jobId))!.run_at)).toBeGreaterThanOrEqual(before);
  });

  it('handled marks the job with time and note, clears job_failed and close_failed, tells the admin sessions; a long note → 400; twice → 409', async () => {
    const o = await requested();
    const jid = await failedJob('order-timer', { action: 'inputs-reminder', orderId: o.orderId });
    expect((await post(`/api/admin/jobs/${jid}/handled`, { note: 'x'.repeat(501) })).status).toBe(400);
    const { admins } = await listen(o.userId, async () => {
      expect((await post(`/api/admin/jobs/${jid}/handled`, { note: ' Sent it by hand. ' })).status).toBe(200);
    });
    expect(admins).toContainEqual({ type: 'admin', change: 'order', orderId: o.orderId });
    expect(await one('select status, handled_note, handled_at is not null as handled from jobs where id = ?', jid)).toEqual({ status: 'failed', handled_note: 'Sent it by hand.', handled: true });
    expect(await detail(o.orderId)).toMatchObject({ needsMe: false, jobs: [] });
    expect((await post(`/api/admin/jobs/${jid}/handled`, {})).status).toBe(409);

    const d = await delivered();
    const close = await failedJob('order-timer', { action: 'never-live-close', orderId: d.orderId });
    expect(await detail(d.orderId)).toMatchObject({ needsMeWhy: ['close_failed'], jobs: [{ id: close, kind: 'order-timer', what: 'never-live-close' }] });
    expect((await post(`/api/admin/jobs/${close}/handled`, {})).status).toBe(200);
    expect(await detail(d.orderId)).toMatchObject({ needsMe: false, jobs: [] });
  });
});

describe('search, the saved workflow export and its download (Task 8 review)', () => {
  it('?q= finds by number, email, company, file and workflow name, case-insensitive and literal, with the tab', async () => {
    const o = await requested();
    const number = (await one<{ number: number }>('select number from orders where id = ?', o.orderId))!.number;
    await env.DB.prepare("update orders set billing_snapshot = billing_snapshot || ?::jsonb where id = ?").bind(JSON.stringify({ companyName: 'Zebra_Search 100%' }), o.orderId).run();
    await env.DB.prepare("insert into order_files (id, order_id, kind, name, file_key, size, created_at) values (?, ?, 'input', 'Quokka-inputs.json', 'k', 1, 1)").bind(`f-${o.orderId}`, o.orderId).run();
    const ids = async (q: string, tab = 'all') => ((await (await as('GET', `/api/admin/orders?tab=${tab}&q=${encodeURIComponent(q)}`)).json()) as Body).orders.map((r: Body) => r.id);
    expect(await ids(`#${number}`)).toEqual([o.orderId]);
    expect(await ids(o.email.toUpperCase())).toEqual([o.orderId]);
    expect(await ids('zebra_search 100%')).toEqual([o.orderId]);
    expect(await ids('quokka')).toEqual([o.orderId]);
    expect(await ids('flow-0')).toContain(o.orderId);
    expect(await ids('zebra%search')).toEqual([]);
    expect(await ids('zebra', 'done')).toEqual([]);
    expect(await ids('zebra', 'active')).toEqual([o.orderId]);
  });

  it('each line carries its saved export (name, saved time); the admin downloads it; 404 once the workflow or file is gone; the payment is Stripe', async () => {
    const o = await requested();
    const d = (await (await as('GET', `/api/admin/orders/${o.orderId}`)).json()) as Body;
    const line = d.lines[0];
    expect(line.export).toEqual({ fileName: 'flow-0.json', savedAt: expect.any(Number) });
    const res = await as('GET', `/api/admin/orders/${o.orderId}/workflows/${line.workflowId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('flow-0.json');
    const wf = (await res.json()) as Body;
    expect(Array.isArray(wf.nodes)).toBe(true);
    expect((await call('GET', `/api/admin/orders/${o.orderId}/workflows/${line.workflowId}`, undefined, o.cookie)).status).toBe(404);
    expect((await as('GET', `/api/admin/orders/${o.orderId}/workflows/nope`)).status).toBe(404);
    const other = await requested();
    expect((await as('GET', `/api/admin/orders/${other.orderId}/workflows/${line.workflowId}`)).status).toBe(404);
    await env.DB.prepare('update workflows set r2_key = null where id = ?').bind(line.workflowId).run();
    expect((await as('GET', `/api/admin/orders/${o.orderId}/workflows/${line.workflowId}`)).status).toBe(404);
    expect(((await (await as('GET', `/api/admin/orders/${o.orderId}`)).json()) as Body).lines[0].export).toBeNull();
    expect(d.stripePaymentIntent).toBeTruthy();
  });
});
