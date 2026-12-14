// Plan 3b, Task 8 (Ros, 13 Dec 2026): a delivered order not marked live 14 days after delivery closes by itself, with a client
// reminder on day 11 and a client email on the close. QB8: the last day is the Madrid calendar day 14 days after delivery and
// it ends at midnight Madrid (goLiveDeadline, src/lib/orderView.ts); the card, the reminder, the live route's guarantee cutoff,
// the close timer and the admin's close all use it. The two timers are queued in onTransition on `delivered`; `measuring`,
// `refunded` and `cancelled` stop both, `done` the reminder. The close goes through closeNeverLive (worker/lib/neverLive.ts),
// which the admin's manual close shares. The clock is faked (Date only) so the days are exact.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from './env';
import { call } from './helpers';
import { goLiveDeadline } from '../../src/lib/orderView';
import { admin, count, paidOrder, putSettings, resetSettings, useFakes, type Body } from './orderSetup';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { goLiveReminderEmail, neverLiveClosedEmail } from '../../worker/lib/emails';
import { runDueJobs } from '../../worker/lib/jobs';
import { testMailer } from '../../worker/lib/mailer';
import { markPaid, transition, type OrderStatus } from '../../worker/lib/orders';
import { runOrderTimer } from '../../worker/lib/orderTimers';

const DAY = 86_400_000;
/**
 * 14 Dec 2026, 10:00 in Madrid. Delivery is two days later (16 Dec, 10:00), so the reminder is due on 27 Dec at 10:00 and the
 * last day to click "It’s live" is 30 Dec, which ends at 23:59:59.999 Madrid (22:59:59.999 UTC, winter time).
 */
const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);
const DELIVERED = T0 + 2 * DAY;
const DEADLINE = Date.UTC(2026, 11, 30, 22, 59, 59, 999);
const NOTE = 'Closed automatically: not live 14 days after delivery.';

beforeEach(async () => {
  useFakes();
  openBus();
  testMailer.reset();
  // Only this test's jobs run: every earlier queued job of the file is set aside.
  await env.DB.prepare("update jobs set status = 'cancelled' where status = 'queued'").run();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await resetSettings();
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
  it('delivery queues both timers (delivered + 11 days, and just after the end of the Madrid day 14 days on); nothing runs before', async () => {
    const o = await delivered();
    expect(goLiveDeadline(DELIVERED)).toBe(DEADLINE);
    expect(await timer(`golive:${o.orderId}:reminder`)).toMatchObject({ payload: { action: 'go-live-reminder', orderId: o.orderId }, run_at: DELIVERED + 11 * DAY, status: 'queued' });
    expect(await timer(`golive:${o.orderId}:close`)).toMatchObject({ payload: { action: 'never-live-close', orderId: o.orderId }, run_at: DEADLINE + 1, status: 'queued' });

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

  it('after the last day ends the order closes: done, guarantee void, the system event with its note, one done event, one email, the stream event; the deletion timers stay', async () => {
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
      // Day 14 at the delivery's time of day, and the last ms of that Madrid day: still open (QB8).
      await runAt(DELIVERED + 14 * DAY);
      await runAt(DEADLINE);
      expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('delivered');
      await runAt(DEADLINE + 1);
    } finally {
      offs.forEach((off) => off());
    }
    expect(await one('select status, guarantee_void, done_at from orders where id = ?', o.orderId)).toEqual({ status: 'done', guarantee_void: 'never_live', done_at: DEADLINE + 1 });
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
    expect(await timer(`inputs-del:${o.orderId}`)).toMatchObject({ run_at: DEADLINE + 1 + 30 * DAY, status: 'queued' });
    // The close job that ran ends done: `done` stops only the reminder.
    expect(await timer(`golive:${o.orderId}:close`)).toMatchObject({ status: 'done' });

    // A second run of the close timer: nothing more.
    await runOrderTimer(env, { action: 'never-live-close', orderId: o.orderId });
    await runAt(DEADLINE + 1000);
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
    at(DEADLINE);
    await runOrderTimer(env, { action: 'never-live-close', orderId: early.orderId });
    expect((await one('select status from orders where id = ?', early.orderId))!.status).toBe('delivered');

    await expect(runOrderTimer(env, { action: 'never-live-close', orderId: 'nope' })).resolves.toBeUndefined();
    await runAt(DEADLINE);
    expect(closes(r.email, r.number)).toHaveLength(0);
    expect(reminders(r.email)).toHaveLength(0);
  });
});

describe('plan 4: the go-live emails print the order\'s own guarantee period', () => {
  it('a 120-day order after a Save to 60: the reminder and the close both say 120-day', async () => {
    const o = await delivered({ guarantee: true });
    await env.DB.prepare('update orders set guarantee_days = 120 where id = ?').bind(o.orderId).run();
    await putSettings((s) => (s.guarantee.days = 60));
    await runAt(DELIVERED + 11 * DAY);
    expect(reminders(o.email)[0]!.text).toContain('It also keeps your 120-day payback guarantee.');
    await runAt(DEADLINE + 1000);
    expect(closes(o.email, o.number)[0]!.text).toContain('The 120-day payback guarantee no longer applies.');
  });
});

describe('the last day ends at midnight Madrid (QB8)', () => {
  const live = (o: { orderId: string; cookie: string }) => call('POST', `/api/orders/${o.orderId}/live`, undefined, o.cookie);
  const row = (id: string) => one('select status, guarantee_void from orders where id = ?', id);

  it('"It’s live" at 23:59 Madrid on the last day: measuring with the guarantee, and the close timer is cancelled', async () => {
    const o = await delivered({ guarantee: true });
    at(Date.UTC(2026, 11, 30, 22, 59, 0));
    expect((await live(o)).status).toBe(200);
    expect(await row(o.orderId)).toEqual({ status: 'measuring', guarantee_void: null });
    expect(await timer(`golive:${o.orderId}:close`)).toMatchObject({ status: 'cancelled' });
    await runAt(DEADLINE + 1);
    expect(await row(o.orderId)).toEqual({ status: 'measuring', guarantee_void: null });
    expect(closes(o.email, o.number)).toHaveLength(0);
  });

  it('00:00 Madrid the next day: a click before the close job ran goes live without the guarantee; after it, the order is closed and the click is a 409', async () => {
    const first = await delivered({ guarantee: true });
    at(DEADLINE + 1);
    expect((await live(first)).status).toBe(200);
    expect(await row(first.orderId)).toEqual({ status: 'measuring', guarantee_void: 'late_go_live' });

    const closed = await delivered({ guarantee: true });
    await runAt(DEADLINE + 1);
    expect(await row(closed.orderId)).toEqual({ status: 'done', guarantee_void: 'never_live' });
    const res = await live(closed);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_delivered' });
    expect(closes(closed.email, closed.number)).toHaveLength(1);
  });

  it('across a clock change the last day still ends at midnight Madrid: summer time (CEST) and winter time (CET)', async () => {
    // Delivered 20 Mar 2027, 12:00 CET; Madrid moves to summer time on 28 Mar: the last day, 3 Apr, ends at 21:59:59.999 UTC.
    const spring = goLiveDeadline(Date.UTC(2027, 2, 20, 11, 0, 0));
    expect(spring).toBe(Date.UTC(2027, 3, 3, 21, 59, 59, 999));
    // Delivered 20 Oct 2026, 23:30 CEST (21:30 UTC); winter time from 25 Oct: the last day, 3 Nov, ends at 22:59:59.999 UTC.
    expect(goLiveDeadline(Date.UTC(2026, 9, 20, 21, 30, 0))).toBe(Date.UTC(2026, 10, 3, 22, 59, 59, 999));

    // The timer follows it: an order delivered on 20 Mar 2027 closes only after that instant.
    at(Date.UTC(2027, 2, 18, 11, 0, 0));
    const p = await paidOrder();
    expect(await markPaid(env, { orderId: p.orderId, sessionId: p.sid, paymentIntent: 'pi_1', via: 'webhook' })).toBe('paid');
    await runDueJobs(env, () => Date.now());
    await move(p.orderId, 'in_progress', Date.UTC(2027, 2, 19, 11, 0, 0));
    await move(p.orderId, 'delivered', Date.UTC(2027, 2, 20, 11, 0, 0));
    expect(await timer(`golive:${p.orderId}:close`)).toMatchObject({ run_at: spring + 1 });
    await runAt(spring);
    expect(await row(p.orderId)).toMatchObject({ status: 'delivered' });
    await runAt(spring + 1);
    expect(await row(p.orderId)).toMatchObject({ status: 'done', guarantee_void: 'never_live' });
  });
});

describe('the admin close (fallback) shares the helper', () => {
  const status = async (id: string, to: string, note?: string) =>
    call('POST', `/api/admin/orders/${id}/status`, { to, ...(note !== undefined ? { note } : {}) }, (await admin()).cookie);

  it('day 13: 409 too_early; day 15 with a note: the same close, actor admin, the same email', async () => {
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
    // `done` stops the reminder; the close timer stays and finds the order done when it runs (a no-op).
    expect(await timer(`golive:${o.orderId}:reminder`)).toMatchObject({ status: 'cancelled' });
    expect(await timer(`golive:${o.orderId}:close`)).toMatchObject({ status: 'queued' });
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
    const plain = goLiveReminderEmail({ names: ['support-inbox'], delivered: '16 Dec', closeOn: '30 Dec', guarantee: false, guaranteeDays: 90, orderUrl: url });
    expect(plain.subject).toBe('Is your fixed workflow live?');
    expect(plain.text).toContain('We delivered the fixed copy of support-inbox on 16 Dec. Once it’s running, click “It’s live” on the order page by 30 Dec. That starts the measurement week.\n\nIf it isn’t marked live by then, we’ll close the order.\n');
    expect(plain.text).not.toContain('guarantee');
    expect(plain.html).toContain('<b>support-inbox</b>');
    expect(plain.html).toContain('Open the order</a>');
    expect(plain.html).toContain(`href="${url}"`);

    const kept = goLiveReminderEmail({ names: ['support-inbox'], delivered: '16 Dec', closeOn: '30 Dec', guarantee: true, guaranteeDays: 90, orderUrl: url });
    expect(kept.text).toContain('That starts the measurement week. It also keeps your 90-day payback guarantee.');
    expect(kept.text).toContain('If it isn’t marked live by then, we’ll close the order. After that, the guarantee no longer applies.');

    const many = goLiveReminderEmail({ names: ['a', 'b'], delivered: '16 Dec', closeOn: '30 Dec', guarantee: false, guaranteeDays: 90, orderUrl: url });
    expect(many.subject).toBe('Are your fixed workflows live?');
    expect(many.text).toContain('We delivered the fixed copies of a and b on 16 Dec. Once they’re running, click “It’s live”');
    expect(many.text).toContain('If they aren’t marked live by then, we’ll close the order.');
    expect(many.text).not.toContain('If it isn’t');
    expect(goLiveReminderEmail({ names: ['<x>'], delivered: '16 Dec', closeOn: '30 Dec', guarantee: false, guaranteeDays: 90, orderUrl: url }).html).toContain('<b>&lt;x&gt;</b>');
  });

  it('the close: subject with the order number; the guarantee sentence only with a guaranteed line', () => {
    const plain = neverLiveClosedEmail({ number: 1042, names: ['support-inbox'], delivered: '16 Dec', guarantee: false, guaranteeDays: 90, orderUrl: url });
    expect(plain.subject).toBe('Order #1042 is closed');
    expect(plain.text).toContain('We delivered support-inbox on 16 Dec. It wasn’t marked live within 14 days, so we closed the order.\n\nThe fixed workflow and its report stay in your account.');
    expect(plain.text).not.toContain('guarantee');
    expect(plain.html).toContain('Open the order</a>');

    const lost = neverLiveClosedEmail({ number: 1042, names: ['support-inbox'], delivered: '16 Dec', guarantee: true, guaranteeDays: 90, orderUrl: url });
    expect(lost.text).toContain('so we closed the order. The 90-day payback guarantee no longer applies.');
    expect(neverLiveClosedEmail({ number: 7, names: ['a', 'b'], delivered: '16 Dec', guarantee: false, guaranteeDays: 90, orderUrl: url }).text)
      .toContain('We delivered a and b on 16 Dec. They weren’t marked live within 14 days, so we closed the order.\n\nThe fixed workflows and their report stay in your account.');
  });
});
