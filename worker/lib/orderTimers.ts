// Timed order actions (plan 3, Task 12): the `order-timer` job, one handler per `payload.action`. The timers are enqueued in
// onTransition (worker/lib/orders.ts, P22) and, for `remove-unpaid`, at order creation; the runner wakes for each at its due
// time (one-shot timers, no sweep). Delivery is at least once, so every handler re-checks its condition when it runs and does
// nothing once it no longer holds. A file that is already gone is not an error (P34); a removed file's row keeps its place
// with `deleted_at` set.
//   inputs-reminder     paid_at + 3 days: email 4 if the order still waits for inputs (sent once per order)
//   inputs-60-day       paid_at + 60 days: one admin email (terms §7: close and refund in full) and an `inputs_60_day`
//                       admin event; nothing is refunded here
//   delete-inputs       done / refunded / cancelled + 30 days: the order's input files
//   delete-spend-proof  basis `live` (live_at + guarantee days + 60: 150 for 90), `delivered` (delivered_at + 44 days, skipped when the order went
//                       live within 14 days of delivery), `ended` (refunded / cancelled + 30 days): the spend-proof files;
//                       while a claim on the order is open, the timer comes back in 30 days instead (QA37)
//   n8n-key-cleanup     { userId }: the n8n connection, once a disconnect was asked for and no active order uses n8n
//   remove-unpaid       created_at + 30 days: the order, if still pending_payment and its Checkout Session is not open (P4);
//                       a completed session leaves it in place and emails the admin once (payment taken, not recorded)
//   withdrawal-refund-due  withdrawn_at + 10 days, queued by a private person's withdrawal after inputs (plan 3b, Task 6,
//                       worker/lib/withdrawal.ts): one admin email unless a `withdrawal` refund (not failed) is recorded
//   go-live-reminder    delivered_at + 11 days (plan 3b, Task 8): the client's reminder to click "It’s live", once, if the
//                       order is still delivered and not live
//   never-live-close    just after the end of the Madrid day 14 days after delivery (goLiveDeadline; plan 3b, Task 8): the order closed as `system` (closeNeverLive,
//                       worker/lib/neverLive.ts) if it is still delivered and not live, under the order lock
import type { Env } from '../env';
import { publish, publishAdmin } from './bus';
import { adminAddresses, registerEmailTemplate } from './emailJob';
import { inputs60DayEmail, paymentNotRecordedEmail, withdrawalRefundDueEmail } from './emails';
import { enqueue, registerJob } from './jobs';
import type { MailMessage } from './mailer';
import { ACTIVE_STATUSES, type OrderStatus } from './orderStatus';
import { AUTO_CLOSE_NOTE, closeNeverLive } from './neverLive';
import { goLiveDeadline } from '../../src/lib/orderView';
import { AFTER_END_MS, ORDER_COLUMNS, SPEND_PROOF_UNLIVE_MS, spendProofKeepMs, type Order } from './orders';
import { retrieveSession } from './stripe';
import { withdrawalRefundRecorded, withdrawalTimeText } from './withdrawal';

const DAY = 86_400_000;
/** A spend proof kept for an open claim is looked at again this long later (QA37). */
export const CLAIM_RECHECK_MS = 30 * DAY;
/** An open Checkout Session is looked at again this long after Stripe says it expires. */
const AFTER_EXPIRY_MS = 60_000;

const ENDED: readonly OrderStatus[] = ['done', 'refunded', 'cancelled'];
const ACTIVE_SQL = ACTIVE_STATUSES.map((s) => `'${s}'`).join(', ');

export class UnknownTimerError extends Error {
  override name = 'UnknownTimerError';
}

type Row = {
  status: OrderStatus; userId: string | null; number: number; deliveredAt: number | null; liveAt: number | null;
  inputsReceivedAt: number | null; stripeSessionId: string | null; refundedAt: number | null; cancelledAt: number | null; guaranteeDays: number;
};

const loadRow = (env: Env, orderId: string) =>
  env.DB.prepare(
    `select status, user_id as "userId", number, delivered_at as "deliveredAt", live_at as "liveAt", inputs_received_at as "inputsReceivedAt",
       stripe_session_id as "stripeSessionId", refunded_at as "refundedAt", cancelled_at as "cancelledAt", guarantee_days as "guaranteeDays"
     from orders where id = ?`,
  ).bind(orderId).first<Row>();

/** Still waiting for inputs: `data_requested`, none received and no live input file. */
async function waitingForInputs(env: Env, orderId: string, o: Row | null): Promise<boolean> {
  if (!o || o.status !== 'data_requested' || o.inputsReceivedAt !== null) return false;
  const f = await env.DB.prepare("select 1 as x from order_files where order_id = ? and kind = 'input' and deleted_at is null limit 1").bind(orderId).first();
  return !f;
}

/**
 * Queues one email with `dedupeKey` unless a job with that key exists in any status (queued, sent, failed): a timer that runs
 * again never sends the email twice. Returns whether it queued one.
 */
function queueOnce(env: Env, payload: Record<string, unknown>, dedupeKey: string): Promise<boolean> {
  return env.DB.tx(async (db) => {
    if (await db.prepare('select 1 as x from jobs where dedupe_key = ? limit 1').bind(dedupeKey).first()) return false;
    return (await enqueue(db, 'email', payload, { dedupeKey })) !== null;
  });
}

/** Removes the order's live files of `kind` from the volume, then marks their rows (P34). */
async function removeFiles(env: Env, orderId: string, kind: 'input' | 'spend_proof', o: Row): Promise<void> {
  const rows = (await env.DB.prepare('select id, file_key as "fileKey" from order_files where order_id = ? and kind = ? and deleted_at is null')
    .bind(orderId, kind).all<{ id: string; fileKey: string }>()).results;
  if (!rows.length) return;
  // Files first: if the volume fails, the rows still list them and the retry removes them; a missing file is no error.
  await env.FILES.delete(rows.map((r) => r.fileKey));
  const marks = rows.map(() => '?').join(', ');
  await env.DB.prepare(`update order_files set deleted_at = ? where id in (${marks}) and deleted_at is null`).bind(Date.now(), ...rows.map((r) => r.id)).run();
  if (o.userId) publish(o.userId, { type: 'order', orderId, status: o.status, change: 'files' });
}

async function inputsReminder(env: Env, orderId: string): Promise<void> {
  const o = await loadRow(env, orderId);
  if (!o?.userId || !(await waitingForInputs(env, orderId, o))) return;
  await queueOnce(env, { template: 'inputs-reminder', orderId }, `email:inputs-reminder:${orderId}`);
}

async function inputs60Day(env: Env, orderId: string): Promise<void> {
  const o = await loadRow(env, orderId);
  if (!(await waitingForInputs(env, orderId, o))) return;
  if (await queueOnce(env, { template: 'inputs-60-day', orderId }, `email:inputs-60-day:${orderId}`)) {
    publishAdmin({ type: 'admin', change: 'inputs_60_day', orderId });
  }
}

async function deleteInputs(env: Env, orderId: string): Promise<void> {
  const o = await loadRow(env, orderId);
  if (!o || !ENDED.includes(o.status)) return;
  await removeFiles(env, orderId, 'input', o);
}

/** When the first timer of `basis` was due: the time a claim re-check counts on from when the payload carries none. */
function proofDue(o: Row, basis: string): number {
  if (basis === 'live') return o.liveAt! + spendProofKeepMs(o);
  if (basis === 'delivered') return o.deliveredAt! + SPEND_PROOF_UNLIVE_MS;
  return (o.status === 'refunded' ? o.refundedAt : o.cancelledAt)! + AFTER_END_MS;
}

async function deleteSpendProof(env: Env, orderId: string, basis: string, at: number | null): Promise<void> {
  const o = await loadRow(env, orderId);
  if (!o) return;
  if (basis === 'live') {
    if (o.liveAt === null) return;
  } else if (basis === 'delivered') {
    if (o.deliveredAt === null) return;
    // Live in time: the live timer (live_at + the guarantee days + 60) covers it.
    if (o.liveAt !== null && o.liveAt <= goLiveDeadline(o.deliveredAt)) return;
  } else if (basis === 'ended') {
    if (o.status !== 'refunded' && o.status !== 'cancelled') return;
  } else {
    throw new UnknownTimerError(`delete-spend-proof basis ${basis.slice(0, 20)}`);
  }
  // QA37: an open guarantee claim still needs the proof. Look again 30 days after this timer's own due time (`at` in a
  // re-check's payload, else the first timer's due time), so a timer that runs twice queues the same next look (QA38);
  // once no claim is open, the proof goes as usual.
  if (await env.DB.prepare("select 1 as x from claims where order_id = ? and status = 'open' limit 1").bind(orderId).first()) {
    const runAt = (at ?? proofDue(o, basis)) + CLAIM_RECHECK_MS;
    await env.DB.tx((db) => enqueue(db, 'order-timer', { action: 'delete-spend-proof', orderId, basis, at: runAt }, { runAt, dedupeKey: `proof:${orderId}:${basis}:claim:${runAt}` }));
    return;
  }
  await removeFiles(env, orderId, 'spend_proof', o);
}

async function n8nKeyCleanup(env: Env, userId: string): Promise<void> {
  await env.DB.prepare(
    `delete from n8n_connections c where c.user_id = ? and c.disconnect_requested_at is not null
       and not exists (select 1 from orders o where o.user_id = c.user_id and o.uses_n8n and o.status in (${ACTIVE_SQL}))`,
  ).bind(userId).run();
}

/**
 * P4: an unpaid order goes at day 30 unless Stripe still has its session open (then the timer comes back just after the
 * session expires) or completed (the payment is the webhook's to record; logged by id). It never goes while a refund or a
 * claim is on record. The order's rows go with it (lines, events, files by cascade; F rows to null by FK); after commit the
 * owner's streams hear of it (an `order` event; the page's refetch answers 404 and drops it), then its files go.
 */
async function removeUnpaid(env: Env, orderId: string): Promise<void> {
  const o = await loadRow(env, orderId);
  if (!o || o.status !== 'pending_payment') return;
  if (o.stripeSessionId) {
    const s = await retrieveSession(env, o.stripeSessionId);
    if (s?.status === 'open') {
      const runAt = Math.max(s.expires_at * 1000, Date.now()) + AFTER_EXPIRY_MS;
      // The key starts with `unpaid:{id}`, so payment (onTransition) cancels this one too.
      await env.DB.tx((db) => enqueue(db, 'order-timer', { action: 'remove-unpaid', orderId }, { runAt, dedupeKey: `unpaid:${orderId}:at:${runAt}` }));
      return;
    }
    if (s?.status === 'complete') {
      // The payment was taken but never recorded (a webhook that kept failing): a person looks (QA38), once per order.
      console.error(`remove-unpaid: order ${orderId} has a completed checkout session and is still unpaid; left in place`);
      await queueOnce(env, { template: 'payment-not-recorded', orderId }, `email:payment-not-recorded:${orderId}`);
      return;
    }
  }
  const keys = await env.DB.tx(async (db) => {
    const cur = await db.prepare('select status, stripe_session_id as "sid" from orders where id = ? for update').bind(orderId).first<{ status: OrderStatus; sid: string | null }>();
    // A payment or a new checkout in the meantime: leave it (a new session has its own expiry; payment cancels the timer).
    if (!cur || cur.status !== 'pending_payment' || cur.sid !== o.stripeSessionId) return null;
    const records = await db.prepare('select (select count(*) from refunds where order_id = ?) + (select count(*) from claims where order_id = ?) as n').bind(orderId, orderId).first<{ n: number }>();
    if (Number(records?.n ?? 0) > 0) return null;
    const files = (await db.prepare('select file_key as "fileKey" from order_files where order_id = ?').bind(orderId).all<{ fileKey: string }>()).results.map((f) => f.fileKey);
    // A quote whose account is gone goes with the order it became (QA38); one whose account remains can be accepted again.
    await db.prepare('delete from quotes where accepted_order_id = ? and user_id is null').bind(orderId).run();
    await db.prepare('update quotes set accepted_order_id = null where accepted_order_id = ?').bind(orderId).run();
    await db.prepare("delete from orders where id = ? and status = 'pending_payment'").bind(orderId).run();
    return files;
  });
  if (!keys) return;
  // After commit, the owner's open orders page drops it (its refetch is a 404), if the account still exists (QA37).
  if (o.userId && (await env.DB.prepare('select 1 as x from users where id = ?').bind(o.userId).first())) {
    publish(o.userId, { type: 'order', orderId, status: 'pending_payment', change: 'status' });
  }
  // A file left behind by a failure here is removed by the daily sweep (sweepOrderFiles).
  if (keys.length) await env.FILES.delete(keys);
}

/** Ten days after a withdrawal after inputs: the admin is reminded once, unless a withdrawal refund is under way or made. */
async function withdrawalRefundDue(env: Env, orderId: string): Promise<void> {
  const o = await env.DB.prepare('select withdrawn_at as "withdrawnAt" from orders where id = ?').bind(orderId).first<{ withdrawnAt: number | null }>();
  if (!o || o.withdrawnAt === null || (await withdrawalRefundRecorded(env.DB, orderId))) return;
  await queueOnce(env, { template: 'withdrawal-refund-due', orderId }, `email:withdrawal-refund-due:${orderId}`);
}

/** Three days before the never-live close: the client is reminded once, if the order is still delivered and not live. */
async function goLiveReminder(env: Env, orderId: string): Promise<void> {
  const o = await loadRow(env, orderId);
  if (!o?.userId || o.status !== 'delivered' || o.liveAt !== null) return;
  await queueOnce(env, { template: 'go-live-reminder', orderId }, `email:go-live-reminder:${orderId}`);
}

/**
 * Just after goLiveDeadline(delivered_at) (the end of the Madrid day 14 days after delivery, QB8): an order still delivered and not live is closed (closeNeverLive) in one transaction under
 * the order lock, so "It’s live" at the same moment either wins (the order is measuring here and nothing happens) or waits and
 * finds it done (409). An order early (a moved delivered_at), live, or in any other status is left alone. After commit: the
 * owner's `order` event and the admin's `order` change.
 */
async function neverLiveClose(env: Env, orderId: string): Promise<void> {
  const r = await env.DB.tx(async (db) => {
    const o = await db.prepare(`select ${ORDER_COLUMNS} from orders where id = ? for update`).bind(orderId).first<Order>();
    if (!o || o.status !== 'delivered' || o.liveAt !== null || o.deliveredAt === null) return null;
    if (Date.now() <= goLiveDeadline(o.deliveredAt)) return null;
    return closeNeverLive(env, db, orderId, 'system', AUTO_CLOSE_NOTE);
  });
  if (!r) return;
  if (r.userId) publish(r.userId, { type: 'order', orderId, status: 'done', change: 'status' });
  publishAdmin({ type: 'admin', change: 'order', orderId });
}

/** The `order-timer` job. */
export async function runOrderTimer(env: Env, payload: Record<string, unknown>): Promise<void> {
  const orderId = String(payload.orderId ?? '');
  switch (payload.action) {
    case 'inputs-reminder':
      return inputsReminder(env, orderId);
    case 'inputs-60-day':
      return inputs60Day(env, orderId);
    case 'delete-inputs':
      return deleteInputs(env, orderId);
    case 'delete-spend-proof':
      return deleteSpendProof(env, orderId, typeof payload.basis === 'string' ? payload.basis : 'live', typeof payload.at === 'number' ? payload.at : null);
    case 'n8n-key-cleanup':
      return n8nKeyCleanup(env, String(payload.userId ?? ''));
    case 'remove-unpaid':
      return removeUnpaid(env, orderId);
    case 'withdrawal-refund-due':
      return withdrawalRefundDue(env, orderId);
    case 'go-live-reminder':
      return goLiveReminder(env, orderId);
    case 'never-live-close':
      return neverLiveClose(env, orderId);
    default:
      throw new UnknownTimerError(String(payload.action).slice(0, 40));
  }
}

registerJob('order-timer', runOrderTimer);

// To the admins: an order still has no inputs 60 days after payment (terms §7). Nothing once the inputs are in or the
// order moved on.
registerEmailTemplate('inputs-60-day', async (env, p): Promise<MailMessage[]> => {
  const orderId = String(p.orderId ?? '');
  const o = await loadRow(env, orderId);
  if (!(await waitingForInputs(env, orderId, o))) return [];
  const mail = inputs60DayEmail({ orderId, number: o!.number });
  return adminAddresses(env).map((to) => ({ to, subject: mail.subject, html: mail.html, text: mail.text, tags: ['admin', 'inputs-60-day'] }));
});

// To the admins (QA38): Stripe has a completed Checkout Session for an order that is still unpaid at day 30.
registerEmailTemplate('payment-not-recorded', async (env, p): Promise<MailMessage[]> => {
  const orderId = String(p.orderId ?? '');
  const o = await loadRow(env, orderId);
  if (!o || o.status !== 'pending_payment') return [];
  const mail = paymentNotRecordedEmail({ orderId, number: Number(o.number), sessionId: o.stripeSessionId ?? '' });
  return adminAddresses(env).map((to) => ({ to, subject: mail.subject, html: mail.html, text: mail.text, tags: ['admin', 'payment-not-recorded'] }));
});

// To the admins (plan 3b, Task 6): 10 days after a withdrawal after inputs, no withdrawal refund is recorded. Nothing once one is.
registerEmailTemplate('withdrawal-refund-due', async (env, p): Promise<MailMessage[]> => {
  const orderId = String(p.orderId ?? '');
  const o = await env.DB.prepare('select number, withdrawn_at as "withdrawnAt" from orders where id = ?').bind(orderId).first<{ number: number; withdrawnAt: number | null }>();
  if (!o || o.withdrawnAt === null || (await withdrawalRefundRecorded(env.DB, orderId))) return [];
  const mail = withdrawalRefundDueEmail({ orderId, number: Number(o.number), at: withdrawalTimeText(Number(o.withdrawnAt)) });
  return adminAddresses(env).map((to) => ({ to, subject: mail.subject, html: mail.html, text: mail.text, tags: ['admin', 'withdrawal-refund-due'] }));
});
