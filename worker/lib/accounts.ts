import type { Env } from '../env';
import { CLAIM_CLOSES_DAYS } from '../../src/lib/orderView';
import { endSessions } from './bus';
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

/**
 * Removes an account and everything stored for it: the file prefix `u/{userId}/` (order files included), then in one
 * transaction, in this order (P2: every statement that finds the account's orders by user runs before the orders lose
 * user_id): the order's section F rows unlinked (order_outcomes, fix_outcomes), its queued order timers cancelled (except
 * `remove-unpaid`: an unpaid order still goes at day 30), its file rows marked removed (P34), the orders unlinked from the
 * account (the order rows and their billing snapshot are tax records, kept 6 years, R17); then the n8n connection, billing
 * details and quotes never accepted, the facts' and events' links to the person (set to null), the sessions, identities,
 * workflows, pending provider links and unused codes for its email, and the user row. Used by DELETE /api/me (which refuses
 * while an order is active, R17) and by the dormant-account job. If the file store fails the error propagates and the
 * database is left untouched, so the call can simply be repeated. Any open live streams of the account end last. Hashed
 * rate-limit events carry no personal data and expire on their own.
 */
export async function deleteAccount(env: Env, userId: string): Promise<boolean> {
  const user = await env.DB.prepare('select email from users where id = ?').bind(userId).first<{ email: string }>();
  if (!user) return false;
  const prefix = `u/${userId}/`;
  await deletePrefix(env, prefix);
  const mine = 'select id from orders where user_id = ?';
  await env.DB.batch([
    // P2: these five first, while the orders still carry user_id.
    env.DB.prepare(`update order_outcomes set order_id = null where order_id in (${mine})`).bind(userId),
    env.DB.prepare(`update fix_outcomes set order_id = null where order_id in (${mine})`).bind(userId),
    env.DB.prepare(
      `update jobs set status = 'cancelled' where status = 'queued' and kind = 'order-timer' and payload->>'orderId' in (${mine}) and payload->>'action' <> 'remove-unpaid'`,
    ).bind(userId),
    env.DB.prepare(`update order_files set deleted_at = ? where order_id in (${mine}) and deleted_at is null`).bind(Date.now(), userId),
    env.DB.prepare('update orders set user_id = null where user_id = ?').bind(userId),
    env.DB.prepare('delete from n8n_connections where user_id = ?').bind(userId),
    env.DB.prepare('delete from billing where user_id = ?').bind(userId),
    env.DB.prepare('delete from quotes where user_id = ? and accepted_order_id is null').bind(userId),
    // Class B goes (data catalogue): the facts and events stay as de-identified rows, without the person or the workflow.
    env.DB.prepare('update scan_facts set user_id = null, workflow_id = null where user_id = ? or workflow_id in (select id from workflows where user_id = ?)').bind(userId, userId),
    env.DB.prepare('update funnel_events set user_id = null, workflow_id = null, order_id = null where user_id = ? or workflow_id in (select id from workflows where user_id = ?)').bind(userId, userId),
    env.DB.prepare('delete from sessions where user_id = ?').bind(userId),
    env.DB.prepare('delete from identities where user_id = ?').bind(userId),
    env.DB.prepare('delete from workflows where user_id = ?').bind(userId),
    env.DB.prepare('delete from pending_identities where email = ?').bind(user.email),
    env.DB.prepare('delete from email_codes where email = ?').bind(user.email),
    env.DB.prepare('delete from users where id = ?').bind(userId),
  ]);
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
