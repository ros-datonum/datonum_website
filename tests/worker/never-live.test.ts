// Plan 3b, Task 8 (Ros, 13 Dec 2026): a delivered order not marked live 14 days after delivery closes by itself, with a client
// reminder on day 11 and a client email on the close. The two timers are queued in onTransition on `delivered` and stopped by
// any later status; the close goes through closeNeverLive (worker/lib/neverLive.ts), which the admin's manual close shares.
// The clock is faked (Date only) so the days are exact.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from './env';
import { call } from './helpers';
import { admin, count, paidOrder, useFakes, type Body } from './orderSetup';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { goLiveReminderEmail, neverLiveClosedEmail } from '../../worker/lib/emails';
import { runDueJobs } from '../../worker/lib/jobs';
import { testMailer } from '../../worker/lib/mailer';
import { markPaid, transition, type OrderStatus } from '../../worker/lib/orders';
import { runOrderTimer } from '../../worker/lib/orderTimers';

const DAY = 86_400_000;
/** 14 Dec 2026, 10:00 in Madrid. Delivery is two days later (16 Dec), so the reminder is due on 27 Dec and the close on 30 Dec. */
const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);
const DELIVERED = T0 + 2 * DAY;
const NOTE = 'Closed automatically: not live 14 days after delivery.';

beforeEach(async () => {
  useFakes();
  openBus();
  testMailer.reset();
  // Only this test's jobs run: every earlier queued job of the file is set aside.
  await env.DB.prepare("update jobs set status = 'cancelled' where status = 'queued'").run();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const one = <T = Body>(q: string, ...args: unknown[]) => env.DB.prepare(q).bind(...args).first<T>();
const at = (t: number) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(t);
};
/** Sets the clock to `t` and runs every job due by then. */
const runAt = async (t: number) => {
  at(t);
  await runDueJobs(env, () => Date.now());
};
const timer = (key: string) => one('select payload, run_at, status from jobs where kind = \'order-timer\' and dedupe_key = ?', key);
const reminders = (email: string) => testMailer.sent.filter((m) => m.to === email && m.subject === 'Is your fixed workflow live?');
const closes = (email: string, n: number) => testMailer.sent.filter((m) => m.to === email && m.subject === `Order #${n} is closed`);
const numberOf = async (id: string) => Number((await one<{ number: number }>('select number from orders where id = ?', id))!.number);

async function move(orderId: string, to: OrderStatus, t: number) {
  at(t);
  await env.DB.tx((db) => transition(db, orderId, to, 'system'));
}

/** A paid order moved to in_progress and delivered at DELIVERED (onTransition queues its timers); payment jobs done. */
async function delivered(o: { guarantee?: boolean } = {}) {
  at(T0);
  const p = await paidOrder();
  expect(await markPaid(env, { orderId: p.orderId, sessionId: p.sid, paymentIntent: 'pi_1', via: 'webhook' })).toBe('paid');
  if (o.guarantee) await env.DB.prepare('update order_lines set guarantee_offered = true where order_id = ?').bind(p.orderId).run();
  await runDueJobs(env, () => Date.now());
  await move(p.orderId, 'in_progress', T0 + DAY);
  await move(p.orderId, 'delivered', DELIVERED);
  testMailer.reset();
  return { ...p, number: await numberOf(p.orderId) };
}

describe('the go-live timers', () => {
  it('delivery queues both timers (delivered + 11 days and + 14 days); nothing runs before', async () => {
    const o = await delivered();
    expect(await timer(`golive:${o.orderId}:reminder`)).toMatchObject({ payload: { action: 'go-live-reminder', orderId: o.orderId }, run_at: DELIVERED + 11 * DAY, status: 'queued' });
    expect(await timer(`golive:${o.orderId}:close`)).toMatchObject({ payload: { action: 'never-live-close', orderId: o.orderId }, run_at: DELIVERED + 14 * DAY, status: 'queued' });

    await runAt(DELIVERED + 10 * DAY);
    await runAt(DELIVERED + 11 * DAY - 1);
    expect(reminders(o.email)).toHaveLength(0);
    expect(await timer(`golive:${o.orderId}:reminder`)).toMatchObject({ status: 'queued' });
    expect(await timer(`golive:${o.orderId}:close`)).toMatchObject({ status: 'queued' });
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('delivered');
  });

  it('the reminder goes once at day 11; an order put live on day 9 gets none and its close timer is cancelled', async () => {
    const o = await delivered();
    await runAt(DELIVERED + 11 * DAY);
    const [mail, ...more] = reminders(o.email);
    expect(more).toHaveLength(0);
    expect(mail!.text).toContain('We delivered the fixed copy of flow-0 on 16 Dec. Once it’s running, click “It’s live” on the order page by 30 Dec. That starts the measurement week.');
    expect(mail!.text).toContain('If it isn’t marked live by then, we’ll close the order.');
    // No guaranteed line on this order: no guarantee sentence.
    expect(mail!.text).not.toContain('guarantee');
    expect(mail!.text).toContain(`Open the order: ${env.SITE_URL}/account/orders#order-${o.orderId}`);

    // The timer again (delivery is at least once): no second email.
    await runOrderTimer(env, { action: 'go-live-reminder', orderId: o.orderId });
    await runAt(DELIVERED + 11 * DAY + 1000);
    expect(reminders(o.email)).toHaveLength(1);

    const live = await delivered();
    await move(live.orderId, 'measuring', DELIVERED + 9 * DAY);
    expect(await timer(`golive:${live.orderId}:reminder`)).toMatchObject({ status: 'cancelled' });
    expect(await timer(`golive:${live.orderId}:close`)).toMatchObject({ status: 'cancelled' });
    // A stray run of either timer does nothing for a live order.
    at(DELIVERED + 14 * DAY);
    await runOrderTimer(env, { action: 'go-live-reminder', orderId: live.orderId });
    await runOrderTimer(env, { action: 'never-live-close', orderId: live.orderId });
    await runAt(DELIVERED + 14 * DAY);
    expect(reminders(live.email)).toHaveLength(0);
    expect((await one('select status from orders where id = ?', live.orderId))!.status).toBe('measuring');
  });

  it('the reminder of an order with a guaranteed line says the guarantee is kept by going live and ends with the close', async () => {
    const o = await delivered({ guarantee: true });
    await runAt(DELIVERED + 11 * DAY);
    const [mail] = reminders(o.email);
    expect(mail!.text).toContain('That starts the measurement week. It also keeps your 90-day payback guarantee.');
    expect(mail!.text).toContain('If it isn’t marked live by then, we’ll close the order. After that, the guarantee no longer applies.');
  });

  it('at day 14 the order closes: done, guarantee void, the system event with its note, one done event, one email, the stream event; the deletion timers stay', async () => {
    const o = await delivered({ guarantee: true });
    await runAt(DELIVERED + 11 * DAY);
    testMailer.reset();
    const own: LiveEvent[] = [];
    const admins: LiveEvent[] = [];
    const offs = [
      subscribe({ userId: o.userId, sessionHash: 's', isAdmin: false }, (e) => own.push(e)),
      subscribe({ userId: 'admin', sessionHash: 'a', isAdmin: true }, (e) => admins.push(e)),
    ];
    try {
      await runAt(DELIVERED + 14 * DAY - 1);
      expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('delivered');
      await runAt(DELIVERED + 14 * DAY);
    } finally {
      offs.forEach((off) => off());
    }
    expect(await one('select status, guarantee_void, done_at from orders where id = ?', o.orderId)).toEqual({ status: 'done', guarantee_void: 'never_live', done_at: DELIVERED + 14 * DAY });
    expect(await one("select actor, from_status, note from order_events where order_id = ? and to_status = 'done'", o.orderId)).toEqual({ actor: 'system', from_status: 'delivered', note: NOTE });
    expect(await count("funnel_events where order_id = ? and kind = 'done'", o.orderId)).toBe(1);
    expect(own).toEqual([{ type: 'order', orderId: o.orderId, status: 'done', change: 'status' }]);
    expect(admins).toContainEqual({ type: 'admin', change: 'order', orderId: o.orderId });

    const [mail, ...more] = closes(o.email, o.number);
    expect(more).toHaveLength(0);
    expect(mail!.text).toContain('We delivered flow-0 on 16 Dec. It wasn’t marked live within 14 days, so we closed the order. The 90-day payback guarantee no longer applies.');
    expect(mail!.text).toContain('The fixed workflow and its report stay in your account.');
    expect(mail!.text).toContain(`Open the order: ${env.SITE_URL}/account/orders#order-${o.orderId}`);

    // The spend proof still goes at delivery + 44 days, the inputs 30 days after the close.
    expect(await timer(`proof:${o.orderId}:delivered`)).toMatchObject({ run_at: DELIVERED + 44 * DAY, status: 'queued' });
    expect(await timer(`inputs-del:${o.orderId}`)).toMatchObject({ run_at: DELIVERED + 44 * DAY, status: 'queued' });

    // A second run of the close timer: nothing more.
    await runOrderTimer(env, { action: 'never-live-close', orderId: o.orderId });
    await runAt(DELIVERED + 14 * DAY + 1000);
    expect(closes(o.email, o.number)).toHaveLength(1);
    expect(await count("order_events where order_id = ? and to_status = 'done'", o.orderId)).toBe(1);
    expect(await count("funnel_events where order_id = ? and kind = 'done'", o.orderId)).toBe(1);
  });

  it('the close skips a refunded order, an early run and a gone order', async () => {
    const r = await delivered();
    await move(r.orderId, 'refunded', DELIVERED + 3 * DAY);
    expect(await timer(`golive:${r.orderId}:close`)).toMatchObject({ status: 'cancelled' });
    at(DELIVERED + 14 * DAY);
    await runOrderTimer(env, { action: 'never-live-close', orderId: r.orderId });
    await runOrderTimer(env, { action: 'go-live-reminder', orderId: r.orderId });
    expect((await one('select status, guarantee_void from orders where id = ?', r.orderId))).toEqual({ status: 'refunded', guarantee_void: null });

    const early = await delivered();
    at(DELIVERED + 14 * DAY - 1);
    await runOrderTimer(env, { action: 'never-live-close', orderId: early.orderId });
    expect((await one('select status from orders where id = ?', early.orderId))!.status).toBe('delivered');

    await expect(runOrderTimer(env, { action: 'never-live-close', orderId: 'nope' })).resolves.toBeUndefined();
    await runAt(DELIVERED + 14 * DAY - 1);
    expect(closes(r.email, r.number)).toHaveLength(0);
    expect(reminders(r.email)).toHaveLength(0);
  });
});

describe('the admin close (fallback) shares the helper', () => {
  const status = async (id: string, to: string, note?: string) =>
    call('POST', `/api/admin/orders/${id}/status`, { to, ...(note !== undefined ? { note } : {}) }, (await admin()).cookie);

  it('day 13: 409 too_early; day 15 with a note: the same close, actor admin, the same email', async () => {
    vi.useRealTimers();
    const o = await delivered();
    vi.useRealTimers();
    await env.DB.prepare('update orders set delivered_at = ? where id = ?').bind(Date.now() - 13 * DAY, o.orderId).run();
    const early = await status(o.orderId, 'done', 'Never put it live.');
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ error: 'too_early' });

    const deliveredAt = Date.now() - 15 * DAY;
    await env.DB.prepare('update orders set delivered_at = ? where id = ?').bind(deliveredAt, o.orderId).run();
    const own: LiveEvent[] = [];
    const off = subscribe({ userId: o.userId, sessionHash: 's', isAdmin: false }, (e) => own.push(e));
    try {
      expect((await status(o.orderId, 'done', 'Never put it live.')).status).toBe(200);
    } finally {
      off();
    }
    expect(own).toEqual([{ type: 'order', orderId: o.orderId, status: 'done', change: 'status' }]);
    expect(await one('select status, guarantee_void from orders where id = ?', o.orderId)).toEqual({ status: 'done', guarantee_void: 'never_live' });
    expect(await one("select actor, note from order_events where order_id = ? and to_status = 'done'", o.orderId)).toEqual({ actor: 'admin', note: 'Never put it live.' });
    expect(await count("funnel_events where order_id = ? and kind = 'done'", o.orderId)).toBe(1);
    // The close cancelled the timers that were still queued.
    expect(await timer(`golive:${o.orderId}:close`)).toMatchObject({ status: 'cancelled' });
    await runDueJobs(env);
    const [mail, ...more] = closes(o.email, o.number);
    expect(more).toHaveLength(0);
    expect(mail!.text).toContain('It wasn’t marked live within 14 days, so we closed the order.');
    expect(mail!.text).not.toContain('guarantee');
  });
});

describe('the emails', () => {
  const url = 'https://datonum.com/account/orders#order-o1';

  it('the reminder: subject, the dates, the button; the guarantee sentences only with a guaranteed line', () => {
    const plain = goLiveReminderEmail({ names: ['support-inbox'], delivered: '16 Dec', closeOn: '30 Dec', guarantee: false, orderUrl: url });
    expect(plain.subject).toBe('Is your fixed workflow live?');
    expect(plain.text).toContain('We delivered the fixed copy of support-inbox on 16 Dec. Once it’s running, click “It’s live” on the order page by 30 Dec. That starts the measurement week.\n\nIf it isn’t marked live by then, we’ll close the order.\n');
    expect(plain.text).not.toContain('guarantee');
    expect(plain.html).toContain('<b>support-inbox</b>');
    expect(plain.html).toContain('Open the order</a>');
    expect(plain.html).toContain(`href="${url}"`);

    const kept = goLiveReminderEmail({ names: ['support-inbox'], delivered: '16 Dec', closeOn: '30 Dec', guarantee: true, orderUrl: url });
    expect(kept.text).toContain('That starts the measurement week. It also keeps your 90-day payback guarantee.');
    expect(kept.text).toContain('If it isn’t marked live by then, we’ll close the order. After that, the guarantee no longer applies.');

    const many = goLiveReminderEmail({ names: ['a', 'b'], delivered: '16 Dec', closeOn: '30 Dec', guarantee: false, orderUrl: url });
    expect(many.subject).toBe('Are your fixed workflows live?');
    expect(many.text).toContain('We delivered the fixed copies of a and b on 16 Dec. Once they’re running, click “It’s live”');
    expect(goLiveReminderEmail({ names: ['<x>'], delivered: '16 Dec', closeOn: '30 Dec', guarantee: false, orderUrl: url }).html).toContain('<b>&lt;x&gt;</b>');
  });

  it('the close: subject with the order number; the guarantee sentence only with a guaranteed line', () => {
    const plain = neverLiveClosedEmail({ number: 1042, names: ['support-inbox'], delivered: '16 Dec', guarantee: false, orderUrl: url });
    expect(plain.subject).toBe('Order #1042 is closed');
    expect(plain.text).toContain('We delivered support-inbox on 16 Dec. It wasn’t marked live within 14 days, so we closed the order.\n\nThe fixed workflow and its report stay in your account.');
    expect(plain.text).not.toContain('guarantee');
    expect(plain.html).toContain('Open the order</a>');

    const lost = neverLiveClosedEmail({ number: 1042, names: ['support-inbox'], delivered: '16 Dec', guarantee: true, orderUrl: url });
    expect(lost.text).toContain('so we closed the order. The 90-day payback guarantee no longer applies.');
    expect(neverLiveClosedEmail({ number: 7, names: ['a', 'b'], delivered: '16 Dec', guarantee: false, orderUrl: url }).text)
      .toContain('We delivered a and b on 16 Dec. It wasn’t marked live within 14 days, so we closed the order.\n\nThe fixed workflows and their report stay in your account.');
  });
});
