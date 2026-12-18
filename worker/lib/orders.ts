// Orders (plan 3, Task 5): creation from the server quote, the status map, transitions and the owner-only read.
// Later tasks build on these: payment (6), invoices (7), uploads (8), the admin (9), measurement (10), claims and refunds
// (11), timers and deletion (12), custom quotes (13), n8n (15).
//
// Every status change goes through transition(): it checks ALLOWED, writes order_events, sets the status's *_at column and
// calls onTransition, the one place where status-driven timers are enqueued (P22). Actor checks (who may move an order where)
// stay in the callers. Callers publish `{ type: 'order', orderId, status, change: 'status' }` after their transaction commits.
import type { Db, Env } from '../env';
import { optOut } from './marketing';
import { EU_27 } from '../../src/lib/currency';
import { publish, publishAdmin } from './bus';
import { recordEvent } from './facts';
import { HttpError } from './http';
import { randomId } from './ids';
import { cancelJobs, enqueue } from './jobs';
import { ACTIVE_STATUSES, type OrderStatus } from './orderStatus';
import { checkCurrency, loadBilling, orderableRows, quoteWith, QuoteError, refuseBlockedCountry, type BillingRow, type QuoteInput, type ServerQuote, type ServerQuoteLine } from './pricing';
import { checkVies, type TaxTreatment } from './tax';
import { checkTermsVersion, currentSettings } from './settings';
import { goLiveDeadline, WITHDRAWAL_CONSENT } from '../../src/lib/orderView';
import type { Settings } from '../../src/lib/settings';

export type { OrderStatus };
export type Actor = 'client' | 'admin' | 'system' | 'stripe';

/**
 * Allowed status changes (P42). `delivered → done` is the never-live close, 14+ days after delivery: the `never-live-close`
 * timer's, or the admin's as the fallback (closeNeverLive, worker/lib/neverLive.ts; plan 3b, Task 8); the other actor
 * rules live with the callers. `in_progress → cancelled` is a private person's withdrawal only (withdrawOrder, plan 3b, Task 6):
 * the client's cancel route keeps CANCEL_STATUSES and the admin's status route its own targets. `refunded` and `cancelled` are final.
 */
export const ALLOWED: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  pending_payment: ['paid'],
  paid: ['data_requested', 'cancelled', 'refunded'],
  data_requested: ['in_progress', 'cancelled', 'refunded'],
  in_progress: ['delivered', 'refunded', 'cancelled'],
  delivered: ['measuring', 'done', 'refunded'],
  measuring: ['done', 'refunded'],
  done: ['refunded'],
  refunded: [],
  cancelled: [],
};

/** The timestamp column each status sets when an order enters it (kept if already set). */
const AT_COLUMN: Record<Exclude<OrderStatus, 'pending_payment'>, string> = {
  paid: 'paid_at',
  data_requested: 'inputs_requested_at',
  in_progress: 'inputs_received_at',
  delivered: 'delivered_at',
  measuring: 'live_at',
  done: 'done_at',
  refunded: 'refunded_at',
  cancelled: 'cancelled_at',
};

/** An order transition() cannot find: 404 `not_found`. */
export class OrderNotFoundError extends HttpError {
  override name = 'OrderNotFoundError';
  constructor(readonly orderId: string) {
    super(404, 'not_found');
  }
}

/** A status change ALLOWED does not list: 409 `invalid_transition`. */
export class TransitionError extends HttpError {
  override name = 'TransitionError';
  constructor(
    readonly from: OrderStatus,
    readonly to: OrderStatus,
  ) {
    super(409, 'invalid_transition');
  }
}

/** One order row (service data). Amounts in minor units of `currency`; times epoch ms; `dueDate` a Madrid date. */
export type Order = {
  id: string; number: number; userId: string | null; status: OrderStatus; currency: 'USD' | 'EUR' | 'GBP';
  subtotalMinor: number; netMinor: number; taxKind: TaxTreatment['kind']; taxRatePct: number; taxMinor: number; totalMinor: number;
  billingSnapshot: BillingSnapshot; quoteId: string | null; usesN8n: boolean;
  stripeSessionId: string | null; checkoutAttempts: number; stripePaymentIntent: string | null;
  holdedContactId: string | null; holdedInvoiceId: string | null; holdedInvoiceNumber: string | null; holdedInvoiceStartedAt: number | null;
  acceptedTermsAt: number | null; createdAt: number; paidAt: number | null; inputsRequestedAt: number | null; inputsReceivedAt: number | null;
  dueDate: string | null; deliveredAt: number | null; liveAt: number | null; measureUntil: number | null; doneAt: number | null;
  refundedAt: number | null; cancelledAt: number | null; guaranteeVoid: string | null; spendProofChecked: boolean | null;
  spendProofMonthlyMinor: number | null; spendProvider: string | null; testedOn: number | null; equalOn: number | null; adminNote: string | null;
  /** Plan 3b: when a private person asked us to start at once, the wording's version they saw, and when they withdrew. */
  withdrawalConsentAt: number | null; withdrawalConsentVersion: string | null; withdrawnAt: number | null;
  /**
   * Plan 4: the terms the order was sold under, frozen at creation from the live settings: the guarantee period in days (90
   * for rows from before), the Terms version (0 = the built-in defaults) and the past inputs asked for per workflow (null on
   * rows from before ruling T2-r2: orderInputs() reads the live settings then).
   */
  guaranteeDays: number; termsVersion: number; inputsMin: number | null; inputsMax: number | null;
};

/**
 * The billing details frozen on the order at creation (the billing row's fields, without its currency), with the tax treatment
 * they gave. Read the buyer's name with buyerName() (src/lib/orderView.ts), never `companyName` alone: a private person has none.
 */
export type BillingSnapshot = Omit<BillingRow, 'currency'> & { tax: TaxTreatment };

/** One frozen order line. */
export type OrderLine = {
  id: number; orderId: string; workflowId: string | null; kind: 'fix' | 'custom'; name: string; size: 'S' | 'M' | 'L' | 'custom';
  unitMinor: number; amountMinor: number; taxMinor: number;
  guaranteeMinMinor: number | null; guaranteeOffered: boolean; spendBasis: 'estimate' | 'n8n' | 'stated' | null; spendMonthlyMinor: number | null;
  /**
   * Plan 4 (T2-r2): working days to deliver, frozen at creation (a fix line from its size's settings, a custom line from its
   * quote). Null on rows from before, and on a custom line whose quote had none: lineDelivery() decides then.
   */
  deliveryMin: number | null; deliveryMax: number | null;
};

// Postgres folds unquoted names to lower case: camelCase aliases are quoted.
const camel = (c: string) => c.replace(/_([a-z0-9])/g, (_, x: string) => x.toUpperCase());
const ORDER_FIELDS = [
  'id', 'number', 'user_id', 'status', 'currency', 'subtotal_minor', 'net_minor', 'tax_kind', 'tax_rate_pct', 'tax_minor', 'total_minor',
  'billing_snapshot', 'quote_id', 'uses_n8n', 'stripe_session_id', 'checkout_attempts', 'stripe_payment_intent', 'holded_contact_id', 'holded_invoice_id',
  'holded_invoice_number', 'holded_invoice_started_at', 'accepted_terms_at', 'created_at', 'paid_at', 'inputs_requested_at', 'inputs_received_at',
  'due_date', 'delivered_at', 'live_at', 'measure_until', 'done_at', 'refunded_at', 'cancelled_at', 'guarantee_void', 'spend_proof_checked',
  'spend_proof_monthly_minor', 'spend_provider', 'tested_on', 'equal_on', 'admin_note', 'withdrawal_consent_at', 'withdrawal_consent_version', 'withdrawn_at',
  'guarantee_days', 'terms_version', 'inputs_min', 'inputs_max',
];
export const ORDER_COLUMNS = ORDER_FIELDS.map((c) => (c === camel(c) ? c : `${c} as "${camel(c)}"`)).join(', ');
const LINE_COLUMNS = [
  'id', 'order_id', 'workflow_id', 'kind', 'name', 'size', 'unit_minor', 'amount_minor', 'tax_minor', 'guarantee_min_minor',
  'guarantee_offered', 'spend_basis', 'spend_monthly_minor', 'delivery_min', 'delivery_max',
].map((c) => (c === camel(c) ? c : `${c} as "${camel(c)}"`)).join(', ');

/** The past inputs the order asks for per workflow, as sold (T2-r2); a row from before the freeze takes the live settings'. */
export function orderInputs(o: Pick<Order, 'inputsMin' | 'inputsMax'>, s: Pick<Settings, 'inputs'>): { min: number; max: number } {
  return o.inputsMin !== null && o.inputsMax !== null ? { min: o.inputsMin, max: o.inputsMax } : { min: s.inputs.min, max: s.inputs.max };
}

/**
 * A line's working days to deliver, as sold (T2-r2). A line from before the freeze takes the live settings' days for its size;
 * a custom line without days of its own has none here (null: dueDays() reads its quote).
 */
export function lineDelivery(l: Pick<OrderLine, 'size' | 'deliveryMin' | 'deliveryMax'>, s: Pick<Settings, 'delivery'>): { min: number; max: number } | null {
  if (l.deliveryMin !== null && l.deliveryMax !== null) return { min: l.deliveryMin, max: l.deliveryMax };
  return l.size === 'custom' ? null : { ...s.delivery[l.size] };
}

/** The order if it belongs to `userId`, else null (the routes answer 404). */
export async function loadOwnOrder(env: Env, userId: string, orderId: string): Promise<Order | null> {
  return env.DB.prepare(`select ${ORDER_COLUMNS} from orders where id = ? and user_id = ?`).bind(orderId, userId).first<Order>();
}

/** The order's lines in order. */
export async function orderLines(db: Db, orderId: string): Promise<OrderLine[]> {
  return (await db.prepare(`select ${LINE_COLUMNS} from order_lines where order_id = ? order by id`).bind(orderId).all<OrderLine>()).results;
}

/**
 * Moves an order to `to`: locks the row (OrderNotFoundError, 404, when there is none), checks ALLOWED (TransitionError, 409, otherwise), sets the status and its *_at
 * column, writes order_events and calls onTransition, all in one transaction (it joins the caller's when `db` is one).
 * The caller publishes the change after its transaction commits.
 */
export async function transition(db: Db, orderId: string, to: OrderStatus, actor: Actor, note?: string): Promise<Order> {
  return db.tx(async (tx) => {
    const current = await tx.prepare(`select ${ORDER_COLUMNS} from orders where id = ? for update`).bind(orderId).first<Order>();
    if (!current) throw new OrderNotFoundError(orderId);
    const from = current.status;
    if (!ALLOWED[from].includes(to)) throw new TransitionError(from, to);
    const now = Date.now();
    const col = AT_COLUMN[to as Exclude<OrderStatus, 'pending_payment'>];
    await tx.prepare(`update orders set status = ?, ${col} = coalesce(${col}, ?) where id = ? and status = ?`).bind(to, now, orderId, from).run();
    await tx.prepare('insert into order_events (order_id, at, actor, from_status, to_status, note) values (?, ?, ?, ?, ?, ?)')
      .bind(orderId, now, actor, from, to, note ?? null).run();
    const order = (await tx.prepare(`select ${ORDER_COLUMNS} from orders where id = ?`).bind(orderId).first<Order>())!;
    await onTransition(tx, order, from, to);
    return order;
  });
}

/** After payment: the inputs reminder (email 4) and the day-60 notice to the admin (terms §7); handlers in worker/lib/orderTimers.ts. */
export const INPUTS_REMINDER_MS = 3 * 24 * 60 * 60 * 1000;
export const INPUTS_60_DAY_MS = 60 * 24 * 60 * 60 * 1000;
/**
 * A spend proof is kept this long after the order went live: the order's guarantee period plus 60 days (W5), that is the claim
 * window (30 days after the period) plus 30 days. Live + 150 days for a 90-day order (R18, PF2).
 */
export const spendProofKeepMs = (o: Pick<Order, 'guaranteeDays'>): number => (o.guaranteeDays + 60) * 24 * 60 * 60 * 1000;
/** PF2: a delivered order not live within 14 days loses its spend proof 30 days after that: delivered_at + 44 days. */
export const SPEND_PROOF_UNLIVE_MS = 44 * 24 * 60 * 60 * 1000;
/** Past inputs, and the spend proof of a refunded or cancelled order, are deleted this long after the order ends. */
export const AFTER_END_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * The client's reminder to click "It’s live" (`go-live-reminder`), about three days before the close. The close itself is due
 * just after goLiveDeadline() (src/lib/orderView.ts: the end of the Madrid day 14 calendar days after delivery, QB8).
 */
export const GO_LIVE_REMINDER_MS = 11 * 24 * 60 * 60 * 1000;

const ENDED: readonly OrderStatus[] = ['done', 'refunded', 'cancelled'];

/**
 * The one place where timers that start or end with a status are enqueued (P22), inside the transition's transaction.
 * - Leaving `pending_payment` (payment) cancels the unpaid-order timer (`unpaid:{id}`, and any it re-armed).
 * - Entering `data_requested` (right after payment) starts the inputs reminder at paid_at + 3 days and the day-60 notice at
 *   paid_at + 60 days (Task 6).
 * - Entering `cancelled` or `refunded` stops those two (Task 11).
 * - Entering `delivered` starts the spend-proof deletion at delivered_at + 44 days; its handler skips an order that went live
 *   within 14 days of delivery (PF2). It also starts the go-live reminder at delivered_at + 11 days and the never-live close one ms after
 *   goLiveDeadline(delivered_at), the end of the Madrid day 14 days on (plan 3b, Task 8, QB8). `measuring`, `refunded` and
 *   `cancelled` stop both; `done` stops the reminder only, so a close job that ran ends `done` (one left after the admin's
 *   close runs and does nothing).
 * - Entering `measuring` ("It’s live") starts the spend-proof deletion at live_at + the order's guarantee days + 60 (150 days
 *   for 90: the claim window closes at day 120; R18: 30 days after that) (Task 10; plan 4, W5).
 * - Ending the order (`done`, `refunded`, `cancelled`) starts the input deletion at + 30 days; only the first end does, so a
 *   done order refunded later keeps its first timer (the handler re-checks and finds nothing left either way).
 * - Entering `refunded` or `cancelled` also starts the spend-proof deletion at + 30 days.
 * - Ending an order that used n8n data (`uses_n8n`) while the client asked to disconnect n8n, when no other active order
 *   of the account uses n8n data, starts the key cleanup at once (Task 15; privacy: the key goes on disconnect or when the
 *   order ends, whichever comes later). The connection row is locked first, as DELETE /api/n8n does.
 * Every handler is in worker/lib/orderTimers.ts.
 */
export async function onTransition(db: Db, order: Order, from: OrderStatus, to: OrderStatus): Promise<void> {
  const id = order.id;
  if (from === 'pending_payment') await cancelJobs(db, `unpaid:${id}`);
  if (to === 'data_requested') {
    const paidAt = order.paidAt ?? Date.now();
    await enqueue(db, 'order-timer', { action: 'inputs-reminder', orderId: id }, { runAt: paidAt + INPUTS_REMINDER_MS, dedupeKey: `inputs:${id}:reminder` });
    await enqueue(db, 'order-timer', { action: 'inputs-60-day', orderId: id }, { runAt: paidAt + INPUTS_60_DAY_MS, dedupeKey: `inputs:${id}:60` });
  }
  if (to === 'cancelled' || to === 'refunded') await cancelJobs(db, `inputs:${id}:`);
  if (to === 'delivered') {
    const deliveredAt = order.deliveredAt ?? Date.now();
    await enqueue(db, 'order-timer', { action: 'delete-spend-proof', orderId: id, basis: 'delivered' }, { runAt: deliveredAt + SPEND_PROOF_UNLIVE_MS, dedupeKey: `proof:${id}:delivered` });
    await enqueue(db, 'order-timer', { action: 'go-live-reminder', orderId: id }, { runAt: deliveredAt + GO_LIVE_REMINDER_MS, dedupeKey: `golive:${id}:reminder` });
    await enqueue(db, 'order-timer', { action: 'never-live-close', orderId: id }, { runAt: goLiveDeadline(deliveredAt) + 1, dedupeKey: `golive:${id}:close` });
  }
  if (to === 'measuring' || to === 'refunded' || to === 'cancelled') await cancelJobs(db, `golive:${id}:`);
  if (to === 'done') await cancelJobs(db, `golive:${id}:reminder`);
  if (to === 'measuring') {
    const liveAt = order.liveAt ?? Date.now();
    await enqueue(db, 'order-timer', { action: 'delete-spend-proof', orderId: id, basis: 'live' }, { runAt: liveAt + spendProofKeepMs(order), dedupeKey: `proof:${id}:live` });
  }
  if (ENDED.includes(to) && !ENDED.includes(from)) {
    const endedAt = (to === 'done' ? order.doneAt : to === 'refunded' ? order.refundedAt : order.cancelledAt) ?? Date.now();
    await enqueue(db, 'order-timer', { action: 'delete-inputs', orderId: id }, { runAt: endedAt + AFTER_END_MS, dedupeKey: `inputs-del:${id}` });
  }
  if (to === 'refunded' || to === 'cancelled') {
    const endedAt = (to === 'refunded' ? order.refundedAt : order.cancelledAt) ?? Date.now();
    await enqueue(db, 'order-timer', { action: 'delete-spend-proof', orderId: id, basis: 'ended' }, { runAt: endedAt + AFTER_END_MS, dedupeKey: `proof:${id}:ended` });
  }
  if (ENDED.includes(to) && !ENDED.includes(from) && order.usesN8n && order.userId) {
    const conn = await db.prepare('select disconnect_requested_at as at from n8n_connections where user_id = ? for update').bind(order.userId).first<{ at: number | null }>();
    const others = conn?.at != null
      ? await db.prepare(`select 1 as x from orders where user_id = ? and id <> ? and uses_n8n and status in (${ACTIVE_STATUSES.map((s) => `'${s}'`).join(', ')}) limit 1`)
        .bind(order.userId, id).first()
      : null;
    if (conn?.at != null && !others) {
      await enqueue(db, 'order-timer', { action: 'n8n-key-cleanup', userId: order.userId }, { dedupeKey: `n8n-key:${order.userId}` });
    }
  }
}

/** Lines per size, for funnel event props (`s`, `m`, `l`; custom lines count in none). */
export function sizeCounts(lines: Pick<OrderLine, 'size'>[]): { s: number; m: number; l: number } {
  return { s: lines.filter((l) => l.size === 'S').length, m: lines.filter((l) => l.size === 'M').length, l: lines.filter((l) => l.size === 'L').length };
}

export type MarkPaidInput = {
  orderId: string;
  sessionId: string;
  paymentIntent: string | null;
  via: 'webhook' | 'return';
  /** The webhook's event: recorded in stripe_events in this same transaction (P3). */
  stripeEvent?: { id: string; type: string };
  /**
   * The webhook (QA26): on `'not_pending'`, queue the admin's other-paid-session email in this same transaction, so the
   * stripe_events row and the alert commit together and a redelivery (`duplicate_event`) never loses it. The caller still
   * publishes the admin event after commit. The return page leaves it off: the webhook alerts.
   */
  alertIfNotPending?: boolean;
};

/**
 * Records a Checkout Session payment, from the webhook or from the return page's confirm-payment (R25), in one
 * transaction: the stripe_events row first when an event is given (none inserted: `'duplicate_event'`, P3), then the
 * paid_sessions row (none inserted, the session is already recorded: `'already'`), then the order row lock.
 * A NEW session paying for an order that is no longer `pending_payment` (paid by another session, cancelled, refunded) is
 * `'not_pending'`: nothing moves and its paid_sessions row is removed again in the same transaction, so whichever comes
 * first (confirm or webhook), the webhook still sees `'not_pending'` and alerts the admin (Task 7); the stripe_events row
 * stays, so one Stripe event alerts once. Only an order in `pending_payment` moves:
 * `paid` (paid_at), `stripe_payment_intent`, `data_requested` (inputs_requested_at; onTransition enqueues the payment
 * timers), the `holded-invoice` job, a private person's `order-received` email (plan 3b) and the `paid` funnel event (P5); for an order whose account was deleted before the
 * payment landed (user_id null), also the admin's `paid-after-deletion` email (QA37). Any throw rolls all of it back, the event row
 * included, so Stripe's redelivery runs it again. Callers check `sessionMatches` first. After commit: the order's new
 * status to its owner and `order_paid` to the admin sessions.
 */
export type MarkPaidResult = 'paid' | 'already' | 'not_pending' | 'duplicate_event';

export async function markPaid(env: Env, p: MarkPaidInput): Promise<MarkPaidResult> {
  const r = await env.DB.tx(async (db) => {
    const now = Date.now();
    if (p.stripeEvent) {
      const ev = await db.prepare('insert into stripe_events (id, type, received_at, order_id) values (?, ?, ?, ?) on conflict (id) do nothing returning id')
        .bind(p.stripeEvent.id, p.stripeEvent.type, now, p.orderId).first<{ id: string }>();
      if (!ev) return { result: 'duplicate_event' as const };
    }
    const ps = await db.prepare('insert into paid_sessions (session_id, order_id, via, at) values (?, ?, ?, ?) on conflict (session_id) do nothing returning session_id')
      .bind(p.sessionId, p.orderId, p.via, now).first<{ session_id: string }>();
    if (!ps) return { result: 'already' as const };
    const order = await db.prepare(`select ${ORDER_COLUMNS} from orders where id = ? for update`).bind(p.orderId).first<Order>();
    if (!order) throw new OrderNotFoundError(p.orderId);
    if (order.status !== 'pending_payment') {
      await db.prepare('delete from paid_sessions where session_id = ?').bind(p.sessionId).run();
      if (p.alertIfNotPending) {
        await enqueue(db, 'email', { template: 'other-paid-session', orderId: order.id, sessionId: p.sessionId }, { dedupeKey: `email:other-paid-session:${p.sessionId}` });
      }
      return { result: 'not_pending' as const, status: order.status };
    }
    await transition(db, order.id, 'paid', 'stripe');
    await db.prepare('update orders set stripe_payment_intent = ? where id = ?').bind(p.paymentIntent, order.id).run();
    const after = await transition(db, order.id, 'data_requested', 'system');
    await enqueue(db, 'holded-invoice', { orderId: order.id }, { dedupeKey: `invoice:${order.id}` });
    // Plan 3b (QB4, art. 8(7)(b)): a private person's confirmation with the consent to start and the withdrawal period goes now,
    // in this transaction, never waiting for the Holded invoice (email 3 repeats it with the invoice).
    if (order.userId && order.billingSnapshot.kind === 'private') {
      await enqueue(db, 'email', { template: 'order-received', orderId: order.id }, { dedupeKey: `email:order-received:${order.id}` });
    }
    // QA37: the account was deleted before the payment landed. The money was received, so the order is still paid; the
    // admin is told to refund it, and the client gets no email (there is no account to send it to).
    if (!order.userId) await enqueue(db, 'email', { template: 'paid-after-deletion', orderId: order.id }, { dedupeKey: `email:paid-after-deletion:${order.id}` });
    const lines = await orderLines(db, order.id);
    await recordEvent(env, {
      kind: 'paid', userId: order.userId, orderId: order.id,
      props: {
        orderId: order.id, lines: lines.length, ...sizeCounts(lines), netMinor: order.netMinor, currency: order.currency,
        guaranteeOffered: lines.some((l) => l.guaranteeOffered), via: p.via,
      },
    }, db);
    return { result: 'paid' as const, userId: order.userId, status: after.status };
  });
  if (r.result === 'paid') {
    if (r.userId) publish(r.userId, { type: 'order', orderId: p.orderId, status: r.status, change: 'status' });
    publishAdmin({ type: 'admin', change: 'order_paid', orderId: p.orderId });
  }
  return r.result;
}

/** An unpaid order is removed after this long (handler `remove-unpaid` in worker/lib/orderTimers.ts). */
export const UNPAID_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** An EU (not Spanish) business with a VAT number VIES has not answered for: such a row cannot be priced yet (QA44). */
const viesUnknown = (b: BillingRow): boolean =>
  b.kind === 'business' && !!b.vatId && b.viesValid === null && EU_27.has(b.country) && b.country !== 'ES';

/**
 * The VIES re-check shared by every order path (createOrder, quote acceptance; P43): an EU (not Spanish) account with a VAT
 * number VIES has not answered for (vies_valid null) is asked once, before the order's transaction, and the answer is stored on
 * the billing row with its time and consultation number. Returns the billing row as it stands afterwards (QuoteError 409
 * `billing_required` if it vanished). VIES still not answering: QuoteError 503 `vies_unavailable` and no order (QA44, terms §6).
 * C7 (plan 3b): the row is read again after the write; if it is still unknown (a save with another number landed in between,
 * so the answer was not written), the order is refused the same way rather than priced on a check that does not apply.
 */
export async function ensureVies(env: Env, userId: string, billing: BillingRow): Promise<BillingRow> {
  if (!viesUnknown(billing)) return billing;
  const r = await checkVies(env, billing.vatId!);
  // QA44 (terms §6): such a business with a valid number pays no Spanish VAT, so an order is never frozen on a check that
  // did not happen. Nothing is written and nothing is queued here (the billing save that left the number unchecked queued its
  // `vies-check` chain, worker/lib/viesJob.ts); the browser shows VIES_UNAVAILABLE.
  if (r.valid === null) throw new QuoteError(503, 'vies_unavailable');
  // Only if the number is still the one checked: a save in between keeps its own answer.
  const res = await env.DB.prepare(
    'update billing set vies_valid = ?, vies_checked_at = ?, vies_request_id = ? where user_id = ? and vat_id = ? and vies_valid is null',
  ).bind(r.valid, r.checkedAt, r.requestId, userId, billing.vatId).run();
  // The billing page shows the VAT line: tell it the row changed (no field, no value).
  if (res.meta.changes === 1) publish(userId, { type: 'billing', change: 'saved' });
  const again = await loadBilling(env.DB, userId);
  if (!again) throw new QuoteError(409, 'billing_required');
  if (viesUnknown(again)) throw new QuoteError(503, 'vies_unavailable');
  return again;
}

/**
 * Plan 3b: a private person orders only after asking us to start within the withdrawal period, with the wording of the current
 * WITHDRAWAL_CONSENT version (`given` must equal it; anything else, an older version included, is QuoteError 400
 * `withdrawal_consent_required`). Returns the version to store, or null for a business, whose field is ignored. Callers run it
 * before VIES and before pricing.
 */
export function withdrawalConsentFor(billing: Pick<BillingRow, 'kind'>, given: unknown): string | null {
  if (billing.kind !== 'private') return null;
  if (given !== WITHDRAWAL_CONSENT.version) throw new QuoteError(400, 'withdrawal_consent_required');
  return WITHDRAWAL_CONSENT.version;
}

/**
 * One priced line to freeze: a server quote line, or a custom one (no workflow, no guarantee). `delivery`: a custom line's days
 * (its quote's); left out, a fix line takes its size's days from the settings the order is created with.
 */
export type FrozenLine = Omit<ServerQuoteLine, 'workflowId' | 'size'> & {
  workflowId: string | null; kind?: 'fix' | 'custom'; size: ServerQuoteLine['size'] | 'custom'; delivery?: { min: number; max: number } | null;
};
export type FrozenQuote = Omit<ServerQuote, 'lines'> & { lines: FrozenLine[] };

/**
 * The one place an order is written (createOrder and quote acceptance): the order row with its totals and billing snapshot, its
 * lines, the first order_event and the unpaid-order timer, in the caller's transaction `db`. The caller publishes after commit.
 * `withdrawalConsentVersion` (from withdrawalConsentFor): when not null, the consent is stored with its version and the time now.
 * `settings` (the live settings the order was priced with): the terms frozen on the order (plan 4: the guarantee period, the
 * Terms version, the past-inputs range, and each fix line's delivery days; W4, T2-r2), so a later Save changes new orders only.
 * `seenTermsVersion`: the Terms version the client's page showed (checkTermsVersion, F-r2); checked first, in this transaction.
 */
export async function insertOrder(
  db: Db,
  o: {
    orderId: string; userId: string; currency: 'USD' | 'EUR' | 'GBP'; quote: FrozenQuote; billing: BillingRow; quoteId?: string | null;
    withdrawalConsentVersion: string | null; settings: Settings; seenTermsVersion: unknown;
  },
): Promise<void> {
  await checkTermsVersion(db, o.settings, o.seenTermsVersion);
  const { orderId, userId, quote: q } = o;
  const { currency: _currency, ...details } = o.billing;
  const snapshot: BillingSnapshot = { ...details, tax: q.tax };
  const now = Date.now();
  await db.prepare(
    `insert into orders (id, user_id, status, currency, subtotal_minor, net_minor, tax_kind, tax_rate_pct, tax_minor, total_minor,
       billing_snapshot, quote_id, accepted_terms_at, created_at, withdrawal_consent_at, withdrawal_consent_version,
       guarantee_days, terms_version, inputs_min, inputs_max)
     values (?, ?, 'pending_payment', ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(orderId, userId, o.currency, q.subtotalMinor, q.netMinor, q.tax.kind, q.tax.ratePct, q.taxMinor, q.totalMinor,
    JSON.stringify(snapshot), o.quoteId ?? null, now, now, o.withdrawalConsentVersion ? now : null, o.withdrawalConsentVersion,
    o.settings.guarantee.days, o.settings.termsVersion, o.settings.inputs.min, o.settings.inputs.max).run();
  for (const l of q.lines) {
    const delivery = l.delivery !== undefined ? l.delivery : l.size === 'custom' ? null : o.settings.delivery[l.size];
    await db.prepare(
      `insert into order_lines (order_id, workflow_id, kind, name, size, unit_minor, amount_minor, tax_minor, guarantee_min_minor,
         guarantee_offered, spend_basis, spend_monthly_minor, delivery_min, delivery_max)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(orderId, l.workflowId, l.kind ?? 'fix', l.name, l.size, l.unitMinor, l.amountMinor, l.taxMinor, l.guarantee.minMinor, l.guarantee.offered,
      l.guarantee.basis, l.guarantee.monthlyMinor, delivery?.min ?? null, delivery?.max ?? null).run();
  }
  await db.prepare("insert into order_events (order_id, at, actor, from_status, to_status) values (?, ?, 'client', null, 'pending_payment')").bind(orderId, now).run();
  await enqueue(db, 'order-timer', { action: 'remove-unpaid', orderId }, { runAt: now + UNPAID_TTL_MS, dedupeKey: `unpaid:${orderId}` });
}

/**
 * POST /api/orders: freezes the server quote as a `pending_payment` order with its lines, per-line tax, totals, tax treatment
 * and billing snapshot, and enqueues the unpaid-order timer (insertOrder). A private person's consent to start at once
 * (`withdrawalConsent`, plan 3b) is checked first, then the VIES re-check (ensureVies) runs before the quote (P43). Throws
 * QuoteError (400/404/409). Publishes the new order's id and status after commit.
 */
/**
 * `marketingOptOut`: the order dialog's "Don't email me tips and offers" box (plan 4); recorded in the order's transaction.
 * `termsVersion`: the Terms version the dialog showed (F-r2); another live version is QuoteError 409 `terms_changed`, no order.
 */
export async function createOrder(env: Env, userId: string, input: QuoteInput, withdrawalConsent?: unknown, marketingOptOut = false, termsVersion?: unknown): Promise<{ orderId: string }> {
  let billing = await loadBilling(env.DB, userId);
  if (!billing) throw new QuoteError(409, 'billing_required');
  refuseBlockedCountry(billing);
  withdrawalConsentFor(billing, withdrawalConsent);
  checkCurrency(input, billing);
  // Ownership and orderability first: a request that will be refused never reaches VIES.
  const rows = await orderableRows(env, userId, input.workflowIds);
  billing = await ensureVies(env, userId, billing);
  // The row frozen on the order is the one ensureVies returns (read again after a VIES check): its kind decides the consent.
  const withdrawalConsentVersion = withdrawalConsentFor(billing, withdrawalConsent);
  // One read of the live settings prices the order and gives the terms frozen on it.
  const settings = await currentSettings(env);
  const q = await quoteWith(env, userId, input, billing, rows, settings);
  const orderId = randomId();
  await env.DB.tx(async (db) => {
    await insertOrder(db, { orderId, userId, currency: input.currency, quote: q, billing: billing!, withdrawalConsentVersion, settings, seenTermsVersion: termsVersion });
    if (marketingOptOut) await optOut(db, userId, Date.now());
  });
  publish(userId, { type: 'order', orderId, status: 'pending_payment', change: 'status' });
  return { orderId };
}
