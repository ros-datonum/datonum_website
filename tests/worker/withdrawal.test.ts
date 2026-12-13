// Plan 3b, Task 6: a private person withdraws from the contract (art. 11a CRD; art. 9: 14 days from the day after payment;
// art. 14(3): a share for work done). POST /api/orders/:id/withdraw, worker/lib/withdrawal.ts, the `withdrawal-refund-due`
// timer and the three emails. Stripe and Holded are the in-memory fakes of tests/portal/stubs.mjs; the clock is faked (Date
// only) so the days are exact.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from './env';
import { call, signIn } from './helpers';
import { admin, count, paidOrder, postMultipart, stripe, useFakes, type Body } from './orderSetup';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { runDueJobs } from '../../worker/lib/jobs';
import { testMailer } from '../../worker/lib/mailer';
import { markPaid, transition } from '../../worker/lib/orders';
import { runOrderTimer } from '../../worker/lib/orderTimers';

const DAY = 86_400_000;
const MIN = 60_000;
/** 14 Dec 2026, 10:00 in Madrid: the last day to withdraw is 28 Dec 2026. */
const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);

beforeEach(async () => {
  useFakes();
  openBus();
  testMailer.reset();
  await env.DB.prepare("update jobs set status = 'cancelled' where status = 'queued'").run();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const one = <T = Body>(q: string, ...args: unknown[]) => env.DB.prepare(q).bind(...args).first<T>();
const rows = <T = Body>(q: string, ...args: unknown[]) => env.DB.prepare(q).bind(...args).all<T>().then((r) => r.results);
const at = (t: number) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(t);
};
const runJobs = async (minutes = 0) => runDueJobs(env, () => Date.now() + minutes * MIN);
const withdraw = (orderId: string, cookie: string) => call('POST', `/api/orders/${orderId}/withdraw`, undefined, cookie);
const mailsTo = (to: string) => testMailer.sent.filter((m) => m.to === to);

/** A private person's paid order (data_requested), paid at T0, with its Holded invoice and emails done. */
async function requested(o: { business?: boolean } = {}) {
  at(T0);
  const p = await paidOrder('ES', 1, o.business ? {} : { private: 'Ana López' });
  const pi = stripe.sessions.get(p.sid).payment_intent as string;
  expect(await markPaid(env, { orderId: p.orderId, sessionId: p.sid, paymentIntent: pi, via: 'webhook' })).toBe('paid');
  await runJobs();
  const order = (await one('select * from orders where id = ?', p.orderId))!;
  expect(order.holded_invoice_number).toBeTruthy();
  testMailer.reset();
  return { ...p, total: Number(order.total_minor), number: Number(order.number) };
}

/** The order with an input sent and moved to in_progress by the admin, at T0 + `day` days. */
async function inProgress(day = 2) {
  const o = await requested();
  at(T0 + day * DAY);
  const up = await postMultipart(`/api/orders/${o.orderId}/inputs`, o.cookie, [
    { name: 'confirmNoPersonalData', data: 'true' }, { name: 'file', filename: 'in.json', data: '[{"a":1},{"a":2}]' },
  ]);
  expect(up.status).toBe(200);
  await env.DB.tx((db) => transition(db, o.orderId, 'in_progress', 'admin'));
  return o;
}

async function listen(userId: string, fn: () => Promise<void>) {
  const own: LiveEvent[] = [];
  const admins: LiveEvent[] = [];
  const offs = [
    subscribe({ userId, sessionHash: 's', isAdmin: false }, (e) => own.push(e)),
    subscribe({ userId: 'admin', sessionHash: 'a', isAdmin: true }, (e) => admins.push(e)),
  ];
  try {
    await fn();
  } finally {
    offs.forEach((off) => off());
  }
  return { own, admins };
}

describe('POST /api/orders/:id/withdraw (plan 3b, Task 6)', () => {
  it('withdraw before inputs: cancelled at once, withdrawn_at set, the whole total refunded (reason withdrawal), the acknowledgement, email 8', async () => {
    const o = await requested();
    const now = T0 + 3 * DAY + 4 * 60 * MIN + 5 * MIN; // 17 Dec 2026, 14:05 in Madrid
    at(now);
    let res!: Response;
    const ev = await listen(o.userId, async () => {
      res = await withdraw(o.orderId, o.cookie);
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; refundId: string };
    expect(body).toEqual({ status: 'cancelled', refundId: expect.any(String) });
    const order = (await one('select status, withdrawn_at, cancelled_at from orders where id = ?', o.orderId))!;
    expect(order).toEqual({ status: 'cancelled', withdrawn_at: now, cancelled_at: now });
    expect(await rows('select actor, from_status as f, to_status as t, note from order_events where order_id = ? and to_status = ?', o.orderId, 'cancelled'))
      .toEqual([{ actor: 'client', f: 'data_requested', t: 'cancelled', note: 'Withdrawal by a private person' }]);
    expect(await rows('select id, amount_minor, reason from refunds where order_id = ?', o.orderId)).toEqual([{ id: body.refundId, amount_minor: o.total, reason: 'withdrawal' }]);
    expect(await count("jobs where kind = 'email' and dedupe_key = ? and status = 'queued'", `email:withdrawal-ack:${o.orderId}`)).toBe(1);
    // Before inputs nothing waits for the admin.
    expect(await count('jobs where dedupe_key = ?', `withdrawal:${o.orderId}:due`)).toBe(0);
    expect(await count('jobs where dedupe_key = ?', `email:withdrawal-admin:${o.orderId}`)).toBe(0);
    // After commit: the owner's order event and the admin's, ids only.
    expect(ev.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'cancelled', change: 'status' }]);
    expect(ev.admins).toContainEqual({ type: 'admin', change: 'order', orderId: o.orderId });

    await runJobs();
    const ack = mailsTo(o.email).find((m) => m.subject === `We received your withdrawal from order #${o.number}`)!;
    expect(ack.text).toBe(`Datonum

You withdrew from order #${o.number} on 17 Dec 2026, 14:05 (Madrid time). Name on the order: Ana López.

We’ve canceled the order and are refunding the full amount to the card you paid with.

Keep this email as your confirmation.
`);
    expect(ack.cc).toEqual(['ap@acme.example']);
    expect(ack.html).toContain('Name on the order: Ana López.');
    const refund = (await one('select * from refunds where id = ?', body.refundId))!;
    expect(refund.finished_at).not.toBeNull();
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('cancelled');
    const eight = mailsTo(o.email).find((m) => m.subject === `Refund for order #${o.number} sent`)!;
    expect(eight.text).toContain('You withdrew from the order, so we refunded the amount above. The corrective invoice is attached.');
    expect(eight.attachments).toHaveLength(1);
    // The account email gets the ack once; GET shows the withdrawal.
    expect(mailsTo(o.email).filter((m) => m.subject.startsWith('We received your withdrawal'))).toHaveLength(1);
    const detail = (await (await call('GET', `/api/orders/${o.orderId}`, undefined, o.cookie)).json()) as Body;
    expect(detail.withdrawnAt).toBe(now);
  });

  it('withdraw after inputs: cancelled, no refund row, the admin told now and reminded at +10 days unless a withdrawal refund is under way', async () => {
    const o = await inProgress();
    const now = T0 + 4 * DAY;
    at(now);
    const res = await withdraw(o.orderId, o.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'cancelled', refundId: null });
    expect((await one('select status, withdrawn_at from orders where id = ?', o.orderId))).toEqual({ status: 'cancelled', withdrawn_at: now });
    expect(await rows('select id from refunds where order_id = ?', o.orderId)).toEqual([]);
    expect(await count("jobs where kind = 'email' and dedupe_key = ? and status = 'queued'", `email:withdrawal-admin:${o.orderId}`)).toBe(1);
    const due = (await one<{ run_at: number | string; payload: Body }>("select run_at, payload from jobs where dedupe_key = ? and status = 'queued'", `withdrawal:${o.orderId}:due`))!;
    expect(Number(due.run_at)).toBe(now + 10 * DAY);
    expect(due.payload).toEqual({ action: 'withdrawal-refund-due', orderId: o.orderId });

    await runJobs();
    const ack = mailsTo(o.email).find((m) => m.subject === `We received your withdrawal from order #${o.number}`)!;
    expect(ack.text).toContain('We’ve canceled the order. Within 14 days, we’ll refund the part of the price for work we hadn’t done yet and email you the amount.');
    expect(ack.text).not.toContain('full amount');
    const told = mailsTo('hello@datonum.com');
    expect(told).toHaveLength(1);
    expect(told[0]!.subject).toBe(`Withdrawal after inputs: order #${o.number}`);
    expect(told[0]!.text).toContain(o.orderId);
    expect(told[0]!.text).toContain('reason "withdrawal"');
    // Nothing before day 10.
    testMailer.reset();
    await runJobs(10 * 24 * 60 - 1);
    expect(mailsTo('hello@datonum.com')).toHaveLength(0);
    // Day 10, nothing refunded: the reminder, once, even when the timer runs again.
    at(now + 10 * DAY);
    await runJobs();
    await runJobs();
    const reminders = mailsTo('hello@datonum.com');
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.subject).toBe(`Refund due for withdrawal: order #${o.number}`);
    await runOrderTimer(env, { action: 'withdrawal-refund-due', orderId: o.orderId });
    await runJobs();
    expect(mailsTo('hello@datonum.com')).toHaveLength(1);
  });

  it('withdraw after inputs with the admin\'s withdrawal refund queued first: no reminder at day 10', async () => {
    const o = await inProgress();
    at(T0 + 4 * DAY);
    expect((await withdraw(o.orderId, o.cookie)).status).toBe(200);
    const refund = await call('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'withdrawal', amountMinor: 10_000 }, (await admin()).cookie);
    expect(refund.status).toBe(200);
    await runJobs();
    testMailer.reset();
    at(T0 + 14 * DAY);
    await runJobs();
    expect(testMailer.sent.filter((m) => m.subject.startsWith('Refund due for withdrawal'))).toEqual([]);
    expect(await count('jobs where dedupe_key = ?', `email:withdrawal-refund-due:${o.orderId}`)).toBe(0);
    // A withdrawal refund Stripe refused for good no longer counts: the timer (run again) reminds the admin.
    await env.DB.prepare(`update refunds set steps = steps || '{"failed":{"at":1,"why":"stripe-refused"}}'::jsonb where order_id = ?`).bind(o.orderId).run();
    await runOrderTimer(env, { action: 'withdrawal-refund-due', orderId: o.orderId });
    await runJobs();
    expect(testMailer.sent.filter((m) => m.subject === `Refund due for withdrawal: order #${o.number}`)).toHaveLength(1);
  });

  it('withdraw window: day 15 is too late; delivered on day 5 then day 6 is too late; a business order cannot; another user\'s order is 404', async () => {
    const late = await requested();
    // 28 Dec, 23:59 in Madrid is still in time; 29 Dec 00:00 is not.
    at(Date.UTC(2026, 11, 28, 23, 0, 0));
    const res = await withdraw(late.orderId, late.cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_withdrawable' });
    at(T0 + 15 * DAY);
    expect((await withdraw(late.orderId, late.cookie)).status).toBe(409);
    expect((await one('select status, withdrawn_at from orders where id = ?', late.orderId))).toEqual({ status: 'data_requested', withdrawn_at: null });

    const delivered = await inProgress();
    at(T0 + 5 * DAY);
    await env.DB.tx((db) => transition(db, delivered.orderId, 'delivered', 'admin'));
    at(T0 + 6 * DAY);
    const d = await withdraw(delivered.orderId, delivered.cookie);
    expect(d.status).toBe(409);
    expect(await d.json()).toEqual({ error: 'not_withdrawable' });
    expect((await one('select status from orders where id = ?', delivered.orderId))!.status).toBe('delivered');

    const business = await requested({ business: true });
    at(T0 + DAY);
    expect((await withdraw(business.orderId, business.cookie)).status).toBe(409);
    expect((await one('select status, withdrawn_at from orders where id = ?', business.orderId))).toEqual({ status: 'data_requested', withdrawn_at: null });

    const mine = await requested();
    at(T0 + DAY);
    const other = await signIn();
    const nf = await withdraw(mine.orderId, other.cookie);
    expect(nf.status).toBe(404);
    expect(await nf.json()).toEqual({ error: 'not_found' });
    expect((await one('select status from orders where id = ?', mine.orderId))!.status).toBe('data_requested');
    expect(await count('refunds where order_id in (?, ?, ?, ?)', late.orderId, delivered.orderId, business.orderId, mine.orderId)).toBe(0);
    expect(await count("jobs where dedupe_key like 'email:withdrawal-ack:%' and status = 'queued'")).toBe(0);
  });

  it('withdraw at 23:59 Madrid on the last day (28 Dec 2026) is in time: 200, cancelled', async () => {
    const o = await requested();
    at(Date.UTC(2026, 11, 28, 22, 59, 0)); // 28 Dec 2026, 23:59 in Madrid
    const res = await withdraw(o.orderId, o.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'cancelled', refundId: expect.any(String) });
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('cancelled');
  });

  it('withdraw before inputs after an earlier partial refund: the rest is refunded and the acknowledgement says "the rest"', async () => {
    const o = await requested();
    at(T0 + DAY);
    expect((await call('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'partial', amountMinor: 10_000 }, (await admin()).cookie)).status).toBe(200);
    await runJobs();
    testMailer.reset();
    at(T0 + 2 * DAY);
    const res = await withdraw(o.orderId, o.cookie);
    expect(res.status).toBe(200);
    expect(await rows('select amount_minor, reason from refunds where order_id = ? order by created_at', o.orderId))
      .toEqual([{ amount_minor: 10_000, reason: 'partial' }, { amount_minor: o.total - 10_000, reason: 'withdrawal' }]);
    await runJobs();
    const ack = mailsTo(o.email).find((m) => m.subject === `We received your withdrawal from order #${o.number}`)!;
    expect(ack.text).toContain('We’ve canceled the order and are refunding the rest of what you paid to the card you paid with.');
    expect(ack.text).not.toContain('full amount');
  });

  it('withdraw before inputs with nothing left to refund (the admin\'s full refund under way): no refund row, the acknowledgement says so', async () => {
    const o = await requested();
    at(T0 + DAY);
    expect((await call('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'other' }, (await admin()).cookie)).status).toBe(200);
    const res = await withdraw(o.orderId, o.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'cancelled', refundId: null });
    expect(await count('refunds where order_id = ?', o.orderId)).toBe(1);
    await runJobs();
    const ack = mailsTo(o.email).find((m) => m.subject === `We received your withdrawal from order #${o.number}`)!;
    expect(ack.text).toContain('We’ve canceled the order. There’s nothing left to refund.');
    expect(ack.text).not.toContain('refunding');
  });

  it('withdraw twice: two calls at once give one 200 and one 409, one refund row, one acknowledgement', async () => {
    const o = await requested();
    at(T0 + DAY);
    const [a, b] = await Promise.all([withdraw(o.orderId, o.cookie), withdraw(o.orderId, o.cookie)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await count('refunds where order_id = ?', o.orderId)).toBe(1);
    expect(await count('jobs where dedupe_key = ?', `email:withdrawal-ack:${o.orderId}`)).toBe(1);
    await runJobs();
    expect(mailsTo(o.email).filter((m) => m.subject.startsWith('We received your withdrawal'))).toHaveLength(1);
  });

  it('an unpaid order and an order cancelled before cannot be withdrawn from', async () => {
    at(T0);
    const unpaid = await paidOrder('ES', 1, { private: 'Ana López' });
    expect((await withdraw(unpaid.orderId, unpaid.cookie)).status).toBe(409);
    const o = await requested();
    at(T0 + DAY);
    expect((await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).status).toBe(200);
    const res = await withdraw(o.orderId, o.cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_withdrawable' });
    expect((await one('select withdrawn_at from orders where id = ?', o.orderId))!.withdrawn_at).toBeNull();
  });
});

describe('POST /api/admin/orders/:id/withdraw (QB13: a withdrawal that came by email)', () => {
  const byEmail = async (orderId: string, receivedAt: unknown) => call('POST', `/api/admin/orders/${orderId}/withdraw`, { receivedAt }, (await admin()).cookie);

  it('after inputs, received within the window: cancelled, no automatic refund, the client gets the acknowledgement, the admin the notice and the day-10 timer', async () => {
    const o = await inProgress();
    const received = T0 + 3 * DAY; // 17 Dec 2026, 10:00 in Madrid
    at(T0 + 20 * DAY); // entered after the window closed: the window is checked at receivedAt
    const res = await byEmail(o.orderId, received);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'cancelled', refundId: null });
    expect(await one('select status, withdrawn_at from orders where id = ?', o.orderId)).toEqual({ status: 'cancelled', withdrawn_at: received });
    expect(await rows("select actor, note from order_events where order_id = ? and to_status = 'cancelled'", o.orderId))
      .toEqual([{ actor: 'admin', note: 'Withdrawal by a private person, received by email' }]);
    expect(await count('refunds where order_id = ?', o.orderId)).toBe(0);
    const due = (await one<{ run_at: number | string }>("select run_at from jobs where dedupe_key = ? and status = 'queued'", `withdrawal:${o.orderId}:due`))!;
    expect(Number(due.run_at)).toBe(received + 10 * DAY);
    await runJobs();
    const ack = mailsTo(o.email).find((m) => m.subject === `We received your withdrawal from order #${o.number}`)!;
    expect(ack.text).toContain('on 17 Dec 2026, 10:00 (Madrid time)');
    expect(ack.text).toContain('Within 14 days, we’ll refund the part of the price');
    // Entered on day 20, the day-10 reminder (received + 10 days) is already due and goes with the notice.
    expect(mailsTo('hello@datonum.com').map((m) => m.subject).sort())
      .toEqual([`Refund due for withdrawal: order #${o.number}`, `Withdrawal after inputs: order #${o.number}`]);
  });

  it('before inputs: the whole total is refunded, as for the button', async () => {
    const o = await requested();
    at(T0 + 5 * DAY);
    const res = await byEmail(o.orderId, T0 + DAY);
    expect(res.status).toBe(200);
    expect(await rows('select amount_minor, reason from refunds where order_id = ?', o.orderId)).toEqual([{ amount_minor: o.total, reason: 'withdrawal' }]);
  });

  it('receivedAt after the window is 409 not_withdrawable and changes nothing', async () => {
    const o = await requested();
    at(T0 + 30 * DAY);
    const res = await byEmail(o.orderId, T0 + 16 * DAY);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_withdrawable' });
    expect(await one('select status, withdrawn_at from orders where id = ?', o.orderId)).toEqual({ status: 'data_requested', withdrawn_at: null });
  });

  it('a future receivedAt, one before payment, a non-number and a non-admin are refused', async () => {
    const o = await requested();
    at(T0 + DAY);
    for (const bad of [Date.now() + 60_000, 'yesterday', null, 0]) expect((await byEmail(o.orderId, bad)).status, String(bad)).toBe(400);
    expect((await byEmail(o.orderId, T0 - 60_000)).status).toBe(400);
    expect((await call('POST', `/api/admin/orders/${o.orderId}/withdraw`, { receivedAt: T0 }, o.cookie)).status).toBe(404);
    expect((await byEmail('nope', T0)).status).toBe(404);
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('data_requested');
  });
});
