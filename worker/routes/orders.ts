// Orders API (plan 3, Task 5), mounted behind requireFeature('orders'). Owner only; the browser never sends a price.
//   POST /api/orders/quote { workflowIds, currency, statedMonthlySpend? }               -> ServerQuote (never calls VIES)
//   POST /api/orders { workflowIds, currency, statedMonthlySpend?, acceptTerms: true, withdrawalConsent?, marketingOptOut?, termsVersion? } -> 201 { orderId } in pending_payment
//        (plan 3b: a private person's billing row needs withdrawalConsent = WITHDRAWAL_CONSENT.version, checked before VIES and
//        the quote, and stored on the order; a business's is ignored. Plan 4, F-r2: termsVersion is the site build's
//        SITE_SETTINGS.termsVersion; 409 terms_changed when it is not the live one, worker/lib/settings.ts checkTermsVersion)
// `currency` must be the billing row's (QA19). Any other body field (price, amount, guarantee…) is ignored.
// Errors: 400 bad_request | bad_currency | currency_mismatch | not_orderable |
// terms_required | withdrawal_consent_required | country_not_served (a billing country we do not sell to, src/lib/countries.ts), 404 not_found (a workflow that is not the caller's), 409 billing_required | terms_changed, 413 too_large (over 16 KiB),
// 429 too_many (per account: QUOTES_PER_HOUR quotes, ORDERS_PER_HOUR orders), 503 vies_unavailable (QA44: an EU business
// outside Spain with a VAT number VIES has not answered for, and VIES still does not answer: no order is made).
// Payment (Task 6):
//   POST /api/orders/:id/checkout                       -> { url } (Stripe Checkout; one open session per order, P4)
//   POST /api/orders/:id/confirm-payment { sessionId }  -> { status: 'paid' | 'pending' | 'not_paid' | 'cancelled' | 'refunded' } (the return page, R25;
//        10 per order per hour; 400 session_mismatch when the session is not this order's current, matching payment)
//   GET  /api/orders                                    -> { orders: OrderDetail[], quotes: QuoteItem[], buyer: BuyerKind | null, email } (orders newest
//        first, Task 8; the open custom quotes, Task 13, each with grossMinor and vatPct for the billing row now, QB16; the billing
//        row's kind now, null without one, and the account email, plan 3b)
//   GET  /api/orders/:id                                -> OrderDetail (lines, events, visible files, due date)
// Payment errors: 400 country_not_served, 404 not_found, 409 not_payable | already_paid | busy, 429 too_many, 502 stripe_unavailable, 503 unavailable.
// Delivery (Task 10):
//   POST /api/orders/:id/live                           -> { status: 'measuring', liveAt, measureUntil } ("It's live"; only from delivered, else
//        409 not_delivered; after goLiveDeadline (the end of the Madrid day 14 days after delivery, QB8) and before the never-live
//        close has run it still goes live, with guarantee_void 'late_go_live' unless one is set)
// Claims and cancelling (Task 11):
//   POST /api/orders/:id/claim { message? }             -> { claimId } (the payback guarantee, terms §9: claimEligibility re-run
//        here, 409 { error: 'not_eligible', reasons }; one open claim per order, 409 claim_open; message ≤ 2,000 characters)
//   POST /api/orders/:id/cancel                         -> { status: 'cancelled', refundId } (terms §10: only paid or data_requested
//        with no input, else 409 inputs_received | not_cancellable; the order, its refund row and the refund job in one transaction)
// Withdrawal by a private person (plan 3b, Task 6; worker/lib/withdrawal.ts):
//   POST /api/orders/:id/withdraw                       -> { status: 'cancelled', refundId: string | null } (no body; a private order
//        paid, data_requested or in_progress until the end of its last withdrawal day, else 409 not_withdrawable; 404 not_found)
import { Hono, type Context } from 'hono';
import type { AppEnv, Env } from '../env';
import { publish, publishAdmin } from '../lib/bus';
import { reserveKeySlot } from '../lib/codes';
import { fail, HttpError, json } from '../lib/http';
import { recordEvent } from '../lib/facts';
import { readJsonBody, TOO_LARGE } from '../lib/jsonBody';
import { enqueue } from '../lib/jobs';
import { loadMeasurement } from '../lib/orderEmails';
import { createOrder, lineDelivery, loadOwnOrder, markPaid, orderInputs, orderLines, ORDER_COLUMNS, sizeCounts, transition, type Order, type OrderStatus } from '../lib/orders';
import { loadBilling, parseQuoteInput, serverQuote } from '../lib/pricing';
import { currentSettings } from '../lib/settings';
import { requireUser } from '../lib/session';
import { HoldedError, holdedFor } from '../lib/holded';
import { madridDate } from '../lib/workdays';
import { paymentIntentOf, retrieveSession, sessionMatches, startCheckout, stripeFor, type ConfirmStatus } from '../lib/stripe';
import { claimFacts, claimWindow, refundedSoFar, refundRest } from '../lib/refund';
import { withdrawOrder } from '../lib/withdrawal';
import { upsertOutcome } from '../lib/outcomes';
import { randomId } from '../lib/ids';
import { QUOTE_COLUMNS, quoteExpired, quoteGross, type QuoteRow } from '../lib/quotes';
import { CANCEL_STATUSES, MAX_CLAIM_MESSAGE, buyerName, claimEligibility, goLiveDeadline, savingView, type InvoiceItem, type OrderDetail, type QuoteItem } from '../../src/lib/orderView';

export const orders = new Hono<AppEnv>();

/** Bodies are a few ids and two numbers. */
const MAX_BODY = 16 * 1024;

const HOUR_MS = 3_600_000;

/** The parsed body (readJsonBody, at most MAX_BODY bytes): TOO_LARGE past it, null when empty or not JSON. */
const body = (req: Request): Promise<unknown> => readJsonBody(req, MAX_BODY);

/** Quote previews per account per hour (one per change in the order dialog). */
export const QUOTES_PER_HOUR = 300;
/** Orders created per account per hour. */
export const ORDERS_PER_HOUR = 30;

/** One slot of the account's `scope` limit; a full window answers 429 too_many with Retry-After (the shape every limit uses). */
async function limited(c: Context<AppEnv>, scope: string, limit: number): Promise<Response | null> {
  const slot = await reserveKeySlot(c.env, `${scope}:${c.get('user')!.id}`, limit, HOUR_MS);
  if (slot.ok) return null;
  c.header('Retry-After', String(slot.retryAfter));
  return json(c, { error: 'too_many', retryAfter: slot.retryAfter }, 429);
}

// One request per change in the order dialog; QuoteError answers its own status through app.onError.
orders.post('/quote', requireUser(), async (c) => {
  const b = await body(c.req.raw);
  if (b === TOO_LARGE) return fail(c, 413, 'too_large');
  const input = parseQuoteInput(b, (await currentSettings(c.env)).prices);
  const refused = await limited(c, 'quote', QUOTES_PER_HOUR);
  if (refused) return refused;
  return json(c, await serverQuote(c.env, c.get('user')!.id, input));
});

orders.post('/', requireUser(), async (c) => {
  const b = await body(c.req.raw);
  if (b === TOO_LARGE) return fail(c, 413, 'too_large');
  if (!b || typeof b !== 'object' || (b as Record<string, unknown>).acceptTerms !== true) return fail(c, 400, 'terms_required');
  const input = parseQuoteInput(b, (await currentSettings(c.env)).prices);
  const refused = await limited(c, 'order', ORDERS_PER_HOUR);
  if (refused) return refused;
  // `marketingOptOut`: the order dialog's "Don't email me tips and offers" (plan 4, Task 11); a client may otherwise get
  // marketing email (LSSI 21.2). Recorded in the order's transaction.
  const r = b as Record<string, unknown>;
  return json(c, await createOrder(c.env, c.get('user')!.id, input, r.withdrawalConsent, r.marketingOptOut === true, r.termsVersion), 201);
});

orders.post('/:id/checkout', requireUser(), async (c) => {
  return json(c, await startCheckout(c.env, c.get('user')!.id, c.req.param('id')));
});

/** Confirm calls per order per hour (one per return; the rest are reloads). */
export const CONFIRM_LIMIT = 10;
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
    // `already` (recorded before: the webhook or an earlier return) and `not_pending` (this session paid an order that has
    // moved on): the order's real state now. A paid order cancelled or refunded since says so (Task 11), never "paid";
    // anything active is paid.
    const now = r === 'paid' ? null : (await loadOwnOrder(c.env, c.get('user')!.id, orderId))?.status;
    status = now === 'cancelled' ? 'cancelled' : now === 'refunded' ? 'refunded' : 'paid';
  } else if (session.status === 'open' && session.payment_status === 'unpaid') status = 'pending';
  return json(c, { status });
});


const DAY_MS = 86_400_000;
/** The measurement week: seven days from "It's live" (email 6: "the 7 days from today"). */
const MEASURE_MS = 7 * DAY_MS;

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
    // Past goLiveDeadline (the end of the Madrid day 14 days after the locked row's delivered_at, QB8; the day the card and the
    // reminder name): still live, but the guarantee is void. A reason already on the order stays.
    const late = o.deliveredAt !== null && liveAt > goLiveDeadline(o.deliveredAt);
    await db.prepare('update orders set measure_until = ?, guarantee_void = coalesce(guarantee_void, ?) where id = ?').bind(liveAt + MEASURE_MS, late ? 'late_go_live' : null, orderId).run();
    const lines = await orderLines(db, orderId);
    await recordEvent(c.env, {
      kind: 'live', userId: user.id, orderId,
      props: {
        orderId, lines: lines.length, ...sizeCounts(lines), netMinor: after.netMinor, currency: after.currency,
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

/* ---------- the guarantee claim and cancelling before inputs (Task 11) ---------- */

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// The payback guarantee claim (board Portal-Delivery #3). The page decides whether to show the panel; this route decides
// again from the database (P29), with the order locked so two requests cannot both file one.
orders.post('/:id/claim', requireUser(), async (c) => {
  const user = c.get('user')!;
  const orderId = c.req.param('id');
  if (!(await loadOwnOrder(c.env, user.id, orderId))) return fail(c, 404, 'not_found');
  const b = await body(c.req.raw);
  if (b === TOO_LARGE) return fail(c, 413, 'too_large');
  if (!isRecord(b)) return fail(c, 400, 'bad_request');
  if (b.message !== undefined && b.message !== null && (typeof b.message !== 'string' || b.message.length > MAX_CLAIM_MESSAGE)) return fail(c, 400, 'bad_request');
  const message = typeof b.message === 'string' && b.message.trim() ? b.message.trim() : null;
  const r = await c.env.DB.tx(async (db) => {
    const o = await db.prepare(`select ${ORDER_COLUMNS} from orders where id = ? and user_id = ? for update`).bind(orderId, user.id).first<Order>();
    if (!o) return 'gone' as const;
    if (await db.prepare("select 1 as x from claims where order_id = ? and status = 'open'").bind(orderId).first<{ x: number }>()) return 'open' as const;
    const lines = await orderLines(db, orderId);
    // The measurement, its weeks and any guarantee refund already made (QA36), read in this transaction.
    const check = claimEligibility({ ...o, ...(await claimFacts(db, o)) }, lines, Date.now());
    if (!check.eligible) return { reasons: check.reasons };
    const claimId = randomId();
    await db.prepare("insert into claims (id, order_id, at, message, status) values (?, ?, ?, ?, 'open')").bind(claimId, orderId, Date.now(), message).run();
    await enqueue(db, 'email', { template: 'claim-filed', claimId, orderId }, { dedupeKey: `email:claim:${claimId}` });
    await recordEvent(c.env, {
      kind: 'claim_filed', userId: user.id, orderId,
      props: {
        orderId, lines: lines.length, ...sizeCounts(lines), netMinor: o.netMinor, currency: o.currency,
        guaranteeOffered: lines.some((l) => l.guaranteeOffered),
      },
    }, db);
    return { claimId, status: o.status };
  });
  if (r === 'gone') return fail(c, 404, 'not_found');
  if (r === 'open') return fail(c, 409, 'claim_open');
  if ('reasons' in r) return json(c, { error: 'not_eligible', reasons: r.reasons }, 409);
  publish(user.id, { type: 'order', orderId, status: r.status, change: 'claim' });
  publishAdmin({ type: 'admin', change: 'claim_filed', orderId });
  await upsertOutcome(c.env, orderId, { claimed: true });
  return json(c, { claimId: r.claimId });
});

// Cancelling before inputs (terms §10, P14): one transaction with the order locked, so an input upload in between (Task 8
// locks the same row) either lands first (409 here) or finds the order cancelled (409 there). The refund is the rest of the
// total, VAT included: the whole total unless the admin already refunded part of it.
orders.post('/:id/cancel', requireUser(), async (c) => {
  const user = c.get('user')!;
  const orderId = c.req.param('id');
  if (!(await loadOwnOrder(c.env, user.id, orderId))) return fail(c, 404, 'not_found');
  const r = await c.env.DB.tx(async (db) => {
    const o = await db.prepare(`select ${ORDER_COLUMNS} from orders where id = ? and user_id = ? for update`).bind(orderId, user.id).first<Order>();
    if (!o) return 'gone' as const;
    if (!CANCEL_STATUSES.includes(o.status)) return 'not_cancellable' as const;
    const input = await db.prepare("select 1 as x from order_files where order_id = ? and kind = 'input' limit 1").bind(orderId).first<{ x: number }>();
    if (o.inputsReceivedAt !== null || input) return 'inputs_received' as const;
    await transition(db, orderId, 'cancelled', 'client');
    // QB15: a failed refund holding a credit note is refunded again with that credit note; the rest gets its own.
    const { refundId } = await refundRest(db, o, 'cancelled');
    return { refundId };
  });
  if (r === 'gone') return fail(c, 404, 'not_found');
  if (r === 'not_cancellable' || r === 'inputs_received') return fail(c, 409, r);
  publish(user.id, { type: 'order', orderId, status: 'cancelled', change: 'status' });
  publishAdmin({ type: 'admin', change: 'order', orderId });
  return json(c, { status: 'cancelled', refundId: r.refundId });
});

// "Withdraw from contract" (art. 11a CRD): the confirm step on the card shows the name and the email this uses; no body.
orders.post('/:id/withdraw', requireUser(), async (c) => {
  return json(c, await withdrawOrder(c.env, c.get('user')!.id, c.req.param('id')));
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
  // The open quotes (Task 13): an accepted quote is the order above. `expired` is judged now, on the Madrid day (P44).
  // QB16: each quote's gross for the billing row now (null without one); the card shows it to an individual.
  const billing = await loadBilling(c.env.DB, userId);
  const open = (await c.env.DB.prepare(`select ${QUOTE_COLUMNS} from quotes where user_id = ? and accepted_order_id is null order by created_at desc, id`).bind(userId).all<QuoteRow>()).results;
  const quotes: QuoteItem[] = open.map((q) => {
    const gross = quoteGross(billing, q.amountMinor);
    return {
      id: q.id, title: q.title, workflows: q.workflows, aiNodes: q.aiNodes, amountMinor: q.amountMinor, currency: q.currency, deliveryDays: q.deliveryDays,
      validUntil: q.validUntil, expired: quoteExpired(q), grossMinor: gross?.grossMinor ?? null, vatPct: gross?.vatPct ?? null,
    };
  });
  // The buyer kind of the billing row now (plan 3b): the quote row asks a private person for the consent to start at once.
  const buyer = billing?.kind ?? null;
  // The account's email (plan 3b, Task 6): the withdraw confirm step says where the acknowledgement goes.
  return json(c, { orders: list, quotes, buyer, email: c.get('user')!.email });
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
  // Lines whose workflow was synced from the connected n8n instance (Task 15, QA41): the inputs dialog offers "Pick from
  // n8n" for them. A workflow from another instance is not linked.
  const wfIds = lines.map((l) => l.workflowId).filter((x): x is string => !!x);
  const origin = wfIds.length
    ? (await env.DB.prepare('select base_url as u from n8n_connections where user_id = ? and key_sealed is not null and disconnect_requested_at is null').bind(userId).first<{ u: string }>())?.u ?? null
    : null;
  const synced = new Set(origin
    ? (await env.DB.prepare(`select id from workflows where user_id = ? and n8n_id is not null and n8n_origin = ? and id in (${wfIds.map(() => '?').join(', ')})`)
      .bind(userId, origin, ...wfIds).all<{ id: string }>()).results.map((r) => r.id)
    : []);
  const events = (await env.DB.prepare('select at, from_status as "from", to_status as "to" from order_events where order_id = ? order by at, id')
    .bind(o.id).all<OrderDetail['events'][number]>()).results;
  const files = (await env.DB.prepare(
    `select id, kind, name, size, items, created_at as "createdAt" from order_files
     where order_id = ? and deleted_at is null and (kind in ('input', 'spend_proof') or ?) order by created_at, id`,
  ).bind(o.id, o.deliveredAt !== null).all<OrderDetail['files'][number]>()).results;
  // The measurement shows once the order is done (never a half-measured one); an order closed without one has none. The
  // §9 sum so far is there while measuring or done, for the claim panel (Task 11).
  const m = o.status === 'done' || o.status === 'measuring' ? await loadMeasurement(env, o.id) : null;
  const facts = await claimFacts(env.DB, o);
  // Lines and orders from before the terms were frozen (T2-r2) read the live settings for their delivery days and inputs.
  const settings = await currentSettings(env);
  const claim = await env.DB.prepare('select status, at from claims where order_id = ? order by at desc, id limit 1').bind(o.id).first<NonNullable<OrderDetail['claim']>>();
  return {
    id: o.id, number: o.number, status: o.status, currency: o.currency, invoiceIssued: o.holdedInvoiceNumber !== null,
    subtotalMinor: o.subtotalMinor, netMinor: o.netMinor, taxKind: o.taxKind, taxRatePct: o.taxRatePct, taxMinor: o.taxMinor, totalMinor: o.totalMinor,
    buyerKind: o.billingSnapshot.kind === 'private' ? 'private' : 'business', buyerName: buyerName(o.billingSnapshot), billingEmail: o.billingSnapshot.billingEmail,
    createdAt: o.createdAt, paidAt: o.paidAt, inputsRequestedAt: o.inputsRequestedAt, inputsReceivedAt: o.inputsReceivedAt, dueDate: o.dueDate,
    deliveredAt: o.deliveredAt, liveAt: o.liveAt, measureUntil: o.measureUntil, doneAt: o.doneAt, refundedAt: o.refundedAt, cancelledAt: o.cancelledAt,
    withdrawnAt: o.withdrawnAt,
    lines: lines.map((l) => ({
      id: l.id, workflowId: l.workflowId, kind: l.kind, name: l.name, size: l.size, unitMinor: l.unitMinor, amountMinor: l.amountMinor, taxMinor: l.taxMinor,
      guarantee: { offered: l.guaranteeOffered, minMinor: l.guaranteeMinMinor, basis: l.spendBasis, monthlyMinor: l.spendMonthlyMinor },
      delivery: lineDelivery(l, settings),
      n8n: l.workflowId !== null && synced.has(l.workflowId),
    })),
    events,
    files,
    testedOn: o.deliveredAt !== null ? o.testedOn : null,
    result: o.status === 'done' && m && m.weeks.length ? m : null,
    guaranteeVoid: o.guaranteeVoid, spendProofChecked: o.spendProofChecked, spendProofMonthlyMinor: o.spendProofMonthlyMinor,
    // The §9 sum over the weeks that cover the guarantee period (13 for 90 days), as the server's claim check counts it.
    savedMinor: m && m.weeks.length ? savingView(claimWindow(m, o)!, o.netMinor).savedMinor : null,
    measuredWeeks: m ? m.weeks.length : 0,
    guaranteeRefunded: facts.guaranteeRefunded,
    refundedMinor: await refundedSoFar(env.DB, o.id),
    claim: claim ?? null,
    guaranteeDays: o.guaranteeDays,
    termsVersion: o.termsVersion,
    inputs: orderInputs(o, settings),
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
