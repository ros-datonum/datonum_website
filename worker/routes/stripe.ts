// POST /api/stripe/webhook (plan 3, Task 7): Stripe's events, the source of truth for payments (the return page's
// confirm-payment is the fast path; both run the same markPaid). Mounted before loadUser (no session is read) and exempt
// from the Origin check only (sameOrigin's `exempt`): the signature is the authentication.
//
//   - The raw body is read first (`c.req.text()`, never `json()`): the signature covers the exact bytes. A missing or bad
//     signature, or one older than 300 s, is 400 `bad_signature` and nothing is written.
//   - Each event's id goes into stripe_events in the transaction of its effect (P3): markPaid's own for a payment, one small
//     transaction otherwise. Seen before → 200 `{ duplicate: true }`. Any error → 500, the event row rolled back with the
//     rest, so Stripe's redelivery runs it again.
//   - checkout.session.completed with payment_status `paid`: the order's current, matching session → markPaid (`already`
//     means the return page got there first: nothing more). Any other paid session for an order (not the current one, a
//     different amount, or an order no longer waiting for payment) moves nothing: the event row, an admin email naming the
//     order and the session (Ros refunds by hand) and, after commit, the admin `other_paid_session` event (P4). The event row
//     and the alert email always commit in one transaction, also when markPaid finds the order moved on (QA26).
//   - checkout.session.expired (the order stays pending_payment) and payment_intent.payment_failed: recorded.
//   - charge.refunded (Task 11): the order is found by its payment intent. When Stripe's refunded total on the charge is no more
//     than the site's own refunds (not failed), the refund is ours: recorded, nothing else (the runner did the rest). More
//     than that is a refund made in the Stripe dashboard: in the same transaction as the event row an admin email naming the
//     charge and the amounts, and after commit the admin `order` event. The status, the credit note and the client email
//     are left to a person.
//   - refund.updated, refund.failed, charge.refund.updated with status `failed` (a refund Stripe accepted, then could not
//     make): our refund row is marked failed (it stops counting against the total), the admins get the refund-attention
//     email (`stripe-failed`) in the same transaction as the event row, and the order's status stays as it is. A failure that
//     comes before the runner stored the Stripe refund id is matched by `metadata.refundId` (plan 3b Task 9, C2); a failed
//     refund that matches no row sends the admins `stripe-refund-unmatched`, with the event row.
//   Other types: 200, nothing written.
// 503 `unavailable` while STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET is missing (Stripe retries).
import { Hono } from 'hono';
import type Stripe from 'stripe';
import type { AppEnv, Env } from '../env';
import { publish, publishAdmin } from '../lib/bus';
import { enqueue } from '../lib/jobs';
import { fail, HttpError, json } from '../lib/http';
import { markPaid, ORDER_COLUMNS, type Order } from '../lib/orders';
import { enqueueEmailOnce, refundedSoFar } from '../lib/refund';
import { paymentIntentOf, sessionMatches, stripeFor } from '../lib/stripe';
import type { Db } from '../platform/pg';

export const stripeRoutes = new Hono<AppEnv>();

/** Stripe's default tolerance for the signature timestamp, in seconds. */
export const WEBHOOK_TOLERANCE_S = 300;

/** The events that carry a Refund whose status changed (a refund that failed after Stripe accepted it). */
const REFUND_UPDATE_EVENTS: readonly string[] = ['refund.updated', 'refund.failed', 'charge.refund.updated'];

/** Event types recorded in stripe_events; anything else is acknowledged and ignored. */
const RECORDED = new Set([
  'checkout.session.completed', 'checkout.session.expired', 'payment_intent.payment_failed', 'charge.refunded',
  ...REFUND_UPDATE_EVENTS,
]);

export type WebhookAnswer = { status: 200 | 400 | 503; body: Record<string, unknown> };

/** Inserts the event row in `db`'s transaction; false when Stripe already sent this event. */
async function recordEvent(db: Db, ev: Stripe.Event, orderId: string | null): Promise<boolean> {
  const row = await db.prepare('insert into stripe_events (id, type, received_at, order_id) values (?, ?, ?, ?) on conflict (id) do nothing returning id')
    .bind(ev.id, ev.type, Date.now(), orderId).first<{ id: string }>();
  return !!row;
}

/** The order a Stripe object names (metadata first, then the client reference), if we have it. */
async function namedOrder(env: Env, obj: { metadata?: Record<string, string> | null; client_reference_id?: string | null }): Promise<Order | null> {
  const id = obj.metadata?.orderId || obj.client_reference_id || null;
  if (!id || id.length > 64) return null;
  return env.DB.prepare(`select ${ORDER_COLUMNS} from orders where id = ?`).bind(id).first<Order>();
}

/**
 * P4: a paid session that is not the order's payment. One transaction: the event row and the admin email; after commit the
 * admin event (ids only). A duplicate event changes nothing.
 */
async function otherPaidSession(env: Env, ev: Stripe.Event, session: Stripe.Checkout.Session, orderId: string | null): Promise<WebhookAnswer> {
  const fresh = await env.DB.tx(async (db) => {
    if (!(await recordEvent(db, ev, orderId))) return false;
    await enqueue(db, 'email', { template: 'other-paid-session', orderId, sessionId: session.id }, { dedupeKey: `email:other-paid-session:${session.id}` });
    return true;
  });
  if (!fresh) return { status: 200, body: { duplicate: true } };
  console.error(`stripe paid session ${session.id} is not the payment of order ${orderId ?? 'unknown'}`);
  publishAdmin(orderId ? { type: 'admin', change: 'other_paid_session', orderId } : { type: 'admin', change: 'other_paid_session' });
  return { status: 200, body: { received: true } };
}

async function sessionCompleted(env: Env, ev: Stripe.Event): Promise<WebhookAnswer> {
  const session = ev.data.object as Stripe.Checkout.Session;
  const order = await namedOrder(env, session);
  if (session.payment_status !== 'paid') {
    // Not paid (yet): nothing moves. Card-only checkouts complete paid; this is a delayed method or an oddity.
    return record(env, ev, order?.id ?? null);
  }
  if (order && sessionMatches(order, session)) {
    if (order.status !== 'pending_payment') {
      // Recorded (the return page confirmed it): markPaid answers `already`. Not recorded: the order moved on without this
      // payment, so it is the alert, with the event row in the same transaction as the alert email.
      const known = await env.DB.prepare('select 1 as x from paid_sessions where session_id = ?').bind(session.id).first<{ x: number }>();
      if (!known) return otherPaidSession(env, ev, session, order.id);
    }
    const r = await markPaid(env, {
      orderId: order.id, sessionId: session.id, paymentIntent: paymentIntentOf(session), via: 'webhook', stripeEvent: { id: ev.id, type: ev.type },
      alertIfNotPending: true,
    });
    if (r === 'duplicate_event') return { status: 200, body: { duplicate: true } };
    if (r !== 'not_pending') return { status: 200, body: { received: true } };
    // The order moved on between our read and markPaid's lock (cancelled meanwhile): markPaid committed the event row and
    // queued the alert email in the same transaction (QA26); only the admin event is left, after commit.
    console.error(`stripe paid session ${session.id} for order ${order.id}, which is no longer waiting for payment`);
    publishAdmin({ type: 'admin', change: 'other_paid_session', orderId: order.id });
    return { status: 200, body: { received: true } };
  }
  return otherPaidSession(env, ev, session, order?.id ?? null);
}

/** One transaction that records the event (its effect, when a later task adds one, goes in the same transaction). */
async function record(env: Env, ev: Stripe.Event, orderId: string | null): Promise<WebhookAnswer> {
  const fresh = await env.DB.tx((db) => recordEvent(db, ev, orderId));
  return { status: 200, body: fresh ? { received: true } : { duplicate: true } };
}

/** charge.refunded: ours (a no-op beyond the event row) or one made in the Stripe dashboard (the admin is told). */
async function chargeRefunded(env: Env, ev: Stripe.Event): Promise<WebhookAnswer> {
  const charge = ev.data.object as Stripe.Charge;
  const pi = typeof charge.payment_intent === 'string' ? charge.payment_intent : (charge.payment_intent?.id ?? null);
  const order = pi ? await env.DB.prepare(`select ${ORDER_COLUMNS} from orders where stripe_payment_intent = ?`).bind(pi).first<Order>() : null;
  let inFlight: string[] = [];
  const r = await env.DB.tx(async (db) => {
    if (!(await recordEvent(db, ev, order?.id ?? null))) return 'duplicate' as const;
    const ours = order ? await refundedSoFar(db, order.id) : 0;
    // Refunds of ours not through Stripe yet: they count above, so a dashboard refund at the same moment could pass for one.
    inFlight = order
      ? (await db.prepare("select id from refunds where order_id = ? and stripe_refund_id is null and steps->'failed' is null").bind(order.id).all<{ id: string }>()).results.map((x) => x.id)
      : [];
    const refunded = typeof charge.amount_refunded === 'number' ? charge.amount_refunded : 0;
    if (refunded <= ours) return 'ours' as const;
    await enqueue(db, 'email', {
      template: 'stripe-refund-outside', orderId: order?.id ?? null, chargeId: charge.id, refundedMinor: refunded, oursMinor: ours, currency: charge.currency,
    }, { dedupeKey: `email:stripe-refund-outside:${ev.id}` });
    return 'outside' as const;
  });
  if (r === 'duplicate') return { status: 200, body: { duplicate: true } };
  if (inFlight.length) console.error(`stripe charge ${charge.id} refunded while refund ${inFlight.join(', ')} of order ${order!.id} has no Stripe refund id yet`);
  if (r === 'outside') {
    console.error(`stripe charge ${charge.id} has a refund the site did not start (order ${order?.id ?? 'unknown'})`);
    if (order) publishAdmin({ type: 'admin', change: 'order', orderId: order.id });
  }
  return { status: 200, body: { received: true } };
}

/** The refund row a Stripe Refund is ours by (C2: by its id, else a row with no Stripe id yet named by `metadata.refundId`). */
type OurRefund = { id: string; orderId: string; userId: string | null; status: Order['status'] };

async function ourRefund(db: Db, refund: Stripe.Refund): Promise<OurRefund | null> {
  if (!refund.id) return null;
  const cols = 'select r.id, r.order_id as "orderId", o.user_id as "userId", o.status from refunds r join orders o on o.id = r.order_id';
  const byId = await db.prepare(`${cols} where r.stripe_refund_id = ?`).bind(refund.id).first<OurRefund>();
  if (byId) return byId;
  // The runner stores the id right after Stripe answers; a failure reported before that names the row in its metadata.
  const named = refund.metadata?.refundId;
  if (!named || named.length > 64) return null;
  const orderId = refund.metadata?.orderId || null;
  return db.prepare(`${cols} where r.id = ? and r.stripe_refund_id is null and (?::text is null or r.order_id = ?)`)
    .bind(named, orderId, orderId).first<OurRefund>();
}

/**
 * A refund Stripe accepted, then reports `failed` (refund.updated, refund.failed, charge.refund.updated: the same Refund
 * object). Ours (ourRefund), not failed yet: in one transaction with the event row and the order locked, the row is marked
 * failed (it no longer counts against the order's total, and a run still under way stops) with the Stripe refund id stored,
 * and the refund-attention email (reason `stripe-failed`) is queued; the order's status is left as it is. After commit: the
 * admin `order` event and the owner's `{ type: 'order', change: 'refund' }`. A failed refund that is not ours (made in the
 * dashboard, or one we cannot find): the event row and the admins' `stripe-refund-unmatched` email, once per Stripe refund
 * (the same failure arrives as refund.updated, refund.failed and charge.refund.updated). Any other
 * status, or a row already failed: the event row only.
 */
async function refundUpdated(env: Env, ev: Stripe.Event): Promise<WebhookAnswer> {
  const refund = ev.data.object as Stripe.Refund;
  const row = await ourRefund(env.DB, refund);
  const r = await env.DB.tx(async (db) => {
    if (!(await recordEvent(db, ev, row?.orderId ?? null))) return 'duplicate' as const;
    if (refund.status !== 'failed') return 'recorded' as const;
    if (!row) {
      const pi = typeof refund.payment_intent === 'string' ? refund.payment_intent : (refund.payment_intent?.id ?? null);
      // Once per Stripe refund, also after the first email went out (any job with the key, whatever its status).
      await enqueueEmailOnce(db, `email:stripe-refund-unmatched:${refund.id}`, {
        template: 'stripe-refund-unmatched', stripeRefundId: refund.id, paymentIntent: pi, amountMinor: refund.amount, currency: refund.currency,
      });
      return 'unmatched' as const;
    }
    await db.prepare('select id from orders where id = ? for update').bind(row.orderId).first();
    // Not when the row holds another Stripe refund (stored meanwhile): that one did not fail.
    const marked = await db.prepare(
      "update refunds set stripe_refund_id = ?, steps = steps || ?::jsonb where id = ? and (stripe_refund_id is null or stripe_refund_id = ?) and steps->'failed' is null",
    ).bind(refund.id, JSON.stringify({ failed: { at: Date.now(), why: 'stripe-failed' } }), row.id, refund.id).run();
    if (marked.meta.changes !== 1) return 'recorded' as const;
    await enqueue(db, 'email', { template: 'refund-attention', refundId: row.id, reason: 'stripe-failed' }, { dedupeKey: `email:refund-attention:${row.id}:stripe-failed:once` });
    return 'failed' as const;
  });
  if (r === 'duplicate') return { status: 200, body: { duplicate: true } };
  if (r === 'unmatched') console.error(`stripe refund ${refund.id} failed and matches no refund of ours`);
  if (r === 'failed') {
    console.error(`stripe refund ${refund.id} failed (refund ${row!.id} of order ${row!.orderId})`);
    publishAdmin({ type: 'admin', change: 'order', orderId: row!.orderId });
    if (row!.userId) publish(row!.userId, { type: 'order', orderId: row!.orderId, status: row!.status, change: 'refund' });
  }
  return { status: 200, body: { received: true } };
}

/**
 * Verifies and handles one delivery. `raw` is the exact request body, `signature` the Stripe-Signature header. Throws on a
 * handler error (the route answers 500); the test hook (POST /api/test/stripe-event) calls it too.
 */
export async function handleStripeWebhook(env: Env, raw: string, signature: string | undefined): Promise<WebhookAnswer> {
  if (!env.STRIPE_WEBHOOK_SECRET) return { status: 503, body: { error: 'unavailable' } };
  let stripe: Stripe;
  try {
    stripe = stripeFor(env);
  } catch (err) {
    if (err instanceof HttpError) return { status: 503, body: { error: 'unavailable' } };
    throw err;
  }
  let ev: Stripe.Event;
  try {
    if (!signature) throw new Error('no signature');
    ev = stripe.webhooks.constructEvent(raw, signature, env.STRIPE_WEBHOOK_SECRET, WEBHOOK_TOLERANCE_S);
  } catch {
    return { status: 400, body: { error: 'bad_signature' } };
  }
  if (!RECORDED.has(ev.type)) return { status: 200, body: { received: true } };
  if (ev.type === 'checkout.session.completed') return sessionCompleted(env, ev);
  if (ev.type === 'charge.refunded') return chargeRefunded(env, ev);
  if (REFUND_UPDATE_EVENTS.includes(ev.type)) return refundUpdated(env, ev);
  const obj = ev.data.object as { metadata?: Record<string, string> | null; client_reference_id?: string | null };
  const order = await namedOrder(env, obj);
  return record(env, ev, order?.id ?? null);
}

stripeRoutes.post('/webhook', async (c) => {
  // The raw body first: the signature covers these exact bytes.
  const raw = await c.req.text();
  try {
    const r = await handleStripeWebhook(c.env, raw, c.req.header('stripe-signature'));
    return json(c, r.body, r.status);
  } catch (err) {
    // Ids and the error class only: never the event body (it carries the client's email and address).
    console.error('stripe webhook failed', err instanceof Error ? err.name : 'error');
    return fail(c, 500, 'server_error');
  }
});
