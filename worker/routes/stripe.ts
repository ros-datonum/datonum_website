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
//   - checkout.session.expired (the order stays pending_payment), payment_intent.payment_failed and charge.refunded (Task 11
//     adds its effect): recorded. Other types: 200, nothing written.
// 503 `unavailable` while STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET is missing (Stripe retries).
import { Hono } from 'hono';
import type Stripe from 'stripe';
import type { AppEnv, Env } from '../env';
import { publishAdmin } from '../lib/bus';
import { enqueue } from '../lib/jobs';
import { fail, HttpError, json } from '../lib/http';
import { markPaid, ORDER_COLUMNS, type Order } from '../lib/orders';
import { paymentIntentOf, sessionMatches, stripeFor } from '../lib/stripe';
import type { Db } from '../platform/pg';

export const stripeRoutes = new Hono<AppEnv>();

/** Stripe's default tolerance for the signature timestamp, in seconds. */
export const WEBHOOK_TOLERANCE_S = 300;

/** Event types recorded in stripe_events; anything else is acknowledged and ignored. */
const RECORDED = new Set(['checkout.session.completed', 'checkout.session.expired', 'payment_intent.payment_failed', 'charge.refunded']);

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
