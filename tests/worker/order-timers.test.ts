// Plan 3, Task 12: the timed order actions (`order-timer` jobs, worker/lib/orderTimers.ts). Each one is enqueued in
// onTransition (P22) or at order creation, runs at its due time and re-checks its condition when it runs; a file already
// gone is not an error (P34). The runner never polls: it sleeps on a one-shot timer until the next due time.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from './env';
import { admin, paidOrder, putSettings, resetSettings, startCheckout, stripe, useFakes, withOrder, type Body } from './orderSetup';
import { call } from './helpers';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { runDueJobs, startJobRunner } from '../../worker/lib/jobs';
import { testMailer } from '../../worker/lib/mailer';
import { markPaid, transition, type OrderStatus } from '../../worker/lib/orders';
import { runOrderTimer } from '../../worker/lib/orderTimers';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);

const runners: { stop(): Promise<void> }[] = [];
beforeEach(() => {
  useFakes();
  openBus();
  testMailer.reset();
});
afterEach(async () => {
  for (const r of runners.splice(0)) await r.stop();
  await resetSettings();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const sql = <T = Body>(q: string, ...a: unknown[]) => env.DB.prepare(q).bind(...a).all<T>().then((r) => r.results);
const one = <T = Body>(q: string, ...a: unknown[]) => env.DB.prepare(q).bind(...a).first<T>();
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

async function settle(cond: () => boolean | Promise<boolean> = () => false, rounds = 2000): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (await cond()) return;
    await new Promise((r) => setImmediate(r));
  }
}

/** Sets the fake clock (Date only) to `at`. */
const at = (t: number) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(t);
};

/** A paid order (data_requested), paid at the fake time `t`. */
async function requested(t = Date.now()) {
  at(t);
  const o = await paidOrder();
  expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: 'pi_1', via: 'webhook' })).toBe('paid');
  return o;
}

/** Moves the order through transition() (so onTransition runs) at the fake time `t`. */
async function move(orderId: string, to: OrderStatus, t: number) {
  at(t);
  await env.DB.tx((db) => transition(db, orderId, to, 'system'));
}

let fileSeq = 0;
const DIRS = { input: 'inputs', spend_proof: 'spend-proof', fixed: 'delivery', report: 'delivery' } as const;
/** A stored order file with its row, as the upload routes leave it. */
async function seedFile(o: { userId: string; orderId: string }, kind: keyof typeof DIRS) {
  const id = `file${++fileSeq}x${Math.random().toString(36).slice(2, 8)}`;
  const key = `u/${o.userId}/orders/${o.orderId}/${DIRS[kind]}/${kind === 'fixed' ? 'fixed-' : kind === 'report' ? 'report-' : ''}${id}.${kind === 'report' || kind === 'spend_proof' ? 'pdf' : 'json'}`;
  await env.FILES.put(key, 'x');
  await env.DB.prepare('insert into order_files (id, order_id, kind, name, file_key, size, created_at) values (?, ?, ?, ?, ?, 1, ?)').bind(id, o.orderId, kind, `${kind}.x`, key, Date.now()).run();
  return { id, key };
}
const stored = async (key: string) => (await env.FILES.get(key)) !== null;
const fileRow = (id: string) => one<{ deleted_at: number | null }>('select deleted_at from order_files where id = ?', id);
const timer = (key: string) => one('select payload, run_at, status from jobs where kind = \'order-timer\' and dedupe_key = ?', key);
const reminders = (email: string) => testMailer.sent.filter((m) => m.to === email && m.subject === 'Reminder: we’re waiting for your inputs');
const adminMail = (n: number) => testMailer.sent.filter((m) => m.to === 'hello@datonum.com' && m.subject === `No inputs after 60 days: order #${n}`);
const numberOf = async (id: string) => Number((await one<{ number: number }>('select number from orders where id = ?', id))!.number);

/* ---------- payment timers ---------- */

describe('inputs reminder and the day-60 notice', () => {
  it('payment enqueues the reminder (+3 days) and the day-60 notice (+60 days) and stops the unpaid timer; nothing runs before its time and the runner makes no query in between', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 });
    // Only this test's jobs: every earlier queued job of the file is set aside.
    await env.DB.prepare("update jobs set status = 'cancelled' where status = 'queued'").run();
    const o = await paidOrder();
    expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: 'pi_1', via: 'webhook' })).toBe('paid');
    const paidAt = Number((await one('select paid_at from orders where id = ?', o.orderId))!.paid_at);
    expect(paidAt).toBe(T0);
    expect(await timer(`inputs:${o.orderId}:reminder`)).toMatchObject({ payload: { action: 'inputs-reminder', orderId: o.orderId }, run_at: T0 + 3 * DAY, status: 'queued' });
    expect(await timer(`inputs:${o.orderId}:60`)).toMatchObject({ payload: { action: 'inputs-60-day', orderId: o.orderId }, run_at: T0 + 60 * DAY, status: 'queued' });
    // Carry-over (Task 11 review): the unpaid-order timer ends with the payment.
    expect(await timer(`unpaid:${o.orderId}`)).toMatchObject({ status: 'cancelled' });

    const r = startJobRunner(env);
    runners.push(r);
    // The invoice job and email 3 run now.
    await settle(() => testMailer.sent.some((m) => m.to === o.email && /confirmed$/.test(m.subject)));
    await settle();
    const prepare = vi.spyOn(env.DB, 'prepare');
    const lock = vi.spyOn(env.DB, 'tryLock');

    await vi.advanceTimersByTimeAsync(T0 + 3 * DAY - 1 - Date.now());
    await settle();
    expect(prepare).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
    expect(reminders(o.email)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await settle(() => reminders(o.email).length === 1);
    await settle();
    expect(reminders(o.email)).toHaveLength(1);
    expect(lock).toHaveBeenCalled();

    // Past the 24.8-day setTimeout limit the runner re-arms itself without asking the database.
    prepare.mockClear();
    lock.mockClear();
    await vi.advanceTimersByTimeAsync(T0 + 60 * DAY - 1 - Date.now());
    await settle();
    expect(prepare).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
    expect(adminMail(await numberOf(o.orderId))).toHaveLength(0);

    prepare.mockRestore();
    lock.mockRestore();
    await vi.advanceTimersByTimeAsync(1);
    const n = await numberOf(o.orderId);
    await settle(() => adminMail(n).length === 1);
    expect(adminMail(n)).toHaveLength(1);
    expect(reminders(o.email)).toHaveLength(1);
  });

  it('the reminder sends email 4 once, even when the timer runs twice; nothing when inputs exist or the order moved on', async () => {
    const o = await requested();
    await runDueJobs(env);
    testMailer.reset();
    await runOrderTimer(env, { action: 'inputs-reminder', orderId: o.orderId });
    await runOrderTimer(env, { action: 'inputs-reminder', orderId: o.orderId });
    await runDueJobs(env);
    await runOrderTimer(env, { action: 'inputs-reminder', orderId: o.orderId });
    await runDueJobs(env);
    const [mail, ...more] = reminders(o.email);
    expect(more).toHaveLength(0);
    expect(mail!.text).toContain('We can’t start the fix for flow-0 until we have 10–20 past inputs.');
    expect(mail!.text).toContain(`Send past inputs: ${env.SITE_URL}/account/orders#order-${o.orderId}`);

    const withInputs = await requested();
    await seedFile(withInputs, 'input');
    await runDueJobs(env);
    testMailer.reset();
    await runOrderTimer(env, { action: 'inputs-reminder', orderId: withInputs.orderId });
    await runDueJobs(env);
    expect(reminders(withInputs.email)).toHaveLength(0);
    expect(await one("select count(*) as n from jobs where kind = 'email' and dedupe_key = ?", `email:inputs-reminder:${withInputs.orderId}`)).toEqual({ n: 0 });

    const moved = await requested();
    await move(moved.orderId, 'in_progress', Date.now());
    await runOrderTimer(env, { action: 'inputs-reminder', orderId: moved.orderId });
    await runDueJobs(env);
    expect(reminders(moved.email)).toHaveLength(0);
    // An order that is gone: nothing, no error.
    await expect(runOrderTimer(env, { action: 'inputs-reminder', orderId: 'nope' })).resolves.toBeUndefined();
  });

  it('the day-60 notice emails Ros once, names the order and terms §7, publishes inputs_60_day, and refunds nothing', async () => {
    const o = await requested();
    await runDueJobs(env);
    testMailer.reset();
    const got: LiveEvent[] = [];
    const off = subscribe({ userId: 'admin-x', sessionHash: 'h-admin-x', isAdmin: true }, (e) => got.push(e));
    try {
      await runOrderTimer(env, { action: 'inputs-60-day', orderId: o.orderId });
      await runOrderTimer(env, { action: 'inputs-60-day', orderId: o.orderId });
      await runDueJobs(env);
      await runOrderTimer(env, { action: 'inputs-60-day', orderId: o.orderId });
      await runDueJobs(env);
    } finally {
      off();
    }
    const n = await numberOf(o.orderId);
    const [mail, ...more] = adminMail(n);
    expect(more).toHaveLength(0);
    expect(mail!.text).toContain(`Order #${n} was paid 60 days ago and we still have no past inputs.`);
    expect(mail!.text).toContain('close the order and refund it in full (terms §7)');
    expect(mail!.text).toContain(`Order: ${o.orderId}`);
    expect(mail!.text).toContain('Nothing was refunded automatically.');
    expect(testMailer.sent.filter((m) => m.to === o.email)).toHaveLength(0);
    expect(got).toEqual([{ type: 'admin', change: 'inputs_60_day', orderId: o.orderId }]);
    expect(await one('select count(*) as n from refunds where order_id = ?', o.orderId)).toEqual({ n: 0 });
    expect(await one("select count(*) as n from jobs where kind = 'refund' and payload->>'orderId' = ?", o.orderId)).toEqual({ n: 0 });
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('data_requested');

    // Inputs in, or a cancelled order: no notice.
    const received = await requested();
    await env.DB.prepare('update orders set inputs_received_at = ? where id = ?').bind(Date.now(), received.orderId).run();
    await runOrderTimer(env, { action: 'inputs-60-day', orderId: received.orderId });
    const cancelled = await requested();
    await move(cancelled.orderId, 'cancelled', Date.now());
    await runOrderTimer(env, { action: 'inputs-60-day', orderId: cancelled.orderId });
    await runDueJobs(env);
    expect(adminMail(await numberOf(received.orderId))).toHaveLength(0);
    expect(adminMail(await numberOf(cancelled.orderId))).toHaveLength(0);
  });
});

/* ---------- inputs and spend proof after the order ends ---------- */

describe('deleting inputs and spend proof', () => {
  it('inputs go 30 days after done (rows marked, files removed); deliverables stay', async () => {
    const o = await requested(T0);
    const input = await seedFile(o, 'input');
    const fixed = await seedFile(o, 'fixed');
    const report = await seedFile(o, 'report');
    await move(o.orderId, 'in_progress', T0 + DAY);
    await move(o.orderId, 'delivered', T0 + 5 * DAY);
    await move(o.orderId, 'done', T0 + 20 * DAY);
    const doneAt = T0 + 20 * DAY;
    expect(await timer(`inputs-del:${o.orderId}`)).toMatchObject({ payload: { action: 'delete-inputs', orderId: o.orderId }, run_at: doneAt + 30 * DAY, status: 'queued' });

    await runDueJobs(env, doneAt + 30 * DAY - 1);
    expect(await stored(input.key)).toBe(true);
    expect((await fileRow(input.id))!.deleted_at).toBeNull();

    await runDueJobs(env, doneAt + 30 * DAY);
    expect(await stored(input.key)).toBe(false);
    expect((await fileRow(input.id))!.deleted_at).toEqual(expect.any(Number));
    for (const f of [fixed, report]) {
      expect(await stored(f.key)).toBe(true);
      expect((await fileRow(f.id))!.deleted_at).toBeNull();
    }
    expect(await timer(`inputs-del:${o.orderId}`)).toMatchObject({ status: 'done' });
  });

  it('delete-inputs re-checks: an order not ended keeps its inputs; a file already gone is not an error (P34)', async () => {
    const o = await requested(T0);
    const input = await seedFile(o, 'input');
    await runOrderTimer(env, { action: 'delete-inputs', orderId: o.orderId });
    expect(await stored(input.key)).toBe(true);
    expect((await fileRow(input.id))!.deleted_at).toBeNull();

    await move(o.orderId, 'cancelled', T0 + DAY);
    await env.FILES.delete(input.key);
    await runOrderTimer(env, { action: 'delete-inputs', orderId: o.orderId });
    expect((await fileRow(input.id))!.deleted_at).toEqual(expect.any(Number));
    await expect(runOrderTimer(env, { action: 'delete-inputs', orderId: 'nope' })).resolves.toBeUndefined();
  });

  it('spend proof of an order that went live is kept through day 120 and deleted at day 150', async () => {
    const o = await requested(T0);
    const proof = await seedFile(o, 'spend_proof');
    await move(o.orderId, 'in_progress', T0 + DAY);
    await move(o.orderId, 'delivered', T0 + 5 * DAY);
    const live = T0 + 8 * DAY;
    await move(o.orderId, 'measuring', live);
    await move(o.orderId, 'done', live + 7 * DAY);
    expect(await timer(`proof:${o.orderId}:live`)).toMatchObject({ run_at: live + 150 * DAY });

    await runDueJobs(env, live + 120 * DAY);
    expect(await stored(proof.key)).toBe(true);
    await runDueJobs(env, live + 150 * DAY - 1);
    expect(await stored(proof.key)).toBe(true);
    expect((await fileRow(proof.id))!.deleted_at).toBeNull();
    await runDueJobs(env, live + 150 * DAY);
    expect(await stored(proof.key)).toBe(false);
    expect((await fileRow(proof.id))!.deleted_at).toEqual(expect.any(Number));
  });

  it('plan 4 (W5): the live timer is the order\'s own period + 60 days: 150 for a 90-day order after a Save to 60, 180 for a 120-day order', async () => {
    const ninety = await requested(T0);
    await putSettings((s) => (s.guarantee.days = 60));
    await putSettings((s) => (s.guarantee.days = 120));
    const long = await requested(T0);
    await putSettings((s) => (s.guarantee.days = 60));
    expect((await one('select guarantee_days as d from orders where id = ?', ninety.orderId))!.d).toBe(90);
    expect((await one('select guarantee_days as d from orders where id = ?', long.orderId))!.d).toBe(120);
    const proof = await seedFile(long, 'spend_proof');
    const live = T0 + 8 * DAY;
    for (const o of [ninety, long]) {
      await move(o.orderId, 'in_progress', T0 + DAY);
      await move(o.orderId, 'delivered', T0 + 5 * DAY);
      await move(o.orderId, 'measuring', live);
    }
    expect(await timer(`proof:${ninety.orderId}:live`)).toMatchObject({ run_at: live + 150 * DAY });
    expect(await timer(`proof:${long.orderId}:live`)).toMatchObject({ run_at: live + 180 * DAY });
    // The 120-day order's proof outlives day 150 and goes at day 180.
    await runDueJobs(env, live + 180 * DAY - 1);
    expect(await stored(proof.key)).toBe(true);
    await runDueJobs(env, live + 180 * DAY);
    expect(await stored(proof.key)).toBe(false);
  });

  it('a delivered order never set live loses its spend proof at delivery + 44 days; one set live on day 10 keeps it until live + 150', async () => {
    const never = await requested(T0);
    const p1 = await seedFile(never, 'spend_proof');
    await move(never.orderId, 'in_progress', T0 + DAY);
    const d1 = T0 + 2 * DAY;
    await move(never.orderId, 'delivered', d1);
    expect(await timer(`proof:${never.orderId}:delivered`)).toMatchObject({ payload: { action: 'delete-spend-proof', orderId: never.orderId, basis: 'delivered' }, run_at: d1 + 44 * DAY });

    const late = await requested(T0);
    const p2 = await seedFile(late, 'spend_proof');
    await move(late.orderId, 'in_progress', T0 + DAY);
    const d2 = T0 + 2 * DAY;
    await move(late.orderId, 'delivered', d2);
    const live = d2 + 10 * DAY;
    await move(late.orderId, 'measuring', live);

    await runDueJobs(env, d1 + 44 * DAY - 1);
    expect(await stored(p1.key)).toBe(true);
    await runDueJobs(env, d1 + 44 * DAY);
    expect(await stored(p1.key)).toBe(false);
    expect((await fileRow(p1.id))!.deleted_at).toEqual(expect.any(Number));
    // The delivery timer of the order that went live in time ran too, and did nothing.
    expect(await timer(`proof:${late.orderId}:delivered`)).toMatchObject({ status: 'done' });
    expect(await stored(p2.key)).toBe(true);
    expect((await fileRow(p2.id))!.deleted_at).toBeNull();

    await runDueJobs(env, live + 150 * DAY - 1);
    expect(await stored(p2.key)).toBe(true);
    await runDueJobs(env, live + 150 * DAY);
    expect(await stored(p2.key)).toBe(false);
  });

  it('an order set live only after day 14 loses its proof at delivery + 44 days (PF2)', async () => {
    const o = await requested(T0);
    const p = await seedFile(o, 'spend_proof');
    await move(o.orderId, 'in_progress', T0 + DAY);
    const d = T0 + 2 * DAY;
    await move(o.orderId, 'delivered', d);
    await move(o.orderId, 'measuring', d + 20 * DAY);
    await runDueJobs(env, d + 44 * DAY);
    expect(await stored(p.key)).toBe(false);
  });

  it('cancelled: inputs and spend proof go 30 days after the cancel', async () => {
    const o = await requested(T0);
    const input = await seedFile(o, 'input');
    const proof = await seedFile(o, 'spend_proof');
    const c = T0 + 2 * DAY;
    await move(o.orderId, 'cancelled', c);
    expect(await timer(`inputs-del:${o.orderId}`)).toMatchObject({ run_at: c + 30 * DAY });
    expect(await timer(`proof:${o.orderId}:ended`)).toMatchObject({ payload: { action: 'delete-spend-proof', orderId: o.orderId, basis: 'ended' }, run_at: c + 30 * DAY });
    // The payment timers ended with the cancel (Task 11).
    expect(await timer(`inputs:${o.orderId}:reminder`)).toMatchObject({ status: 'cancelled' });
    await runDueJobs(env, c + 30 * DAY - 1);
    expect(await stored(input.key)).toBe(true);
    expect(await stored(proof.key)).toBe(true);
    await runDueJobs(env, c + 30 * DAY);
    expect(await stored(input.key)).toBe(false);
    expect(await stored(proof.key)).toBe(false);
    expect((await fileRow(input.id))!.deleted_at).toEqual(expect.any(Number));
    expect((await fileRow(proof.id))!.deleted_at).toEqual(expect.any(Number));
  });

  it('a done order refunded later: the inputs timer is not queued a second time; the proof goes 30 days after the refund', async () => {
    const o = await requested(T0);
    const proof = await seedFile(o, 'spend_proof');
    await move(o.orderId, 'in_progress', T0 + DAY);
    await move(o.orderId, 'delivered', T0 + 2 * DAY);
    const live = T0 + 3 * DAY;
    await move(o.orderId, 'measuring', live);
    const done = live + 7 * DAY;
    await move(o.orderId, 'done', done);
    await runDueJobs(env, done + 30 * DAY);
    expect(await timer(`inputs-del:${o.orderId}`)).toMatchObject({ status: 'done' });
    const refundAt = live + 100 * DAY;
    await move(o.orderId, 'refunded', refundAt);
    expect(await one("select count(*) as n from jobs where dedupe_key = ?", `inputs-del:${o.orderId}`)).toEqual({ n: 1 });
    expect(await timer(`proof:${o.orderId}:ended`)).toMatchObject({ run_at: refundAt + 30 * DAY, status: 'queued' });
    await runDueJobs(env, refundAt + 30 * DAY);
    expect(await stored(proof.key)).toBe(false);
    // The live timer still runs later, finds nothing, and does not fail.
    await runDueJobs(env, live + 150 * DAY);
    expect(await timer(`proof:${o.orderId}:live`)).toMatchObject({ status: 'done' });
  });

  it('QA37: while a claim is open the proof stays and the timer comes back every 30 days; once the claim is closed the proof goes', async () => {
    const o = await requested(T0);
    const proof = await seedFile(o, 'spend_proof');
    await move(o.orderId, 'in_progress', T0 + DAY);
    await move(o.orderId, 'delivered', T0 + 2 * DAY);
    const live = T0 + 3 * DAY;
    await move(o.orderId, 'measuring', live);
    await env.DB.prepare("insert into claims (id, order_id, at, status) values (?, ?, ?, 'open')").bind(`claim-${o.orderId}`, o.orderId, live + 100 * DAY).run();
    const later = () => sql<{ run_at: number; status: string; payload: Body }>('select run_at, status, payload from jobs where dedupe_key like ? order by run_at', `proof:${o.orderId}:live:claim:%`);

    at(live + 150 * DAY);
    await runDueJobs(env);
    expect(await timer(`proof:${o.orderId}:live`)).toMatchObject({ status: 'done' });
    expect(await stored(proof.key)).toBe(true);
    expect((await fileRow(proof.id))!.deleted_at).toBeNull();
    expect(await later()).toEqual([{ run_at: live + 180 * DAY, status: 'queued', payload: { action: 'delete-spend-proof', orderId: o.orderId, basis: 'live', at: live + 180 * DAY } }]);
    // QA38: the next look comes from the timer's due time, not the clock: the same timer run again (late, at-least-once)
    // queues nothing new.
    at(live + 155 * DAY);
    await runOrderTimer(env, { action: 'delete-spend-proof', orderId: o.orderId, basis: 'live' });
    expect(await later()).toHaveLength(1);

    // Still open 30 days on: kept, and one more look queued under a key of its own.
    at(live + 180 * DAY);
    await runDueJobs(env);
    expect(await stored(proof.key)).toBe(true);
    expect((await later()).map((j) => [Number(j.run_at), j.status])).toEqual([[live + 180 * DAY, 'done'], [live + 210 * DAY, 'queued']]);

    await env.DB.prepare("update claims set status = 'rejected', closed_at = ?, close_note = 'checked' where id = ?").bind(live + 190 * DAY, `claim-${o.orderId}`).run();
    at(live + 210 * DAY);
    await runDueJobs(env);
    expect(await stored(proof.key)).toBe(false);
    expect((await fileRow(proof.id))!.deleted_at).toEqual(expect.any(Number));
    expect(await later()).toHaveLength(2);
  });

  it('delete-spend-proof re-checks: the end timer does nothing for an order that is not refunded or cancelled; the delivery timer nothing before delivery', async () => {
    const o = await requested(T0);
    const proof = await seedFile(o, 'spend_proof');
    await runOrderTimer(env, { action: 'delete-spend-proof', orderId: o.orderId, basis: 'ended' });
    await runOrderTimer(env, { action: 'delete-spend-proof', orderId: o.orderId, basis: 'delivered' });
    await runOrderTimer(env, { action: 'delete-spend-proof', orderId: o.orderId, basis: 'live' });
    await runOrderTimer(env, { action: 'delete-spend-proof', orderId: o.orderId });
    expect(await stored(proof.key)).toBe(true);
    expect((await fileRow(proof.id))!.deleted_at).toBeNull();
  });
});

/* ---------- unpaid orders ---------- */

describe('remove-unpaid', () => {
  const exists = async (id: string) => (await one('select count(*) as n from orders where id = ?', id))!.n === 1;

  it('an unpaid order is removed at day 30 with its lines, events and files; its funnel events lose the link', async () => {
    at(T0);
    const o = await withOrder();
    const created = Number((await one('select created_at from orders where id = ?', o.orderId))!.created_at);
    expect(await timer(`unpaid:${o.orderId}`)).toMatchObject({ payload: { action: 'remove-unpaid', orderId: o.orderId }, run_at: created + 30 * DAY });
    const proof = await seedFile(o, 'spend_proof');
    await env.DB.prepare("insert into funnel_events (kind, at, user_id, order_id, props) values ('order_created', ?, ?, ?, '{}')").bind(T0, o.userId, o.orderId).run();

    await runDueJobs(env, created + 30 * DAY - 1);
    expect(await exists(o.orderId)).toBe(true);
    await runDueJobs(env, created + 30 * DAY);
    expect(await exists(o.orderId)).toBe(false);
    for (const t of ['order_lines', 'order_events', 'order_files']) expect(await one(`select count(*) as n from ${t} where order_id = ?`, o.orderId)).toEqual({ n: 0 });
    expect(await stored(proof.key)).toBe(false);
    expect(await one('select count(*) as n from funnel_events where order_id = ?', o.orderId)).toEqual({ n: 0 });
    expect(await one("select count(*) as n from funnel_events where kind = 'order_created' and user_id = ? and order_id is null", o.userId)).toEqual({ n: 1 });
    expect(await timer(`unpaid:${o.orderId}`)).toMatchObject({ status: 'done' });
  });

  it('QA37: after the removal the owner\'s streams get an order event (the open orders page refetches and drops it); a deleted account gets none', async () => {
    const o = await withOrder();
    const got: LiveEvent[] = [];
    const off = subscribe({ userId: o.userId, sessionHash: `h-${o.userId}`, isAdmin: false }, (e) => got.push(e));
    try {
      await runOrderTimer(env, { action: 'remove-unpaid', orderId: o.orderId });
    } finally {
      off();
    }
    expect(await exists(o.orderId)).toBe(false);
    expect(got).toEqual([{ type: 'order', orderId: o.orderId, status: 'pending_payment', change: 'status' }]);
    expect((await call('GET', `/api/orders/${o.orderId}`, undefined, o.cookie)).status).toBe(404);

    const gone = await withOrder();
    expect((await call('DELETE', '/api/me', undefined, gone.cookie)).status).toBe(204);
    const none: LiveEvent[] = [];
    const off2 = subscribe({ userId: gone.userId, sessionHash: `h-${gone.userId}`, isAdmin: false }, (e) => none.push(e));
    try {
      await runOrderTimer(env, { action: 'remove-unpaid', orderId: gone.orderId });
    } finally {
      off2();
    }
    expect(await exists(gone.orderId)).toBe(false);
    expect(none).toEqual([]);
  });

  it('an order whose checkout session expired is removed; a paid one is untouched', async () => {
    const expired = await withOrder();
    const sid = await startCheckout(expired.cookie, expired.orderId);
    stripe.expire(sid);
    await runOrderTimer(env, { action: 'remove-unpaid', orderId: expired.orderId });
    expect(await exists(expired.orderId)).toBe(false);

    const paid = await requested();
    await runOrderTimer(env, { action: 'remove-unpaid', orderId: paid.orderId });
    expect(await exists(paid.orderId)).toBe(true);
    expect((await one('select status from orders where id = ?', paid.orderId))!.status).toBe('data_requested');
  });

  it('an order with an open checkout session is untouched; the timer comes back once the session has expired', async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    const expiresAt = Number(stripe.sessions.get(sid).expires_at) * 1000;
    await runOrderTimer(env, { action: 'remove-unpaid', orderId: o.orderId });
    expect(await exists(o.orderId)).toBe(true);
    const again = await one("select payload, run_at, status, dedupe_key from jobs where kind = 'order-timer' and dedupe_key like ? and dedupe_key <> ?", `unpaid:${o.orderId}:%`, `unpaid:${o.orderId}`);
    expect(again).toMatchObject({ payload: { action: 'remove-unpaid', orderId: o.orderId }, status: 'queued' });
    expect(Number(again!.run_at)).toBeGreaterThan(expiresAt);
    // Paying ends it, as it ends the first one.
    stripe.pay(sid);
    expect(await markPaid(env, { orderId: o.orderId, sessionId: sid, paymentIntent: null, via: 'return' })).toBe('paid');
    expect(await one('select status from jobs where dedupe_key = ?', again!.dedupe_key)).toEqual({ status: 'cancelled' });
  });

  it('QA38: a completed session on a still-unpaid order: left in place, the admin is emailed once (payment taken, not recorded)', async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    stripe.pay(sid);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await runOrderTimer(env, { action: 'remove-unpaid', orderId: o.orderId });
    await runOrderTimer(env, { action: 'remove-unpaid', orderId: o.orderId });
    quiet.mockRestore();
    expect(await exists(o.orderId)).toBe(true);
    await runDueJobs(env);
    const n = await numberOf(o.orderId);
    const mails = testMailer.sent.filter((m) => m.to === 'hello@datonum.com' && m.subject === `Payment taken but not recorded: order #${n}`);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.text).toContain(`Session: ${sid}`);
    expect(testMailer.sent.filter((m) => m.to === o.email)).toHaveLength(0);
  });

  it('QA38: a quote accepted into the removed order goes with it once its account is gone; with an account it is unlinked and can be accepted again', async () => {
    const q = (id: string, userId: string | null, orderId: string) =>
      env.DB.prepare("insert into quotes (id, user_id, title, amount_minor, currency, valid_until, created_at, accepted_order_id) values (?, ?, 'Custom', 1000, 'USD', '2027-01-15', ?, ?)")
        .bind(id, userId, Date.now(), orderId).run();
    const kept = await withOrder();
    await q(`qk-${kept.orderId}`, kept.userId, kept.orderId);
    await runOrderTimer(env, { action: 'remove-unpaid', orderId: kept.orderId });
    expect(await exists(kept.orderId)).toBe(false);
    expect(await one('select user_id, accepted_order_id from quotes where id = ?', `qk-${kept.orderId}`)).toEqual({ user_id: kept.userId, accepted_order_id: null });

    const orphan = await withOrder();
    await q(`qo-${orphan.orderId}`, null, orphan.orderId);
    await runOrderTimer(env, { action: 'remove-unpaid', orderId: orphan.orderId });
    expect(await exists(orphan.orderId)).toBe(false);
    expect(await one('select count(*) as n from quotes where id = ?', `qo-${orphan.orderId}`)).toEqual({ n: 0 });
  });

  it('never removes an order that has a refund or a claim on record', async () => {
    const o = await withOrder();
    await env.DB.prepare("insert into refunds (id, order_id, amount_minor, reason, created_at) values (?, ?, 1, 'other', ?)").bind(`r-${o.orderId}`, o.orderId, Date.now()).run();
    await runOrderTimer(env, { action: 'remove-unpaid', orderId: o.orderId });
    expect(await exists(o.orderId)).toBe(true);
    expect(await one('select count(*) as n from refunds where order_id = ?', o.orderId)).toEqual({ n: 1 });

    const c = await withOrder();
    await env.DB.prepare("insert into claims (id, order_id, at, status) values (?, ?, ?, 'rejected')").bind(`c-${c.orderId}`, c.orderId, Date.now()).run();
    await runOrderTimer(env, { action: 'remove-unpaid', orderId: c.orderId });
    expect(await exists(c.orderId)).toBe(true);
  });
});

/* ---------- n8n key and unknown actions ---------- */

describe('n8n-key-cleanup and unknown actions', () => {
  async function connection(userId: string, requested: boolean) {
    await env.DB.prepare('insert into n8n_connections (user_id, base_url, key_sealed, connected_at, disconnect_requested_at) values (?, ?, ?, ?, ?)')
      .bind(userId, 'https://n8n.acme.example', 'sealed', Date.now(), requested ? Date.now() : null).run();
  }
  const conn = (userId: string) => one('select count(*) as n from n8n_connections where user_id = ?', userId);

  it('deletes the key once a disconnect was asked for and no active order uses n8n; keeps it otherwise', async () => {
    const free = await requested();
    await move(free.orderId, 'cancelled', Date.now());
    await connection(free.userId, true);
    await runOrderTimer(env, { action: 'n8n-key-cleanup', userId: free.userId });
    expect(await conn(free.userId)).toEqual({ n: 0 });

    const busy = await requested();
    await env.DB.prepare('update orders set uses_n8n = true where id = ?').bind(busy.orderId).run();
    await connection(busy.userId, true);
    await runOrderTimer(env, { action: 'n8n-key-cleanup', userId: busy.userId });
    expect(await conn(busy.userId)).toEqual({ n: 1 });

    const kept = await requested();
    await move(kept.orderId, 'cancelled', Date.now());
    await connection(kept.userId, false);
    await runOrderTimer(env, { action: 'n8n-key-cleanup', userId: kept.userId });
    expect(await conn(kept.userId)).toEqual({ n: 1 });
  });

  it('an unknown action fails the job (retried, then the admin notice) instead of passing silently', async () => {
    quiet();
    await expect(runOrderTimer(env, { action: 'nope', orderId: 'x' })).rejects.toThrow();
    const { enqueue } = await import('../../worker/lib/jobs');
    await env.DB.tx((db) => enqueue(db, 'order-timer', { action: 'nope' }, { dedupeKey: 'test:unknown-action' }));
    await runDueJobs(env);
    expect(await one('select status, last_error from jobs where dedupe_key = ?', 'test:unknown-action')).toEqual({ status: 'queued', last_error: 'UnknownTimerError' });
  });
});

/* ---------- the admin's route still sends email 4 by hand ---------- */

describe('manual reminder', () => {
  it('the admin\'s "send again" and the timer each send once (separate dedupe keys)', async () => {
    const o = await requested();
    await runDueJobs(env);
    testMailer.reset();
    const a = await admin();
    expect((await call('POST', `/api/admin/orders/${o.orderId}/reminder`, {}, a.cookie)).status).toBe(200);
    await runOrderTimer(env, { action: 'inputs-reminder', orderId: o.orderId });
    await runDueJobs(env);
    expect(reminders(o.email)).toHaveLength(2);
    expect(await sql("select dedupe_key from jobs where kind = 'email' and payload->>'template' = 'inputs-reminder' and payload->>'orderId' = ? order by dedupe_key", o.orderId))
      .toEqual([{ dedupe_key: `email:inputs-reminder:${o.orderId}` }, { dedupe_key: `email:inputs-reminder:${o.orderId}:manual` }]);
  });
});
