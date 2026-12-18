// Stripe Checkout (plan 3, Task 6): the client, the one open Checkout Session per order, and the session check shared by
// the payment confirmation and the webhook (Task 7).
//
// Every call goes through env.OUTBOUND.fetch (P43). The test-only STRIPE_API_URL (honoured only with TEST_HOOKS=1, see
// outbound.ts) moves host, port and protocol, and its path, if any, is put in front of Stripe's own (`/stripe` on the e2e
// stub server). Requests time out after 8 s and are not retried by the SDK: a checkout makes its Stripe calls while it
// holds the order row (one open session per order, P4), so that lock is never held for long. The usual path is at most
// three calls (retrieve, expire, create); the rarest is four (an expire that fails is followed by a retrieve). The
// checkout transaction raises its own idle-in-transaction limit to CHECKOUT_IDLE_MS (`set local`, this transaction only)
// so four calls at the timeout still fit; the expiry of a mismatched session (QA25) runs after commit, outside the lock.
//
// Before a client is sent to Stripe, the session's total and currency must equal the order's frozen ones (QA25): Spanish
// IVA depends on STRIPE_TAX_RATE_ES being an exclusive 21% rate, which Stripe rounds per line as tax.ts does. Any other
// setup is refused with 502 `stripe_mismatch` and nothing is charged.
import Stripe from 'stripe';
import type { Db, Env } from '../env';
import { recordEvent } from './facts';
import { HttpError } from './http';
import { isBlockedCountry } from '../../src/lib/countries';
import { ORDER_COLUMNS, orderLines, sizeCounts, type Order, type OrderLine } from './orders';

/** Per Stripe request (QA25: 8 s); with no SDK retries a checkout holds the order row for a few of these at most. */
export const STRIPE_TIMEOUT_MS = 8_000;
/** The checkout transaction's idle-in-transaction limit: four Stripe calls at the timeout, plus room for the statements. */
export const CHECKOUT_IDLE_MS = 5 * STRIPE_TIMEOUT_MS;

/** A Stripe call failed (network, timeout, Stripe error): 502 `stripe_unavailable`. Nothing of the failed call is kept. */
export class StripeUnavailableError extends HttpError {
  override name = 'StripeUnavailableError';
  constructor() {
    super(502, 'stripe_unavailable');
  }
}

/** The Stripe client for this env; 503 `unavailable` while STRIPE_SECRET_KEY is not set. */
export function stripeFor(env: Pick<Env, 'STRIPE_SECRET_KEY' | 'OUTBOUND'>): Stripe {
  if (!env.STRIPE_SECRET_KEY) throw new HttpError(503, 'unavailable');
  const base = new URL(env.OUTBOUND.stripe);
  const prefix = base.pathname.replace(/\/+$/, '');
  const fetchFn: typeof fetch = prefix
    ? (input, init) => {
        const u = new URL(String(input instanceof Request ? input.url : input));
        u.pathname = prefix + u.pathname;
        return env.OUTBOUND.fetch(u.toString(), init);
      }
    : (input, init) => env.OUTBOUND.fetch(input, init);
  const protocol = base.protocol === 'http:' ? 'http' : 'https';
  return new Stripe(env.STRIPE_SECRET_KEY, {
    httpClient: Stripe.createFetchHttpClient(fetchFn),
    timeout: STRIPE_TIMEOUT_MS,
    maxNetworkRetries: 0,
    telemetry: false,
    ...(base.origin === 'https://api.stripe.com' ? {} : { host: base.hostname, port: base.port || (protocol === 'http' ? '80' : '443'), protocol }),
  });
}

/** Runs one Stripe call; any Stripe or network error becomes StripeUnavailableError (logged by type and code only). */
async function stripeCall<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    // Stripe messages can quote parameters (an email address, say): log the class, type and code, never the message.
    const e = err as { name?: string; type?: string; code?: string; statusCode?: number };
    console.error(`stripe ${what} failed`, e?.name ?? 'error', e?.type ?? '', e?.code ?? '', e?.statusCode ?? '');
    throw new StripeUnavailableError();
  }
}

const isMissing = (err: unknown) => err instanceof Stripe.errors.StripeInvalidRequestError && (err.code === 'resource_missing' || err.statusCode === 404);

/** The fields sessionMatches reads. */
export type SessionLike = Pick<Stripe.Checkout.Session, 'id' | 'client_reference_id' | 'amount_total' | 'currency'> & { metadata: Record<string, string> | null };

/**
 * Whether a Checkout Session is this order's payment: it is the order's current session, both references name the order,
 * and the amount and currency are the frozen total (P4). Used by confirm-payment and by the webhook (Task 7).
 */
export function sessionMatches(order: Pick<Order, 'id' | 'stripeSessionId' | 'totalMinor' | 'currency'>, session: SessionLike): boolean {
  return (
    !!order.stripeSessionId &&
    session.id === order.stripeSessionId &&
    session.client_reference_id === order.id &&
    session.metadata?.orderId === order.id &&
    session.amount_total === order.totalMinor &&
    typeof session.currency === 'string' &&
    session.currency.toLowerCase() === order.currency.toLowerCase()
  );
}

/** The line as Stripe shows it (and Holded will, R2): no workflow names leave for Stripe. */
export function stripeLineName(l: Pick<OrderLine, 'kind' | 'size'>): string {
  return l.kind === 'custom' ? 'Custom fix' : `Workflow fix · Size ${l.size}`;
}

/**
 * The Checkout Session parameters for an order: one price_data line per order line at its frozen `amountMinor`, Spanish
 * IVA as an exclusive tax rate per line (Stripe rounds tax per line, as P7 does). `expires_at` is left to Stripe's default
 * of 24 hours: a time computed here would differ on a retry, and Stripe refuses an idempotency key reused with other
 * parameters, so a lost answer could never be recovered.
 */
export function checkoutParams(env: Pick<Env, 'SITE_URL' | 'STRIPE_TAX_RATE_ES'>, order: Order, lines: OrderLine[]): Stripe.Checkout.SessionCreateParams {
  const vat = order.taxKind === 'spanish-vat';
  return {
    mode: 'payment',
    // The brief's `payment_method_types: ['card']`: this API version (stripe 23, 2026-11-18) replaced it on Checkout
    // Sessions with `allowed_payment_method_types`, the same card-only list (Apple Pay and Google Pay are card wallets).
    allowed_payment_method_types: ['card'],
    line_items: lines.map((l) => ({
      quantity: 1,
      price_data: {
        currency: order.currency.toLowerCase(),
        unit_amount: l.amountMinor,
        product_data: { name: stripeLineName(l) },
      },
      ...(vat ? { tax_rates: [env.STRIPE_TAX_RATE_ES] } : {}),
    })),
    customer_email: order.billingSnapshot.billingEmail,
    client_reference_id: order.id,
    metadata: { orderId: order.id },
    success_url: `${env.SITE_URL}/account/orders?paid=${order.id}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${env.SITE_URL}/account/orders?cancelled=${order.id}`,
  };
}

/** Stripe's session total and currency differ from the order's frozen ones (QA25): 502 `stripe_mismatch`, no URL. */
export class StripeMismatchError extends HttpError {
  override name = 'StripeMismatchError';
  constructor() {
    super(502, 'stripe_mismatch');
  }
}

/** Whether Stripe will charge exactly the order's frozen total in its currency. */
export const sessionTotalMatches = (order: Pick<Order, 'totalMinor' | 'currency'>, s: Pick<Stripe.Checkout.Session, 'amount_total' | 'currency'>): boolean =>
  s.amount_total === order.totalMinor && typeof s.currency === 'string' && s.currency.toLowerCase() === order.currency.toLowerCase();

/** Postgres lock_timeout: another checkout of this order holds the row. */
const isLockTimeout = (err: unknown) => (err as { code?: string } | null)?.code === '55P03';

/**
 * POST /api/orders/:id/checkout: with the order row locked, expires the order's previous session if Stripe still has it
 * open, creates a new one (idempotency key `checkout:{orderId}:{attempt}`), stores its id and the attempt, and records
 * `checkout_started`. Only the Stripe calls and the update run under the lock, and no jobs row is touched. A failed Stripe
 * call rolls everything back (502), so `checkout_attempts` does not advance and the next try sends the same key with the
 * same parameters: Stripe then answers with the session it may already have created.
 * A session whose total or currency is not the order's (a wrong STRIPE_TAX_RATE_ES, QA25) is answered with 502
 * `stripe_mismatch`, logged by ids only and expired right after the commit (best effort). That transaction commits the advanced `checkout_attempts`
 * and the refused session's id (no `checkout_started`): the next try then uses a new idempotency key, so once the rate is
 * fixed it creates a fresh session, where the old key, reused with the new rate, would be refused by Stripe for 24 h.
 * Errors: 404 not_found (not the caller's), 409 not_payable | already_paid | busy, 502 stripe_unavailable | stripe_mismatch,
 * 503 unavailable.
 */
export async function startCheckout(env: Env, userId: string, orderId: string): Promise<{ url: string }> {
  const stripe = stripeFor(env);
  let r: { url: string } | { mismatch: true; sessionId: string };
  try {
    r = await env.DB.tx((db) => checkoutLocked(env, db, stripe, userId, orderId));
  } catch (err) {
    if (isLockTimeout(err)) throw new HttpError(409, 'busy');
    throw err;
  }
  if ('mismatch' in r) {
    // The attempt is committed; the refused session is expired now, outside the order lock, best effort. If that fails it
    // stays open on Stripe's side until it expires by itself, and nobody has its URL. Ids only in the log.
    console.error('stripe checkout total mismatch', `order ${orderId}`, `session ${r.sessionId}`);
    try {
      await stripe.checkout.sessions.expire(r.sessionId);
    } catch (err) {
      console.error('stripe expire of mismatched session failed', (err as { type?: string })?.type ?? 'error', `session ${r.sessionId}`);
    }
    throw new StripeMismatchError();
  }
  return r;
}

/** Expires `id` if Stripe still has it open. A failure because it just completed (paid meanwhile) is 409 already_paid. */
async function expireOpen(stripe: Stripe, id: string): Promise<void> {
  try {
    await stripe.checkout.sessions.expire(id);
    return;
  } catch (err) {
    const again = await stripeCall('retrieve', () => stripe.checkout.sessions.retrieve(id)).catch(() => null);
    if (again?.status === 'complete') throw new HttpError(409, 'already_paid');
    if (again && again.status !== 'open') return;
    const e = err as { name?: string; type?: string; code?: string; statusCode?: number };
    console.error('stripe expire failed', e?.name ?? 'error', e?.type ?? '', e?.code ?? '', e?.statusCode ?? '');
    throw new StripeUnavailableError();
  }
}

async function checkoutLocked(env: Env, db: Db, stripe: Stripe, userId: string, orderId: string): Promise<{ url: string } | { mismatch: true; sessionId: string }> {
  await db.prepare(`set local idle_in_transaction_session_timeout = ${CHECKOUT_IDLE_MS}`).run();
  const order = await db.prepare(`select ${ORDER_COLUMNS} from orders where id = ? and user_id = ? for update`).bind(orderId, userId).first<Order>();
  if (!order) throw new HttpError(404, 'not_found');
  if (order.status !== 'pending_payment') throw new HttpError(409, 'not_payable');
  // An unpaid order frozen with a billing country we do not sell to (made before BLOCKED_COUNTRIES): never sent to Stripe.
  if (isBlockedCountry(order.billingSnapshot?.country ?? '')) throw new HttpError(400, 'country_not_served');
  if (order.taxKind === 'spanish-vat' && !env.STRIPE_TAX_RATE_ES) throw new HttpError(503, 'unavailable');
  const lines = await orderLines(db, order.id);

  if (order.stripeSessionId) {
    const previous = order.stripeSessionId;
    const prev = await stripeCall('retrieve', async () => {
      try {
        return await stripe.checkout.sessions.retrieve(previous);
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
    });
    // A completed session means the payment went through and the webhook will mark the order paid: no second session.
    if (prev?.status === 'complete') throw new HttpError(409, 'already_paid');
    if (prev?.status === 'open') await expireOpen(stripe, previous);
  }

  const attempt = order.checkoutAttempts + 1;
  const session = await stripeCall('create', () =>
    stripe.checkout.sessions.create(checkoutParams(env, order, lines), { idempotencyKey: `checkout:${order.id}:${attempt}` }));
  const store = () => db.prepare('update orders set stripe_session_id = ?, checkout_attempts = ? where id = ? and checkout_attempts = ?')
    .bind(session.id, attempt, order.id, order.checkoutAttempts).run();

  if (!sessionTotalMatches(order, session)) {
    // Never send the client to a page that charges another amount. The attempt is stored and committed first; startCheckout
    // expires the session after commit (no fourth call under the lock).
    await store();
    return { mismatch: true, sessionId: session.id };
  }
  if (!session.url) throw new StripeUnavailableError();

  await store();
  await recordEvent(env, {
    kind: 'checkout_started', userId, orderId: order.id,
    props: { orderId: order.id, lines: lines.length, ...sizeCounts(lines), netMinor: order.netMinor, currency: order.currency },
  }, db);
  return { url: session.url };
}

/** The return page's answer; `cancelled` and `refunded`: a paid order cancelled or refunded since (Task 11). */
export type ConfirmStatus = 'paid' | 'pending' | 'not_paid' | 'cancelled' | 'refunded';

/** Stripe's answer for one Checkout Session; null when Stripe has no such session. Network or Stripe errors → 502. */
export async function retrieveSession(env: Env, sessionId: string): Promise<Stripe.Checkout.Session | null> {
  const stripe = stripeFor(env);
  return stripeCall('retrieve', async () => {
    try {
      return await stripe.checkout.sessions.retrieve(sessionId);
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  });
}

/** The payment intent id of a session (expanded or not). */
export const paymentIntentOf = (s: Pick<Stripe.Checkout.Session, 'payment_intent'>): string | null =>
  typeof s.payment_intent === 'string' ? s.payment_intent : (s.payment_intent?.id ?? null);
