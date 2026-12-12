import type { Db, Env } from '../env';
import type { Stmt } from '../platform/pg';
import { CLAIM_CLOSES_DAYS } from '../../src/lib/orderView';
import { endSessions } from './bus';
import { HttpError } from './http';
import { ACTIVE_STATUSES } from './orderStatus';

/** The order statuses that block account deletion (R17), as an SQL list. */
export const ACTIVE_SQL = ACTIVE_STATUSES.map((s) => `'${s}'`).join(', ');
/** The payback guarantee can be claimed up to this long after the order went live (terms §9). */
export const CLAIM_WINDOW_MS = CLAIM_CLOSES_DAYS * 86_400_000;

/** R17: the account has an active order (paid and not yet done, refunded or cancelled). */
export async function hasOpenOrder(env: Pick<Env, 'DB'>, userId: string): Promise<boolean> {
  return !!(await env.DB.prepare(`select 1 as x from orders where user_id = ? and status in (${ACTIVE_SQL}) limit 1`).bind(userId).first());
}

/** R17: a `done` or `measuring` order of the account went live within the claim window (120 days) before `now`. */
export async function claimWindowOpen(env: Pick<Env, 'DB'>, userId: string, now: number): Promise<boolean> {
  return !!(await env.DB.prepare("select 1 as x from orders where user_id = ? and status in ('done', 'measuring') and live_at >= ? limit 1")
    .bind(userId, now - CLAIM_WINDOW_MS).first());
}

/** Deletes every stored file under a prefix, one listing page at a time. */
async function deletePrefix(env: Env, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix, cursor });
    if (page.objects.length) await env.FILES.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  // Then the directory itself: a temp file left by a crashed save (`.tmp-*`, not listed) goes too.
  await env.FILES.removePrefix(prefix);
}

/** R17: the account cannot be deleted now: 409 `active_order` or `claim_window_open`. */
export class AccountBlockedError extends HttpError {
  override name = 'AccountBlockedError';
  constructor(code: 'active_order' | 'claim_window_open') {
    super(409, code);
  }
}

/** Throws AccountBlockedError when R17 refuses the deletion: an active order, or an open claim window without `forfeitClaim`. */
async function checkDeletable(db: Db, userId: string, forfeitClaim: boolean): Promise<void> {
  if (await hasOpenOrder({ DB: db }, userId)) throw new AccountBlockedError('active_order');
  if (!forfeitClaim && (await claimWindowOpen({ DB: db }, userId, Date.now()))) throw new AccountBlockedError('claim_window_open');
}

/**
 * The statements that delete an account's rows, in this order (P2: every statement that finds the account's orders by user
 * runs before the orders lose user_id): the orders' section F rows unlinked (order_outcomes, fix_outcomes), their queued order
 * timers cancelled (except `remove-unpaid`: an unpaid order still goes at day 30), their file rows marked removed (P34), the
 * orders unlinked from the account (the order rows and their billing snapshot are tax records, kept 6 years, R17); then the
 * n8n connection, billing details, the quotes never accepted (an accepted quote stays with its order, unlinked, QA37), the
 * facts' and events' links to the person (set to null), the sessions, identities, workflows, pending provider links and unused
 * codes for its email, and the user row.
 */
export function accountDeletionStatements(db: Db, userId: string, email: string, now: number): Stmt[] {
  const mine = 'select id from orders where user_id = ?';
  return [
    // P2: these five first, while the orders still carry user_id.
    db.prepare(`update order_outcomes set order_id = null where order_id in (${mine})`).bind(userId),
    db.prepare(`update fix_outcomes set order_id = null where order_id in (${mine})`).bind(userId),
    db.prepare(
      `update jobs set status = 'cancelled' where status = 'queued' and kind = 'order-timer' and payload->>'orderId' in (${mine}) and payload->>'action' <> 'remove-unpaid'`,
    ).bind(userId),
    db.prepare(`update order_files set deleted_at = ? where order_id in (${mine}) and deleted_at is null`).bind(now, userId),
    db.prepare('update orders set user_id = null where user_id = ?').bind(userId),
    db.prepare('delete from n8n_connections where user_id = ?').bind(userId),
    db.prepare('delete from billing where user_id = ?').bind(userId),
    db.prepare('delete from quotes where user_id = ? and accepted_order_id is null').bind(userId),
    db.prepare('update quotes set user_id = null where user_id = ? and accepted_order_id is not null').bind(userId),
    // Class B goes (data catalogue): the facts and events stay as de-identified rows, without the person or the workflow.
    db.prepare('update scan_facts set user_id = null, workflow_id = null where user_id = ? or workflow_id in (select id from workflows where user_id = ?)').bind(userId, userId),
    db.prepare('update funnel_events set user_id = null, workflow_id = null, order_id = null where user_id = ? or workflow_id in (select id from workflows where user_id = ?)').bind(userId, userId),
    db.prepare('delete from sessions where user_id = ?').bind(userId),
    db.prepare('delete from identities where user_id = ?').bind(userId),
    db.prepare('delete from workflows where user_id = ?').bind(userId),
    db.prepare('delete from pending_identities where email = ?').bind(email),
    db.prepare('delete from email_codes where email = ?').bind(email),
    db.prepare('delete from users where id = ?').bind(userId),
  ];
}

/**
 * Removes an account and everything stored for it. Used by DELETE /api/me and by the dormant-account job.
 * 1. R17 checked first (AccountBlockedError, 409), so a refused request deletes nothing.
 * 2. The file prefix `u/{userId}/` (order files included). If the file store fails the error propagates and the database
 *    is left untouched, so the call can simply be repeated.
 * 3. One transaction: the account's orders locked (`for update`), R17 checked again under the lock, then
 *    accountDeletionStatements. A payment (markPaid locks the order row) either commits first, and the check refuses, or
 *    waits and then finds the order without a user (it is still marked paid, and the admin is told to refund it, QA37).
 * 4. The prefix swept once more, then any open live streams of the account end.
 * Hashed rate-limit events carry no personal data and expire on their own.
 */
export async function deleteAccount(env: Env, userId: string, o: { forfeitClaim?: boolean } = {}): Promise<boolean> {
  const user = await env.DB.prepare('select email from users where id = ?').bind(userId).first<{ email: string }>();
  if (!user) return false;
  const forfeitClaim = o.forfeitClaim === true;
  await checkDeletable(env.DB, userId, forfeitClaim);
  const prefix = `u/${userId}/`;
  await deletePrefix(env, prefix);
  await env.DB.tx(async (db) => {
    await db.prepare('select id from orders where user_id = ? order by id for update').bind(userId).all();
    await checkDeletable(db, userId, forfeitClaim);
    await db.batch(accountDeletionStatements(db, userId, user.email, Date.now()));
  });
  // A save that was running while we deleted may have written one more object: sweep once more.
  try {
    await deletePrefix(env, prefix);
  } finally {
    // Last, once the rows are gone, also if that sweep fails: the open streams get `signed_out` and close (the route and
    // the dormant job share this).
    endSessions(userId);
  }
  return true;
}
