// The never-live close (PF2; plan 3b, Task 8, Ros, 13 Dec 2026): a delivered order not marked live by goLiveDeadline() (the
// end of the Madrid day 14 days after delivery, QB8) is closed. The `never-live-close` timer (worker/lib/orderTimers.ts, queued in onTransition on `delivered`) does it
// as `system`; the admin's `POST /api/admin/orders/:id/status { to: 'done' }` stays as the fallback (a close job that failed
// for good) and goes through the same helper, so both send the client the same email.
import type { Db, Env } from '../env';
import { recordEvent } from './facts';
import { enqueue } from './jobs';
import { orderLines, sizeCounts, transition, type Actor } from './orders';

/** The note on the timer's order_events row. */
export const AUTO_CLOSE_NOTE = 'Closed automatically: not live 14 days after delivery.';

/**
 * Closes a delivered order that never went live, in the caller's transaction `db`. The caller holds the order row lock and has
 * checked `status === 'delivered'`, `liveAt === null` and `now > goLiveDeadline(deliveredAt)`. It moves the order to `done`
 * (transition(): order_events with `actor` and `note`, onTransition's timers), sets `guarantee_void = 'never_live'`, records the
 * `done` funnel event with the catalogue props (P5) and, when the order has an account, queues the `never-live-closed` email.
 * The caller publishes the owner's `order` event and the admin's `order` change after commit.
 */
export async function closeNeverLive(env: Env, db: Db, orderId: string, actor: Extract<Actor, 'admin' | 'system'>, note: string): Promise<{ userId: string | null }> {
  const after = await transition(db, orderId, 'done', actor, note);
  await db.prepare("update orders set guarantee_void = 'never_live' where id = ?").bind(orderId).run();
  const lines = await orderLines(db, orderId);
  await recordEvent(env, {
    kind: 'done', userId: after.userId, orderId,
    props: {
      orderId, lines: lines.length, ...sizeCounts(lines), netMinor: after.netMinor, currency: after.currency,
      guaranteeOffered: lines.some((l) => l.guaranteeOffered),
    },
  }, db);
  if (after.userId) await enqueue(db, 'email', { template: 'never-live-closed', orderId }, { dedupeKey: `email:never-live-closed:${orderId}` });
  return { userId: after.userId };
}
