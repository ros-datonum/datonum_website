// Orders API (plan 3, Task 5), mounted behind requireFeature('orders'). Owner only; the browser never sends a price.
//   POST /api/orders/quote { workflowIds, currency, statedMonthlySpend? }               -> ServerQuote (never calls VIES)
//   POST /api/orders { workflowIds, currency, statedMonthlySpend?, acceptTerms: true } -> 201 { orderId } in pending_payment
// `currency` must be the billing row's (QA19). Any other body field (price, amount, guarantee…) is ignored.
// Errors: 400 bad_request | bad_currency | currency_mismatch | not_orderable |
// terms_required, 404 not_found (a workflow that is not the caller's), 409 billing_required, 413 too_large (over 16 KiB).
// Payment (Task 6):
//   POST /api/orders/:id/checkout                       -> { url } (Stripe Checkout; one open session per order, P4)
//   POST /api/orders/:id/confirm-payment { sessionId }  -> { status: 'paid' | 'pending' | 'not_paid' } (the return page, R25;
//        10 per order per hour; 400 session_mismatch when the session is not this order's current, matching payment)
//   GET  /api/orders                                    -> { orders: OrderDetail[] } (newest first; Task 8)
//   GET  /api/orders/:id                                -> OrderDetail (lines, events, visible files, due date)
// Payment errors: 404 not_found, 409 not_payable | already_paid | busy, 429 too_many, 502 stripe_unavailable, 503 unavailable.
// Delivery (Task 10):
//   POST /api/orders/:id/live                           -> { status: 'measuring', liveAt, measureUntil } ("It's live"; only from delivered, else
//        409 not_delivered; after 14 days from delivery it still goes live, with guarantee_void 'late_go_live' unless one is set)
import { Hono } from 'hono';
import type { AppEnv, Env } from '../env';
import { publish, publishAdmin } from '../lib/bus';
import { reserveKeySlot } from '../lib/codes';
import { fail, HttpError, json } from '../lib/http';
import { readLimited, recordEvent } from '../lib/facts';
import { enqueue } from '../lib/jobs';
import { loadMeasurement } from '../lib/orderEmails';
import { createOrder, loadOwnOrder, markPaid, orderLines, ORDER_COLUMNS, sizeCounts, transition, type Order, type OrderStatus } from '../lib/orders';
import { parseQuoteInput, serverQuote } from '../lib/pricing';
import { requireUser } from '../lib/session';
import { HoldedError, holdedFor } from '../lib/holded';
import { madridDate } from '../lib/workdays';
import { paymentIntentOf, retrieveSession, sessionMatches, startCheckout, stripeFor, type ConfirmStatus } from '../lib/stripe';
import type { InvoiceItem, OrderDetail } from '../../src/lib/orderView';

export const orders = new Hono<AppEnv>();

/** Bodies are a few ids and two numbers. */
const MAX_BODY = 16 * 1024;

const TOO_LARGE = Symbol('too_large');

/** The parsed body; `too_large` past MAX_BODY whatever Content-Length says (the read stops there); null when not JSON. */
async function body(req: Request): Promise<unknown> {
  const text = await readLimited(req, MAX_BODY);
  if (text === null) return TOO_LARGE;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// One request per change in the order dialog; QuoteError answers its own status through app.onError.
orders.post('/quote', requireUser(), async (c) => {
  const b = await body(c.req.raw);
  if (b === TOO_LARGE) return fail(c, 413, 'too_large');
  const input = parseQuoteInput(b);
  return json(c, await serverQuote(c.env, c.get('user')!.id, input));
});

orders.post('/', requireUser(), async (c) => {
  const b = await body(c.req.raw);
  if (b === TOO_LARGE) return fail(c, 413, 'too_large');
  if (!b || typeof b !== 'object' || (b as Record<string, unknown>).acceptTerms !== true) return fail(c, 400, 'terms_required');
  const input = parseQuoteInput(b);
  return json(c, await createOrder(c.env, c.get('user')!.id, input), 201);
});

orders.post('/:id/checkout', requireUser(), async (c) => {
  return json(c, await startCheckout(c.env, c.get('user')!.id, c.req.param('id')));
});

/** Confirm calls per order per hour (one per return; the rest are reloads). */
export const CONFIRM_LIMIT = 10;
const HOUR_MS = 3_600_000;
/** A Checkout Session id as Stripe issues them. */
const SESSION_ID = /^cs_[A-Za-z0-9_]{1,250}$/;

// One call per return from Stripe (success_url carries the session id). The session is read from Stripe here, never trusted
// from the browser; a paid, matching session runs the same markPaid as the webhook. No polling: a `pending` page waits for
// the order's stream event.
orders.post('/:id/confirm-payment', requireUser(), async (c) => {
  const orderId = c.req.param('id');
  const order = await loadOwnOrder(c.env, c.get('user')!.id, orderId);
  if (!order) return fail(c, 404, 'not_found');
  const b = await body(c.req.raw);
  if (b === TOO_LARGE) return fail(c, 413, 'too_large');
  const sessionId = b && typeof b === 'object' ? (b as Record<string, unknown>).sessionId : undefined;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return fail(c, 400, 'bad_request');
  stripeFor(c.env); // 503 before a slot is used
  const slot = await reserveKeySlot(c.env, `confirm:${orderId}`, CONFIRM_LIMIT, HOUR_MS);
  if (!slot.ok) {
    c.header('Retry-After', String(slot.retryAfter));
    return json(c, { error: 'too_many', retryAfter: slot.retryAfter }, 429);
  }
  const session = await retrieveSession(c.env, sessionId);
  if (!session || !sessionMatches(order, session)) return fail(c, 400, 'session_mismatch');
  let status: ConfirmStatus = 'not_paid';
  if (session.payment_status === 'paid') {
    const r = await markPaid(c.env, { orderId, sessionId: session.id, paymentIntent: paymentIntentOf(session), via: 'return' });
    // `not_pending`: this session paid an order that has moved on. Paid if the order is active (paid by an earlier
    // session); a cancelled or refunded order is not paid (the admin settles the money; Task 7 alerts on the webhook).
    const now = r === 'not_pending' ? (await loadOwnOrder(c.env, c.get('user')!.id, orderId))?.status : null;
    status = now === 'cancelled' || now === 'refunded' ? 'not_paid' : 'paid';
  } else if (session.status === 'open' && session.payment_status === 'unpaid') status = 'pending';
  return json(c, { status });
});


const DAY_MS = 86_400_000;
/** The measurement week: seven days from "It's live" (email 6: "the 7 days from today"). */
const MEASURE_MS = 7 * DAY_MS;
/** Past this long after delivery the guarantee no longer applies to an order put live (PF2). */
const GUARANTEE_GO_LIVE_MS = 14 * DAY_MS;

// "It's live" (board Portal-Delivery #1). One transaction: the order is locked, so a second click or a refund in between wins
// or loses cleanly; transition() writes the status, the order_event and (in onTransition) the spend-proof timer; the `live`
// funnel event and email 6 join it. The stream event goes out after commit.
orders.post('/:id/live', requireUser(), async (c) => {
  const user = c.get('user')!;
  const orderId = c.req.param('id');
  if (!(await loadOwnOrder(c.env, user.id, orderId))) return fail(c, 404, 'not_found');
  const r = await c.env.DB.tx(async (db) => {
    const o = await db.prepare(`select ${ORDER_COLUMNS} from orders where id = ? and user_id = ? for update`).bind(orderId, user.id).first<Order>();
    if (!o) return 'gone' as const;
    if (o.status !== 'delivered') return 'not_delivered' as const;
    const after = await transition(db, orderId, 'measuring', 'client');
    const liveAt = after.liveAt!;
    // More than 14 days since delivery (the locked row's delivered_at): still live, but the guarantee is void. A reason already
    // on the order stays.
    const late = o.deliveredAt !== null && liveAt - o.deliveredAt > GUARANTEE_GO_LIVE_MS;
    await db.prepare('update orders set measure_until = ?, guarantee_void = coalesce(guarantee_void, ?) where id = ?').bind(liveAt + MEASURE_MS, late ? 'late_go_live' : null, orderId).run();
    const lines = await orderLines(db, orderId);
    await recordEvent(c.env, {
      kind: 'live', userId: user.id, orderId,
      props: {
        orderId, lines: lines.length, ...sizeCounts(lines), netMinor: after.netMinor, currency: after.currency, discountPct: after.discountPct,
        guaranteeOffered: lines.some((l) => l.guaranteeOffered),
      },
    }, db);
    await enqueue(db, 'email', { template: 'order-live', orderId }, { dedupeKey: `email:order-live:${orderId}` });
    return { status: 'measuring' as OrderStatus, liveAt, measureUntil: liveAt + MEASURE_MS };
  });
  if (r === 'gone') return fail(c, 404, 'not_found');
  if (r === 'not_delivered') return fail(c, 409, 'not_delivered');
  publish(user.id, { type: 'order', orderId, status: r.status, change: 'status' });
  publishAdmin({ type: 'admin', change: 'order', orderId });
  return json(c, r);
});

// Every order of the account with its details, newest first: the Orders page renders from this one read (Task 8).
orders.get('/', requireUser(), async (c) => {
  const userId = c.get('user')!.id;
  const ids = (await c.env.DB.prepare('select id from orders where user_id = ? order by created_at desc, number desc').bind(userId).all<{ id: string }>()).results;
  const list: OrderDetail[] = [];
  for (const { id } of ids) {
    const d = await orderDetail(c.env, userId, id);
    if (d) list.push(d);
  }
  return json(c, { orders: list });
});

orders.get('/:id', requireUser(), async (c) => {
  const detail = await orderDetail(c.env, c.get('user')!.id, c.req.param('id'));
  return detail ? json(c, detail) : fail(c, 404, 'not_found');
});

/**
 * The owner's view of one order. Internal fields (Stripe and Holded ids, the admin note, attempt counters) stay out. Files:
 * the client's own (`input`, `spend_proof`) always, deliverables (`fixed`, `report`) only once delivered, removed ones
 * never (P24).
 */
async function orderDetail(env: Env, userId: string, orderId: string): Promise<OrderDetail | null> {
  const o = await loadOwnOrder(env, userId, orderId);
  if (!o) return null;
  const lines = await orderLines(env.DB, o.id);
  const events = (await env.DB.prepare('select at, from_status as "from", to_status as "to" from order_events where order_id = ? order by at, id')
    .bind(o.id).all<OrderDetail['events'][number]>()).results;
  const files = (await env.DB.prepare(
    `select id, kind, name, size, items, created_at as "createdAt" from order_files
     where order_id = ? and deleted_at is null and (kind in ('input', 'spend_proof') or ?) order by created_at, id`,
  ).bind(o.id, o.deliveredAt !== null).all<OrderDetail['files'][number]>()).results;
  // The measurement shows once the order is done (never a half-measured one); an order closed without one has none.
  const m = o.status === 'done' ? await loadMeasurement(env, o.id) : null;
  return {
    id: o.id, number: o.number, status: o.status, currency: o.currency, invoiceIssued: o.holdedInvoiceNumber !== null,
    subtotalMinor: o.subtotalMinor, discountPct: o.discountPct, netMinor: o.netMinor, taxKind: o.taxKind, taxRatePct: o.taxRatePct, taxMinor: o.taxMinor, totalMinor: o.totalMinor,
    companyName: o.billingSnapshot.companyName, billingEmail: o.billingSnapshot.billingEmail,
    createdAt: o.createdAt, paidAt: o.paidAt, inputsRequestedAt: o.inputsRequestedAt, inputsReceivedAt: o.inputsReceivedAt, dueDate: o.dueDate,
    deliveredAt: o.deliveredAt, liveAt: o.liveAt, measureUntil: o.measureUntil, doneAt: o.doneAt, refundedAt: o.refundedAt, cancelledAt: o.cancelledAt,
    lines: lines.map((l) => ({
      id: l.id, workflowId: l.workflowId, kind: l.kind, name: l.name, size: l.size, unitMinor: l.unitMinor, discountPct: l.discountPct, amountMinor: l.amountMinor, taxMinor: l.taxMinor,
      guarantee: { offered: l.guaranteeOffered, minMinor: l.guaranteeMinMinor, basis: l.spendBasis, monthlyMinor: l.spendMonthlyMinor },
    })),
    events,
    files,
    testedOn: o.deliveredAt !== null ? o.testedOn : null,
    result: m && m.weeks.length ? m : null,
  };
}

/* ---------- invoices (Task 8): GET /api/invoices, GET /api/invoices/:orderId/pdf ---------- */

// Mounted at /api/invoices behind requireFeature('orders'). Holded is the store (R16): the PDF is fetched on demand.
export const invoices = new Hono<AppEnv>();

const INVOICE_UNAVAILABLE = 'We couldn’t load the invoice. Try again in a minute.';

/** The account's issued invoices, newest first: the invoice number, its (Madrid) date and the order's amounts. */
invoices.get('/', requireUser(), async (c) => {
  const rows = (await c.env.DB.prepare(
    `select id as "orderId", number as "orderNumber", holded_invoice_number as "invoiceNumber", paid_at as "paidAt", total_minor as "totalMinor",
       net_minor as "netMinor", currency, status
     from orders where user_id = ? and holded_invoice_number is not null and paid_at is not null order by paid_at desc, number desc`,
  ).bind(c.get('user')!.id).all<{ orderId: string; orderNumber: number; invoiceNumber: string; paidAt: number; totalMinor: number; netMinor: number; currency: InvoiceItem['currency']; status: InvoiceItem['status'] }>()).results;
  const out: InvoiceItem[] = [];
  for (const r of rows) {
    const lines = (await orderLines(c.env.DB, r.orderId)).map((l) => l.name);
    out.push({
      number: r.invoiceNumber, date: madridDate(r.paidAt), totalMinor: r.totalMinor, netMinor: r.netMinor, currency: r.currency, orderId: r.orderId,
      orderNumber: r.orderNumber, lines, status: r.status,
    });
  }
  return json(c, { invoices: out });
});

/** A file-name-safe invoice number. */
const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60);

invoices.get('/:orderId/pdf', requireUser(), async (c) => {
  const order = await loadOwnOrder(c.env, c.get('user')!.id, c.req.param('orderId'));
  if (!order || !order.holdedInvoiceId || !order.holdedInvoiceNumber) return fail(c, 404, 'not_found');
  let pdf: Uint8Array;
  try {
    pdf = await holdedFor(c.env).pdf('invoice', order.holdedInvoiceId);
  } catch (err) {
    if (err instanceof HoldedError) console.error(`holded invoice pdf failed (${err.status}) for order ${order.id}`);
    else if (!(err instanceof HttpError)) throw err;
    return fail(c, 503, 'unavailable', INVOICE_UNAVAILABLE);
  }
  return new Response(pdf as Uint8Array<ArrayBuffer>, {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="invoice-${safeName(order.holdedInvoiceNumber)}.pdf"`,
      'x-content-type-options': 'nosniff',
    },
  });
});
