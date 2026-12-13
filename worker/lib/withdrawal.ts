// Withdrawal by a private person (plan 3b, Task 6): "Withdraw from contract" on the order card (art. 11a CRD: a labelled
// function for the whole period, a confirmation step, an acknowledgement on a durable medium). The right runs WITHDRAWAL_DAYS
// from the day after payment (art. 9), to the end of the Madrid day withdrawUntil() gives (the date email 3 names), and ends at
// delivery (statuses WITHDRAW_STATUSES). Withdrawing cancels the order:
//   - no input yet: the rest of the total is refunded at once (refundRest, reason `withdrawal`; a failed refund holding a
//     credit note is refunded again with it, QB15);
//   - inputs sent: nothing is refunded here. Ros decides the share for the work not done (TRLGDCU art. 108.3, art. 14(3) CRD)
//     and refunds it with reason `withdrawal` within 14 days (art. 107); the admin is told now (`withdrawal-admin`) and reminded
//     at +10 days by the `withdrawal-refund-due` order timer (worker/lib/orderTimers.ts) unless such a refund is under way.
// The client's acknowledgement (`withdrawal-ack`) goes in every case. Everything is queued in the withdrawal's transaction;
// the stream events (ids only) go after commit.
import type { Db, Env } from '../env';
import { publish, publishAdmin } from './bus';
import { adminAddresses, registerEmailTemplate } from './emailJob';
import { withdrawalAckEmail, withdrawalAdminEmail, type WithdrawalAckRefund } from './emails';
import { HttpError } from './http';
import { enqueue } from './jobs';
import type { MailMessage } from './mailer';
import { ORDER_COLUMNS, transition, type Order } from './orders';
import { refundRest } from './refund';
import { madridDate } from './workdays';
import { buyerName, dayText, withdrawUntil } from '../../src/lib/orderView';

const DAY_MS = 86_400_000;
/** The admin is reminded this long after a withdrawal after inputs, when no withdrawal refund is recorded (14 days to refund). */
export const WITHDRAWAL_REMINDER_MS = 10 * DAY_MS;

/** The note on the order_events row of a withdrawal. */
export const WITHDRAWAL_NOTE = 'Withdrawal by a private person';

/** "17 Dec 2026, 14:05 (Madrid time)": the withdrawal time as the acknowledgement and the admin notices give it. */
export function withdrawalTimeText(ms: number): string {
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
  return `${dayText(madridDate(ms), true)}, ${time} (Madrid time)`;
}

/** The order's buyer kind as the order views read it: a snapshot without `kind` is a business. */
const buyerKindOf = (o: Order) => (o.billingSnapshot.kind === 'private' ? 'private' as const : 'business' as const);

/** A withdrawal refund (reason `withdrawal`, not failed) is recorded on the order. */
export async function withdrawalRefundRecorded(db: Db, orderId: string): Promise<boolean> {
  return !!(await db.prepare("select 1 as x from refunds where order_id = ? and reason = 'withdrawal' and steps->'failed' is null limit 1").bind(orderId).first());
}

/** Who withdraws and when the withdrawal reached us: the client at the click (now), or the admin for an email, at its time. */
export type WithdrawBy = { actor: 'client' | 'admin'; at?: number };

/**
 * One transaction with the order locked (`for update`), so a second call, a cancel or an input upload in between wins or loses
 * cleanly. `userId` is the caller's account for the client route (not their order → 404 `not_found`), null for the admin's. Not
 * withdrawable at `by.at` (a business's order, not in WITHDRAW_STATUSES, withdrawn already, or past withdrawUntil at that time;
 * the client's `at` is now) → 409 `not_withdrawable`; an admin `at` before payment → 400 `bad_request`. Then `withdrawn_at`
 * (= `at`), the move to `cancelled` (order_events note WITHDRAWAL_NOTE; onTransition stops the inputs timers and starts the
 * deletions) and the refund or the admin's notice and reminder (`at` + 10 days), and the acknowledgement. After commit: the
 * owner's `order` event and the admin's.
 */
async function withdraw(env: Env, userId: string | null, orderId: string, by: WithdrawBy): Promise<{ status: 'cancelled'; refundId: string | null }> {
  const r = await env.DB.tx(async (db) => {
    const o = userId === null
      ? await db.prepare(`select ${ORDER_COLUMNS} from orders where id = ? for update`).bind(orderId).first<Order>()
      : await db.prepare(`select ${ORDER_COLUMNS} from orders where id = ? and user_id = ? for update`).bind(orderId, userId).first<Order>();
    if (!o) throw new HttpError(404, 'not_found');
    const until = withdrawUntil({ buyerKind: buyerKindOf(o), status: o.status, paidAt: o.paidAt, withdrawnAt: o.withdrawnAt });
    const received = by.at ?? Date.now();
    if (until === null) throw new HttpError(409, 'not_withdrawable');
    if (o.paidAt !== null && received < o.paidAt) throw new HttpError(400, 'bad_request');
    if (received > until) throw new HttpError(409, 'not_withdrawable');
    const note = by.actor === 'admin' ? `${WITHDRAWAL_NOTE}, received by email` : WITHDRAWAL_NOTE;
    const after = await transition(db, orderId, 'cancelled', by.actor, note);
    const at = by.at ?? after.cancelledAt ?? Date.now();
    await db.prepare('update orders set withdrawn_at = ? where id = ?').bind(at, orderId).run();
    // The same test as the cancel route: an input file (any, removed or not) or inputs_received_at means work may have started.
    const input = await db.prepare("select 1 as x from order_files where order_id = ? and kind = 'input' limit 1").bind(orderId).first();
    const full = o.inputsReceivedAt === null && !input;
    let refundId: string | null = null;
    // The acknowledgement's refund sentence: the whole total, the rest after an earlier refund, nothing left, or the share.
    let ack: WithdrawalAckRefund = 'share';
    if (full) {
      // QB15: a failed refund holding a credit note is refunded again with that credit note; the rest gets its own.
      const rest = await refundRest(db, o, 'withdrawal');
      refundId = rest.refundId;
      ack = rest.leftMinor <= 0 ? 'none' : rest.earlierMinor > 0 ? 'rest' : 'full';
    } else {
      await enqueue(db, 'email', { template: 'withdrawal-admin', orderId }, { dedupeKey: `email:withdrawal-admin:${orderId}` });
      await enqueue(db, 'order-timer', { action: 'withdrawal-refund-due', orderId }, { runAt: at + WITHDRAWAL_REMINDER_MS, dedupeKey: `withdrawal:${orderId}:due` });
    }
    await enqueue(db, 'email', { template: 'withdrawal-ack', orderId, refund: ack }, { dedupeKey: `email:withdrawal-ack:${orderId}` });
    return { refundId, owner: o.userId };
  });
  if (r.owner) publish(r.owner, { type: 'order', orderId, status: 'cancelled', change: 'status' });
  publishAdmin({ type: 'admin', change: 'order', orderId });
  return { status: 'cancelled', refundId: r.refundId };
}

/** POST /api/orders/:id/withdraw: the client's own click, effective now. */
export const withdrawOrder = (env: Env, userId: string, orderId: string) => withdraw(env, userId, orderId, { actor: 'client' });

/**
 * POST /api/admin/orders/:id/withdraw { receivedAt }: a withdrawal the client sent by email (terms §15). Same rules as the click,
 * with the window checked at `receivedAt` (the caller has checked it is not in the future) and the order's owner told as usual.
 */
export const withdrawOrderByEmail = (env: Env, orderId: string, receivedAt: number) => withdraw(env, null, orderId, { actor: 'admin', at: receivedAt });

const loadOrder = (env: Env, id: string) => env.DB.prepare(`select ${ORDER_COLUMNS} from orders where id = ?`).bind(id).first<Order>();

// The acknowledgement (art. 11a CRD), to the account email with the billing email copied when it differs (as email 3). A removed
// order or account sends nothing.
registerEmailTemplate('withdrawal-ack', async (env, p): Promise<MailMessage[]> => {
  const o = await loadOrder(env, String(p.orderId ?? ''));
  if (!o?.userId || o.withdrawnAt === null) return [];
  const user = await env.DB.prepare('select email from users where id = ?').bind(o.userId).first<{ email: string }>();
  if (!user) return [];
  const refund: WithdrawalAckRefund = p.refund === 'full' || p.refund === 'rest' || p.refund === 'none' ? p.refund : 'share';
  const mail = withdrawalAckEmail({ number: o.number, at: withdrawalTimeText(o.withdrawnAt), name: buyerName(o.billingSnapshot), refund });
  const billing = o.billingSnapshot.billingEmail?.trim();
  const cc = billing && billing.toLowerCase() !== user.email.toLowerCase() ? [billing] : undefined;
  return [{ to: user.email, ...(cc ? { cc } : {}), subject: mail.subject, html: mail.html, text: mail.text, tags: ['withdrawal-ack'] }];
});

// To the admins: a withdrawal after inputs, the share to refund is theirs to decide.
registerEmailTemplate('withdrawal-admin', async (env, p): Promise<MailMessage[]> => {
  const o = await loadOrder(env, String(p.orderId ?? ''));
  if (!o || o.withdrawnAt === null) return [];
  const mail = withdrawalAdminEmail({ orderId: o.id, number: o.number, at: withdrawalTimeText(o.withdrawnAt) });
  return adminAddresses(env).map((to) => ({ to, subject: mail.subject, html: mail.html, text: mail.text, tags: ['admin', 'withdrawal-admin'] }));
});
