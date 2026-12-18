// Pure view logic for orders (plan 3): the order dialog (board Portal-Dialogs #2) now; the orders page and the saving view
// join it in Tasks 8 and 10. No DOM, no import.meta, never config/features or portalView (P10): the API may import it.
// Every order amount goes through formatMinor (P23); "[n]" comes from the delivery settings and "[Exact terms to confirm]" from
// the guarantee copy in quoteView.ts. Delivery days, the past-inputs range and the upload cap come from the settings passed in
// (plan 4): the API passes currentSettings(env), the browser the build's settings.
import { REFUND_DAYS } from '../config/refunds';
import { hotspotLabel } from './scanView';
import { formatMinor, formatPrice, guaranteeCopy, guaranteeIfLine, type Size } from './quoteView';
import { rangeText, type PublicSettings } from './settings';
import type { Currency } from './scanner/summary';

export type TaxKind = 'not-subject' | 'reverse-charge' | 'spanish-vat';

/** Who buys (plan 3b): a business, or a private person (client copy says "individual"). */
export type BuyerKind = 'business' | 'private';

/** The name an invoice and the order views carry: the company for a business, the full name for a private person. A billing
 * snapshot without `kind` is a business. */
export function buyerName(s: { kind?: BuyerKind; companyName: string | null; fullName: string | null }): string {
  return (s.kind === 'private' ? s.fullName : s.companyName) ?? '';
}

/** The withdrawal period of a private person (plan 3b, terms): this many calendar days from payment. */
export const WITHDRAWAL_DAYS = 14;

/**
 * What a private person agrees to when they ask us to start within the withdrawal period. The order stores `version` with the
 * time it was given (`orders.withdrawal_consent_version`, `withdrawal_consent_at`): a change to `text` needs a new `version`
 * (tests/unit/orderView.test.ts pins the pair).
 */
export const WITHDRAWAL_CONSENT = {
  version: '2026-12-13',
  text: 'Please start the work now. I understand I lose my right to withdraw once you deliver the fixed workflow. If I withdraw before then, I pay for the work done up to that point.',
} as const;

/** The last day (Madrid, YYYY-MM-DD) a private person can withdraw: WITHDRAWAL_DAYS calendar days after the payment's Madrid day. */
export function withdrawalEndDate(paidAt: number): string {
  return addDays(madridIso(paidAt), WITHDRAWAL_DAYS);
}

/** The calendar date `n` days after `iso` (YYYY-MM-DD). */
function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + n)).toISOString().slice(0, 10);
}

/** The Madrid UTC offset at the instant `ms`, in ms (+1 h in winter, +2 h in summer). */
function madridOffsetMs(ms: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Madrid', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(ms));
  const n = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second')) - Math.floor(ms / 1000) * 1000;
}

/** The first instant (epoch ms) of the Madrid day `iso` (YYYY-MM-DD). Madrid changes its clock at 02:00/03:00, never at midnight. */
function madridDayStart(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  const wall = Date.UTC(y!, m! - 1, d!);
  return wall - madridOffsetMs(wall - madridOffsetMs(wall));
}

/** The last instant (epoch ms) of the Madrid day `iso` (YYYY-MM-DD): one ms before the next Madrid day starts. */
export function madridDayEnd(iso: string): number {
  return madridDayStart(addDays(iso, 1)) - 1;
}

/** Statuses a private person can withdraw from (plan 3b, Task 6): paid and not yet delivered. Delivery ends the right. */
export const WITHDRAW_STATUSES: readonly OrderStatusName[] = ['paid', 'data_requested', 'in_progress'];

/**
 * The last instant (epoch ms) a private person can withdraw from the order: the end of the Madrid day withdrawalEndDate() gives,
 * the day email 3 and the order-received email name. Null when the order is a business's, is not in WITHDRAW_STATUSES, has no
 * payment or was withdrawn already. The server (worker/lib/withdrawal.ts) and the card both judge `now > until` against it.
 */
export function withdrawUntil(o: Pick<OrderDetail, 'buyerKind' | 'status' | 'paidAt' | 'withdrawnAt'>): number | null {
  if (o.buyerKind !== 'private' || !WITHDRAW_STATUSES.includes(o.status) || o.paidAt === null || o.withdrawnAt !== null) return null;
  return madridDayEnd(withdrawalEndDate(o.paidAt));
}

export type SpendBasis = 'estimate' | 'n8n' | 'stated';

/** One priced line of `serverQuote()` (worker/lib/pricing.ts), in minor units of the order's currency. */
export type ServerQuoteLine = {
  workflowId: string; name: string; size: Size; unitMinor: number; amountMinor: number; taxMinor: number;
  guarantee: { minMinor: number | null; offered: boolean; basis: SpendBasis | null; monthlyMinor: number | null };
};
/** What POST /api/orders/quote returns; the order frozen by POST /api/orders carries the same numbers. */
export type ServerQuote = {
  lines: ServerQuoteLine[]; subtotalMinor: number; netMinor: number;
  tax: { kind: TaxKind; ratePct: 0 | 21; note: string | null }; taxMinor: number; totalMinor: number;
};

/** Board Portal-Dialogs #2, verbatim where the board has the words. */
export const ORDER_COPY = {
  sub: 'We fix a copy of each workflow, test it on your past inputs, and check the saving on your invoice.',
  total: 'Total, one-time',
  nextTitle: 'What happens next',
  terms: { before: 'I agree to the ', terms: 'Terms', mid: ' and the ', dpa: 'Data Processing Agreement', after: '.' },
  /** An individual agrees to the Terms only (no DPA: they have no personal-data processor role for a business). */
  termsPrivate: 'I agree to the Terms.',
  /** Plan 4 (humanized): one unticked box next to the terms; ticked, the order opts the account out of marketing email. */
  marketingOptOut: "Don't email me tips and offers.",
  edit: 'Edit',
  cancel: 'Cancel',
  cont: 'Continue to payment',
  close: 'Close',
  /** Not on the board: the stated-spend field (the guarantee's `stated` basis). */
  spendLabel: 'Your monthly model spend',
  spendHint: 'Use the figure from your model provider’s invoice. The payback guarantee depends on it.',
  loading: 'Pricing your order.',
  creating: 'Creating your order.',
  retry: 'Try again',
  addBilling: 'Add billing details',
} as const;

/** Largest stated monthly spend, in major units; the API refuses more (worker/lib/pricing.ts). */
export const MAX_STATED_SPEND = 10_000_000;

/** The stated-spend field: "1,200" or "1 200" → 1200; empty → undefined (none stated); anything else, or over the cap → null. */
export function parseSpend(text: string): number | undefined | null {
  const t = text.replace(/[\s,]/g, '');
  if (!t) return undefined;
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(t)) return null;
  const n = Number(t);
  return n <= MAX_STATED_SPEND ? n : null;
}

/** "Order fix" for one workflow (the report's button), "Order 2 fixes" for more (the board). */
export const orderTitle = (n: number): string => (n === 1 ? 'Order fix' : `Order ${n} fixes`);

/** "5" or "5–21": the range over several delivery ranges (the shortest minimum to the longest maximum). */
export function deliveryRangeText(ranges: readonly { min: number; max: number }[]): string {
  return rangeText({ min: Math.min(...ranges.map((r) => r.min)), max: Math.max(...ranges.map((r) => r.max)) });
}

/** "[n]" in "You get each fixed copy in [n] working days": one size's days, or the range over the sizes ordered. */
export function deliveryDaysText(sizes: readonly Size[], s: Pick<PublicSettings, 'delivery'>): string {
  return deliveryRangeText(sizes.map((x) => s.delivery[x]));
}

/** What the opener knows about each workflow (the portal row or the report's detail). */
export type DialogRow = { id: string; name: string; nodes: number; hotspots: number };
/** The saved billing details the dialog needs. The order is priced in their currency (QA19). */
export type DialogBilling = {
  kind: BuyerKind; name: string; country: string; vatId: string | null; viesValid: boolean | null;
};

export interface OrderDialogView {
  title: string;
  sub: string;
  lines: { workflowId: string; name: string; size: Size; meta: string; amount: string; guarantee: { offered: boolean; text: string } | null }[];
  vat: { label: string; value: string } | null;
  total: { label: string; sub: string; value: string };
  /** Small print under the total: the invoice's VAT note, or why VAT applies when VIES could not answer. */
  taxNote: string | null;
  next: { title: string; steps: string[] };
  /** The guarantee promise, shown when at least one line carries it. */
  refund: string | null;
  /** The stated-spend field: shown while an S or M line does not carry the guarantee. */
  spendField: boolean;
  invoiceTo: string;
  /** What the label links: the Terms always, the DPA for a business only (plan 3b). */
  terms: { dpa: boolean };
  /** An individual's second box: the withdrawal consent (WITHDRAWAL_CONSENT.text); null for a business. */
  consent: { text: string } | null;
}

// QA44: the preview (never VIES, P43) prices an unchecked number with 21%; placing the order checks it again and refuses the
// order while VIES does not answer (VIES_UNAVAILABLE), so a valid number never pays Spanish VAT.
const VIES_PENDING = 'We couldn’t check your VAT number just now, so this total includes 21% Spanish VAT. We check it again when you place the order. If the number is valid, the VAT comes off.';
/** QA44: POST /api/orders or a quote's accept answered 503 vies_unavailable (no order was made). */
export const VIES_UNAVAILABLE = 'We couldn’t check your VAT number just now. Try again in a few minutes.';
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

export function orderDialogView(q: ServerQuote, rows: readonly DialogRow[], billing: DialogBilling, currency: Currency, s: PublicSettings): OrderDialogView {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const guarantee = guaranteeCopy(s);
  const lines = q.lines.map((l) => {
    const r = byId.get(l.workflowId);
    const ifLine = guaranteeIfLine(l.size, currency, s);
    return {
      workflowId: l.workflowId,
      name: r?.name ?? l.name,
      size: l.size,
      meta: r ? `${r.nodes} ${plural(r.nodes, 'node', 'nodes')} · ${hotspotLabel(r.hotspots)}` : '',
      amount: formatMinor(l.unitMinor, currency),
      guarantee: l.guarantee.offered ? { offered: true, text: guarantee.label } : ifLine ? { offered: false, text: ifLine } : null,
    };
  });
  const vatApplies = q.tax.kind === 'spanish-vat';
  const viesPending = vatApplies && billing.country !== 'ES' && !!billing.vatId && billing.viesValid === null;
  return {
    title: orderTitle(q.lines.length),
    sub: ORDER_COPY.sub,
    lines,
    vat: vatApplies ? { label: `VAT ${q.tax.ratePct}%`, value: formatMinor(q.taxMinor, currency) } : null,
    total: { label: ORDER_COPY.total, sub: `${vatApplies ? 'incl.' : 'ex.'} VAT · ${currency}`, value: formatMinor(q.totalMinor, currency) },
    taxNote: vatApplies ? (viesPending ? VIES_PENDING : null) : q.tax.note,
    next: {
      title: ORDER_COPY.nextTitle,
      steps: [
        'You pay on the next screen. Card, Apple Pay or Google Pay.',
        `We ask for ${inputsRange(s)} past inputs for each workflow.`,
        `You get each fixed copy in ${deliveryDaysText(q.lines.map((l) => l.size), s)} working days, then we measure the saving.`,
      ],
    },
    refund: q.lines.some((l) => l.guarantee.offered) ? guarantee.refund : null,
    spendField: q.lines.some((l) => l.guarantee.minMinor !== null && !l.guarantee.offered),
    invoiceTo: `Invoice to ${billing.name}`,
    terms: { dpa: billing.kind !== 'private' },
    consent: billing.kind === 'private' ? { text: WITHDRAWAL_CONSENT.text } : null,
  };
}

/** Rate-limit words with the wait the server named (`retryAfter`, seconds); no answer means within the hour (plan 3b, C8). */
export function tooManyText(retryAfter?: number): string {
  if (typeof retryAfter !== 'number' || !Number.isFinite(retryAfter)) return 'Too many tries. Try again within the hour.';
  if (retryAfter <= 90) return 'Too many tries. Try again in a minute.';
  return `Too many tries. Try again in ${Math.ceil(retryAfter / 60)} minutes.`;
}

/**
 * The order dialog's and the quote row's notice when an order or accept answered 400 `withdrawal_consent_required` because the
 * billing row became an individual's since the page read it: the boxes are drawn again for the new buyer, unticked.
 */
export const BILLING_CHANGED = 'Your billing details changed. Check the boxes below and try again.';

/**
 * Plan 4, F-r2: POST /api/orders or a quote's accept answered 409 terms_changed: a Save changed the Terms after this page was
 * built, so the guarantee, delivery days and inputs it shows are not the ones an order would get. No order was made.
 */
export const TERMS_CHANGED = 'Our terms changed a moment ago. Reload the page to see them, then place your order again.';

/**
 * 400 `country_not_served`: the billing country is one we do not sell to (BLOCKED_COUNTRIES, src/lib/countries.ts), on a billing
 * save, a quote, an order, a quote's acceptance or a checkout. The owner's wording, with the site's typographic apostrophe.
 */
export const COUNTRY_NOT_SERVED = 'We can’t take orders from this country.';

/** Whether "Try again" can help after a failed quote or order request: never for a country we do not sell to. */
export const quoteRetryable = (code: string): boolean => code !== 'country_not_served';

/** The dialog's message for a failed quote or order request (error codes from worker/routes/orders.ts). */
export function quoteErrorText(code: string, retryAfter?: number): string {
  if (code === 'too_many') return tooManyText(retryAfter);
  if (code === 'billing_required') return 'Add your billing details first. We need them for the invoice.';
  if (code === 'country_not_served') return COUNTRY_NOT_SERVED;
  if (code === 'not_found') return 'We couldn’t find one of these workflows. It may have been removed.';
  if (code === 'not_orderable') return 'One of these workflows has no fix we can offer at a fixed price.';
  if (code === 'currency_mismatch') return 'Prices changed since this page loaded. Reload to see them.';
  if (code === 'vies_unavailable') return VIES_UNAVAILABLE;
  if (code === 'terms_changed') return TERMS_CHANGED;
  if (code === 'withdrawal_consent_required') return 'Check the box that asks us to start now. We can’t take the order without it.';
  if (code === 'create_failed') return 'We couldn’t create your order just now. Try again in a minute.';
  return 'We couldn’t price this order just now. Try again in a minute.';
}

/* ---------- order reads (GET /api/orders, GET /api/orders/:id) and the return from Stripe (board Portal-Payment) ---------- */

export type OrderStatusName = 'pending_payment' | 'paid' | 'data_requested' | 'in_progress' | 'delivered' | 'measuring' | 'done' | 'refunded' | 'cancelled';

/** One row of GET /api/orders. Amounts in minor units of `currency`. */
export type OrderSummary = {
  id: string; number: number; status: OrderStatusName; currency: Currency; netMinor: number; totalMinor: number; lines: number;
  createdAt: number; paidAt: number | null; dueDate: string | null;
};

/** GET /api/orders/:id: the owner's view of one order (no Stripe or Holded ids, no admin note). */
export type OrderDetail = {
  id: string; number: number; status: OrderStatusName; currency: Currency;
  /** The Holded invoice exists (Task 7); Task 8 lists it on Invoices and billing. */
  invoiceIssued: boolean;
  subtotalMinor: number; netMinor: number; taxKind: TaxKind; taxRatePct: number; taxMinor: number; totalMinor: number;
  /** Who bought, as frozen on the order: the buyer kind and buyerName() of the billing snapshot. */
  buyerKind: BuyerKind; buyerName: string; billingEmail: string;
  createdAt: number; paidAt: number | null; inputsRequestedAt: number | null; inputsReceivedAt: number | null; dueDate: string | null;
  deliveredAt: number | null; liveAt: number | null; measureUntil: number | null; doneAt: number | null; refundedAt: number | null; cancelledAt: number | null;
  /** When a private person withdrew from the order (plan 3b, Task 6); null otherwise. */
  withdrawnAt: number | null;
  lines: {
    id: number; workflowId: string | null; kind: 'fix' | 'custom'; name: string; size: Size | 'custom'; unitMinor: number; amountMinor: number; taxMinor: number;
    guarantee: { offered: boolean; minMinor: number | null; basis: SpendBasis | null; monthlyMinor: number | null };
    /** Working days to deliver this line, as sold (plan 4, T2-r2: frozen at creation); null for a custom line without them. */
    delivery: { min: number; max: number } | null;
    /** The line's workflow was synced from n8n (Task 15): its executions can be picked as inputs. */
    n8n?: boolean;
  }[];
  events: { at: number; from: OrderStatusName | null; to: OrderStatusName }[];
  files: { id: string; kind: 'input' | 'fixed' | 'report' | 'spend_proof'; name: string; size: number; items: number | null; createdAt: number }[];
  /** Past inputs the fixed copy was tested on (all gave the same results, P40); null until delivered. */
  testedOn: number | null;
  /** The measurement behind the result, once the order is done; null before, and for an order closed without one. */
  result: MeasurementInput | null;
  /** The payback guarantee (Task 11): why it no longer applies ('never_live' | 'late_go_live'), or null. */
  guaranteeVoid: string | null;
  /** The spend proof as the admin checked it: confirmed (true), not confirmed (false) or not looked at yet (null). */
  spendProofChecked: boolean | null;
  /** The monthly model spend the checked proof shows, in minor units of the order's currency. */
  spendProofMonthlyMinor: number | null;
  /** The terms §9 sum over the weeks measured so far, while measuring or done; null without a measurement. */
  savedMinor: number | null;
  /** Weeks after go-live in that measurement (0 without one): the saving is judged only once they cover the guarantee period (QA36). */
  measuredWeeks: number;
  /** A guarantee refund was made or is under way (a claim refunded, or a refund with reason `guarantee`): one per order (QA36). */
  guaranteeRefunded: boolean;
  /** Refunded or being refunded so far (refunds not failed), VAT included. */
  refundedMinor: number;
  /** The latest guarantee claim, if any. */
  claim: { status: 'open' | 'refunded' | 'rejected'; at: number } | null;
  /** Plan 4: the payback guarantee period the order was sold with (days from going live; the claim window ends 30 days later). */
  guaranteeDays: number;
  /** Plan 4: the Terms version the order was sold under (0 = the built-in defaults). */
  termsVersion: number;
  /** Plan 4 (T2-r2): the past inputs asked for per workflow, as sold. */
  inputs: { min: number; max: number };
};

/**
 * What the Orders page shows after Stripe sends the client back. `error`: the payment could not be checked. `cancelled` is a
 * payment cancelled on the Stripe page; `order_cancelled` and `order_refunded` are a paid order that was then cancelled or
 * refunded (Task 11).
 */
export type PaymentState = 'paid' | 'pending' | 'not_paid' | 'cancelled' | 'error' | 'order_cancelled' | 'order_refunded';

export interface PaymentView {
  state: PaymentState;
  tone: 'ok' | 'warn' | 'muted';
  title: string;
  text: string;
  /** "One thing we need from you" (paid only). */
  need: { title: string; text: string; action: { label: string; href: string } } | null;
  /** Buttons: `pay` opens Stripe Checkout again; `href` a link. The first one is the primary. */
  actions: ({ label: string; pay: true } | { label: string; href: string })[];
  link: { label: string; href: string } | null;
  /** "See the invoice" (paid only, once the invoice exists: the order's `invoice` event or the order read). */
  invoice: { label: string; href: string } | null;
  foot: string | null;
}

/** Board Portal-Payment, verbatim where the board has the words. */
export const PAYMENT_COPY = {
  paid: 'Payment received',
  needTitle: 'One thing we need from you',
  sendInputs: 'Send past inputs',
  seeOrder: 'See the order',
  declined: 'The payment didn’t go through',
  declinedText: 'Your bank declined it, and nothing was charged. Try another card, or ask your bank to allow the payment.',
  tryAgain: 'Try again',
  back: 'Back to workflows',
  saved: 'Your scans and the quote are saved.',
  cancelled: 'Payment canceled',
  cont: 'Continue to payment',
  /** Not on the board (the board's "waits a few seconds and checks again" is replaced by the stream: no polling). */
  pending: 'We’re confirming your payment',
  pendingText: 'Stripe hasn’t confirmed it yet. This page updates as soon as it does.',
  error: 'We couldn’t check this payment',
  errorText: 'If you paid, this page updates as soon as Stripe confirms it.',
  payFailed: 'We couldn’t open the payment page just now. Try again in a minute.',
  /** Checkout answered 409 already_paid: Stripe has a completed payment for this order. */
  alreadyPaid: 'This order is already paid.',
  /** Not on the board: shown once the Holded invoice exists (the `invoice` stream event). */
  seeInvoice: 'See the invoice',
  /** Not on the board (Task 11): a paid order that was cancelled or refunded since. */
  orderCancelled: 'This order was canceled',
  orderCancelledText: 'We’re refunding your payment.',
  orderRefunded: 'This order was refunded',
} as const;

/** Statuses that mean the order is paid ("Payment received"); `cancelled` and `refunded` never do. */
export const PAID_STATUSES: readonly OrderStatusName[] = ['paid', 'data_requested', 'in_progress', 'delivered', 'measuring', 'done'];

/** What a status the stream (or a reread) reports means for the return banner: paid, cancelled, refunded, or still waiting. */
export function paymentStateFor(status: OrderStatusName): PaymentState | null {
  if (PAID_STATUSES.includes(status)) return 'paid';
  if (status === 'cancelled') return 'order_cancelled';
  if (status === 'refunded') return 'order_refunded';
  return null;
}

/** Where "See the order" goes from outside the Orders page (the dialog). */
export const orderHref = (orderId: string): string => `/account/orders#order-${orderId}`;

const fixes = (n: number) => `${n} ${n === 1 ? 'fix' : 'fixes'}`;

/** Where an order's invoice link goes: its entry in the invoices table on Invoices and billing (Task 8), with the PDF. */
export const invoiceHref = (orderId: string): string => `/account/billing#invoice-${orderId}`;

/**
 * The return banner for `state`; `order` fills the order line, the amounts and "[n]" (null while it could not be read).
 * `invoiced`: the invoice exists (the order's `invoice` event arrived, or the read said so) → "See the invoice" when paid.
 */
export function paymentView(state: PaymentState, order: OrderDetail | null, s: PublicSettings, invoiced = false): PaymentView {
  const total = order ? formatMinor(order.totalMinor, order.currency) : '';
  const anchor = order ? `#order-${order.id}` : '#';
  const back = { label: PAYMENT_COPY.back, href: '/account' };
  const base = { need: null, actions: [], link: null, invoice: null, foot: null };
  if (state === 'paid') {
    // The order's own delivery days and inputs range, as sold (T2-r2); the settings only while the order is not read yet.
    const ranges = (order?.lines ?? []).map((l) => l.delivery).filter((d): d is { min: number; max: number } => d !== null);
    const when = ranges.length ? `, and delivery takes ${deliveryRangeText(ranges)} working days from then` : '';
    return {
      ...base, state, tone: 'ok', title: PAYMENT_COPY.paid,
      text: order ? `Order #${order.number} · ${fixes(order.lines.length)} · ${total}. The receipt is on its way to ${order.billingEmail}.` : '',
      need: {
        title: PAYMENT_COPY.needTitle,
        text: `Send ${inputsRange(order ?? s)} past inputs for each workflow. The work starts when they arrive${when}.`,
        action: { label: PAYMENT_COPY.sendInputs, href: anchor },
      },
      link: { label: PAYMENT_COPY.seeOrder, href: anchor },
      invoice: order && (invoiced || order.invoiceIssued) ? { label: PAYMENT_COPY.seeInvoice, href: invoiceHref(order.id) } : null,
    };
  }
  if (state === 'not_paid') {
    return { ...base, state, tone: 'warn', title: PAYMENT_COPY.declined, text: PAYMENT_COPY.declinedText, actions: [{ label: PAYMENT_COPY.tryAgain, pay: true }, back], foot: PAYMENT_COPY.saved };
  }
  if (state === 'cancelled') {
    return {
      ...base, state, tone: 'muted', title: PAYMENT_COPY.cancelled,
      text: order ? `Nothing was charged. Your quote for ${fixes(order.lines.length)}, ${total}, stays in your account.` : 'Nothing was charged.',
      actions: [{ label: PAYMENT_COPY.cont, pay: true }, back],
    };
  }
  if (state === 'order_cancelled' || state === 'order_refunded') {
    // A paid order cancelled or refunded since: the plain state and the order, never "Try again" (Task 6 carry-over).
    const cancelled = state === 'order_cancelled';
    return {
      ...base, state, tone: 'muted', title: cancelled ? PAYMENT_COPY.orderCancelled : PAYMENT_COPY.orderRefunded,
      text: cancelled ? PAYMENT_COPY.orderCancelledText : '', link: { label: PAYMENT_COPY.seeOrder, href: anchor },
    };
  }
  if (state === 'pending') return { ...base, state, tone: 'muted', title: PAYMENT_COPY.pending, text: PAYMENT_COPY.pendingText };
  return { ...base, state, tone: 'muted', title: PAYMENT_COPY.error, text: PAYMENT_COPY.errorText };
}

/** Where Stripe sent the client back to: `?paid={orderId}&session_id={id}` or `?cancelled={orderId}`; null otherwise. */
export function readPaymentReturn(search: string): { kind: 'paid'; orderId: string; sessionId: string } | { kind: 'cancelled'; orderId: string } | null {
  const q = new URLSearchParams(search);
  const id = (v: string | null) => (v && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null);
  const paid = id(q.get('paid'));
  const session = q.get('session_id');
  if (paid && session && /^cs_[A-Za-z0-9_]{1,250}$/.test(session)) return { kind: 'paid', orderId: paid, sessionId: session };
  const cancelled = id(q.get('cancelled'));
  return cancelled ? { kind: 'cancelled', orderId: cancelled } : null;
}

/* ---------- uploads: the checks the inputs dialog and the API share (Task 8) ---------- */

/** Largest file a client uploads (R13): one file per request, at most the settings' `inputs.maxFileMb` (1–8 MB, W9). */
export const maxUploadBytes = (s: Pick<PublicSettings, 'inputs'>): number => s.inputs.maxFileMb * 1024 * 1024;
/** Past inputs: n8n execution exports and plain lists. */
export const INPUT_EXTS = ['json', 'csv', 'txt'] as const;
/** The provider invoice for the payback guarantee (spend proof). */
export const PROOF_EXTS = ['pdf', 'png', 'jpg'] as const;
export type InputExt = (typeof INPUT_EXTS)[number];
export type ProofExt = (typeof PROOF_EXTS)[number];
/** Spend-proof files per order at most (QA30). */
export const MAX_PROOF_FILES = 5;
/** Past inputs the fix is tested on, per workflow (board: "10–20 needed"): the `inputs` range of the settings or of an order (as sold). */
export const inputsNeeded = (s: { inputs: { min: number; max: number } }): { min: number; max: number } => ({ min: s.inputs.min, max: s.inputs.max });
/** "10–20": the past-inputs range as the copy prints it. */
export const inputsRange = (s: { inputs: { min: number; max: number } }): string => rangeText(inputsNeeded(s));

/** The lower-case extension of a file name ("jpeg" is "jpg"), or null when it has none. */
export function fileExt(name: string): string | null {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name);
  if (!m || m.index === 0) return null;
  const e = m[1]!.toLowerCase();
  return e === 'jpeg' ? 'jpg' : e;
}

/** Control characters and bidi or zero-width format characters: never part of a name we show or store. */
const HIDDEN = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g;

/** A file name for display: the last part of any path the browser sent, without hidden characters, at most 200 characters. */
export function cleanFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const name = base.replace(HIDDEN, '').trim().slice(-200);
  return name || 'file';
}

/**
 * Inputs in a file: a JSON array → its length; a JSON object holding one list (`data`, `items`, `executions`…) → that list's
 * length; any other JSON value → 1; CSV → rows after the header; TXT → non-empty lines. Null when the JSON does not parse.
 */
export function countItems(ext: InputExt, text: string): number | null {
  if (ext === 'json') {
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      return null;
    }
    if (Array.isArray(v)) return v.length;
    if (v && typeof v === 'object') {
      const lists = Object.values(v as Record<string, unknown>).filter(Array.isArray);
      return lists.length === 1 ? lists[0]!.length : 1;
    }
    return 1;
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  return ext === 'csv' ? Math.max(0, lines.length - 1) : lines.length;
}

// An email address: a local-part character, `@`, then a domain with a dot and a 2+ letter TLD. Checked at each `@` with a
// sticky regex over at most 255 characters, so the cost stays linear in the text (an unanchored search for the whole
// address backtracks quadratically over long runs of letters, which an 8 MiB input from n8n can be, Task 15).
const LOCAL_CHAR = /[A-Za-z0-9._%+-]/;
const DOMAIN = /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/y;
function hasEmail(text: string): boolean {
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    if (at === 0 || !LOCAL_CHAR.test(text[at - 1]!)) continue;
    const rest = text.slice(at + 1, at + 256);
    DOMAIN.lastIndex = 0;
    if (DOMAIN.test(rest)) return true;
  }
  return false;
}
const PHONES = [/(?:\+|\b00)\d{1,3}(?:[ .-]?\(?\d{1,4}\)?){2,5}/g, /\(\d{3}\)\s?\d{3}[ .-]\d{4}\b/g, /\b\d{3}[.-]\d{3}[.-]\d{4}\b/g];

/** What in a text looks like personal data (a warning in the dialog; it never blocks a send). */
export function personalDataHints(text: string): ('email' | 'phone')[] {
  const out: ('email' | 'phone')[] = [];
  if (hasEmail(text)) out.push('email');
  const phone = PHONES.some((re) => [...text.matchAll(re)].some((m) => {
    const digits = m[0].replace(/\D/g, '').length;
    return digits >= 8 && digits <= 15;
  }));
  if (phone) out.push('phone');
  return out;
}

/** The dialog's warning under a file (board Portal-Dialogs #1 for email addresses). */
export function personalDataWarning(hints: readonly ('email' | 'phone')[]): string | null {
  const what = hints.includes('email') && hints.includes('phone') ? 'email addresses and phone numbers' : hints.includes('email') ? 'email addresses' : hints.includes('phone') ? 'phone numbers' : null;
  return what ? `This file looks like it has ${what} in it. Remove them or replace them with made-up ones.` : null;
}

/** "This file is over 8 MB…": the upload cap in the settings' MB. */
export const uploadTooLarge = (s: Pick<PublicSettings, 'inputs'>): string => `This file is over ${s.inputs.maxFileMb} MB. Split it into smaller files.`;

/** Messages for a refused upload (the dialog and the orders page); the size refusal is uploadTooLarge(). */
export const UPLOAD_COPY = {
  inputType: 'Use a .json, .csv or .txt file.',
  proofType: 'Use a PDF, PNG or JPG file.',
  badJson: 'This file isn’t valid JSON.',
  tooMany: 'You’ve sent a lot of files in the last hour. Try again later.',
  closed: 'This order no longer takes new files.',
  tooManyProofs: 'You’ve added the maximum of 5 files to this order.',
  failed: 'We couldn’t send this file just now. Try again in a minute.',
} as const;

/** The message for an upload error code from the API. */
export function uploadErrorText(code: string, s: Pick<PublicSettings, 'inputs'>, kind: 'input' | 'proof' = 'input'): string {
  if (code === 'too_large') return uploadTooLarge(s);
  if (code === 'bad_file') return kind === 'proof' ? UPLOAD_COPY.proofType : UPLOAD_COPY.inputType;
  if (code === 'too_many') return UPLOAD_COPY.tooMany;
  if (code === 'too_many_files') return UPLOAD_COPY.tooManyProofs;
  if (code === 'not_accepting_inputs' || code === 'not_accepting_proof' || code === 'not_needed') return UPLOAD_COPY.closed;
  return UPLOAD_COPY.failed;
}

/* ---------- the Orders page (board Portal, Orders) ---------- */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** Epoch ms → the Madrid calendar date (orders run on Madrid days, R5). */
const madridIso = (ms: number): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date(ms));
/** "2026-12-02" → "2 Dec" or "2 Dec 2026". */
export function dayText(iso: string, year = false): string {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[(m ?? 1) - 1]}${year ? ` ${y}` : ''}`;
}
const dayOf = (ms: number, year = false) => dayText(madridIso(ms), year);

/** The timeline's steps, in order (board). */
export const TIMELINE: readonly { status: OrderStatusName; label: string }[] = [
  { status: 'paid', label: 'Paid' },
  { status: 'data_requested', label: 'Data requested' },
  { status: 'in_progress', label: 'In progress' },
  { status: 'delivered', label: 'Delivered' },
  { status: 'measuring', label: 'Measuring' },
  { status: 'done', label: 'Done' },
];

/** The board's "We need 10–20 past inputs for this workflow" (for each workflow, on an order of several), from the settings. */
export const inputsTitle = (s: { inputs: { min: number; max: number } }, one: boolean): string =>
  `We need ${inputsRange(s)} past inputs for ${one ? 'this workflow' : 'each workflow'}`;

/** Board Portal, Orders, verbatim where the board has the words. */
export const ORDERS_COPY = {
  inputsText: 'Export recent executions from n8n, or connect n8n and pick them. Remove personal data first.',
  /** Not on the board: the same advice while the n8n connection is off. */
  inputsTextNoN8n: 'Export recent executions from n8n. Remove personal data first.',
  upload: 'Upload inputs',
  delivered: 'Delivered',
  /** Not on the board: after the first inputs arrived. */
  sentTitle: 'Your inputs',
  uploadMore: 'Upload more',
  /** Not on the board: the provider invoice for the payback guarantee (R7, P15). */
  proofTitle: 'Provider invoice for the payback guarantee',
  proofText: 'Upload your model provider’s invoice for the month you ordered. We use it to confirm your monthly spend.',
  proofAction: 'Upload invoice',
  /** Not on the board: an order awaiting payment, cancelled or refunded. */
  waiting: 'Waiting for payment',
  cancelled: 'Canceled',
  refunded: 'Refunded',
  /** Board Portal-Delivery #1, the button. */
  live: 'It’s live',
  /** Board Portal-Delivery #2, the button. */
  resultPdf: 'Result as PDF',
  /** Not on the board: "It’s live" could not be saved. */
  liveFailed: 'We couldn’t save that. Try again in a minute.',
  /** Not on the board (plan 3b, Task 8): "It’s live" refused because the order closed at goLiveDeadline (end of the 14th day after delivery, Madrid). */
  liveClosed: 'This order closed 14 days after delivery, so you can’t mark it live now.',
  loading: 'Loading your orders.',
  loadFailed: 'We couldn’t load your orders. Try again in a minute.',
  retry: 'Try again',
} as const;

const STATUS_LABEL: Record<OrderStatusName, string> = {
  pending_payment: ORDERS_COPY.waiting, paid: 'Paid', data_requested: 'Data requested', in_progress: 'In progress', delivered: 'Delivered',
  measuring: 'Measuring', done: 'Done', refunded: ORDERS_COPY.refunded, cancelled: ORDERS_COPY.cancelled,
};

type FileLink = { id: string; name: string; href: string };
export interface OrderCard {
  id: string;
  /** The element id ("order-{id}") the payment banner and email 3 link to. */
  anchor: string;
  head: string;
  title: string;
  /** Each line ("name · Size M") when the order has several. */
  lines: string[];
  status: { label: string; tone: 'ac' | 'wn' | 'muted' };
  timeline: { label: string; date: string | null; state: 'done' | 'current' | 'todo' }[];
  /** The board's "We need 10–20 past inputs" card: data requested and nothing sent yet. */
  inputs: { title: string; text: string; action: string } | null;
  /** The inputs sent so far; `action` while the order still takes inputs. */
  sent: { title: string; files: (FileLink & { meta: string })[]; total: string; due: string | null; action: string | null } | null;
  /** The deliverables; once delivered, with the board's heading and the testing line. */
  delivered: { title: string; files: FileLink[]; tested: string | null } | null;
  /**
   * Board Portal-Delivery #1, "Put it live": the import steps, "It’s live" and "Write to us". Only while the order is delivered.
   * `deadline` (plan 3b, Task 8): the last day to click it before the order closes (goLiveLastDay: the 14th day after delivery, Madrid).
   */
  live: { title: string; steps: { text: string; sub: string | null }[]; action: string; deadline: string; help: { label: string; href: string } } | null;
  /** Board Portal-Delivery #2, the result: only for a done order that was measured. */
  result: ResultCard | null;
  /** The spend proof (P15, QA28): an S or M line that carries the guarantee, before delivery. */
  proof: { title: string; text: string; files: FileLink[]; action: string } | null;
  pay: { label: string } | null;
  /** Cancelling before inputs (terms §10): paid or data requested and no input yet. `confirm` is the question asked first. */
  cancel: { label: string; confirm: string; yes: string; no: string } | null;
  /**
   * Plan 3b, Task 6 (art. 11a CRD): "Withdraw from contract" for a private person while withdrawUntil() has not passed, with the
   * last day and the confirm step's words (title, what happens, where the confirmation goes and the name on the order).
   */
  withdraw: { label: string; until: string; title: string; body: string; sendTo: string; yes: string; no: string } | null;
  /** "Ask for your money back" (board Portal-Delivery #3): the claim panel's opener, only while the claim is possible. */
  claim: { label: string } | null;
  /** A claim is open: the line that says we have it. */
  claimSent: string | null;
}

/** Statuses that take past inputs (P25); every other one answers 409 `not_accepting_inputs`. */
export const INPUT_STATUSES: readonly OrderStatusName[] = ['data_requested', 'in_progress'];
/** Statuses that take a spend proof: before delivery, cancelled and refunded excluded (P15). */
export const PROOF_STATUSES: readonly OrderStatusName[] = ['pending_payment', 'paid', 'data_requested', 'in_progress'];

const fileHref = (orderId: string, fileId: string) => `/api/orders/${encodeURIComponent(orderId)}/files/${encodeURIComponent(fileId)}`;
const itemsText = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`;
const inputsText = (n: number) => `${n} ${n === 1 ? 'input' : 'inputs'}`;

/** The date the order entered `status`: its event, else the status's own timestamp. */
function enteredAt(o: OrderDetail, status: OrderStatusName): number | null {
  const ev = o.events.find((e) => e.to === status);
  if (ev) return ev.at;
  const at: Partial<Record<OrderStatusName, number | null>> = { paid: o.paidAt, data_requested: o.inputsRequestedAt, delivered: o.deliveredAt, measuring: o.liveAt, done: o.doneAt };
  return at[status] ?? null;
}

/**
 * One order card. `opts.email`: the account's email, where the withdrawal confirmation goes (GET /api/orders' `email`); the
 * billing email stands in without it. `now`: the time the card is drawn (the page load or a stream event, never a timer).
 */
export function orderCardView(o: OrderDetail, opts: { n8n: boolean; email?: string | null }, now = Date.now()): OrderCard {
  const one = o.lines.length === 1 ? o.lines[0]! : null;
  const net = formatMinor(o.netMinor, o.currency);
  const reached = new Set(TIMELINE.filter((s) => enteredAt(o, s.status) !== null).map((s) => s.status));
  const at = TIMELINE.findIndex((s) => s.status === o.status);
  if (at >= 0) for (const s of TIMELINE.slice(0, at + 1)) reached.add(s.status);
  const timeline = TIMELINE.map((s, i) => {
    const when = reached.has(s.status) ? enteredAt(o, s.status) : null;
    const state: 'done' | 'current' | 'todo' = i === at && o.status !== 'done' ? 'current' : reached.has(s.status) ? 'done' : 'todo';
    return { label: s.label, date: state === 'todo' || when === null ? null : dayOf(when), state };
  });
  const status = o.status === 'measuring' && o.measureUntil !== null
    ? { label: `Measuring until ${dayOf(o.measureUntil)}`, tone: 'wn' as const }
    : { label: STATUS_LABEL[o.status], tone: (['pending_payment', 'cancelled', 'refunded'].includes(o.status) ? 'muted' : 'ac') as 'ac' | 'muted' };
  const inputFiles = o.files.filter((f) => f.kind === 'input');
  const open = INPUT_STATUSES.includes(o.status);
  const sum = inputFiles.reduce((a, f) => a + (f.items ?? 0), 0);
  const deliverables = o.deliveredAt !== null ? o.files.filter((f) => f.kind === 'fixed' || f.kind === 'report') : [];
  const proofs = o.files.filter((f) => f.kind === 'spend_proof');
  const names = o.lines.map((l) => l.name.replace(/\.json$/i, ''));
  // The proof only counts for a line that carries the payback guarantee (QA28).
  const guaranteed = o.lines.some((l) => (l.size === 'S' || l.size === 'M') && l.guarantee.offered);
  return {
    id: o.id,
    anchor: `order-${o.id}`,
    head: `Order #${o.number} · ${dayOf(o.paidAt ?? o.createdAt, true)}`,
    title: one ? (one.size === 'custom' ? `${one.name} · ${net}` : `${one.name} · Size ${one.size} · ${net}`) : `${fixes(o.lines.length)} · ${net}`,
    lines: one ? [] : o.lines.map((l) => (l.size === 'custom' ? l.name : `${l.name} · Size ${l.size}`)),
    status,
    timeline,
    inputs: o.status === 'data_requested' && inputFiles.length === 0
      ? { title: inputsTitle(o, !!one), text: opts.n8n ? ORDERS_COPY.inputsText : ORDERS_COPY.inputsTextNoN8n, action: ORDERS_COPY.upload }
      : null,
    sent: inputFiles.length
      ? {
          title: ORDERS_COPY.sentTitle,
          files: inputFiles.map((f) => ({ id: f.id, name: f.name, meta: itemsText(f.items ?? 0), href: fileHref(o.id, f.id) })),
          total: `${inputsText(sum)} sent`,
          due: o.dueDate && o.deliveredAt === null && open ? `Delivery due ${dayText(o.dueDate)}` : null,
          action: open ? ORDERS_COPY.uploadMore : null,
        }
      : null,
    delivered: deliverables.length
      ? {
          title: o.status === 'delivered' ? `${nameList(names)} · ${names.length === 1 ? 'your fixed copy is ready' : 'your fixed copies are ready'}` : ORDERS_COPY.delivered,
          files: deliverables.map((f) => ({ id: f.id, name: f.name, href: fileHref(o.id, f.id) })),
          tested: o.testedOn !== null ? `Tested on ${o.testedOn} of your past inputs: same results on all ${o.testedOn}.` : null,
        }
      : null,
    live: o.status === 'delivered'
      ? { title: LIVE_STEPS.title, steps: LIVE_STEPS.steps, action: ORDERS_COPY.live, deadline: liveDeadline(o), help: { label: LIVE_STEPS.help, href: writeToUsHref(o.number) } }
      : null,
    result: o.status === 'done' && o.result && o.result.weeks.length ? resultCard(o, names, deliverables.find((f) => f.kind === 'report') ?? null) : null,
    proof: guaranteed && PROOF_STATUSES.includes(o.status) && o.deliveredAt === null
      ? { title: ORDERS_COPY.proofTitle, text: ORDERS_COPY.proofText, files: proofs.map((f) => ({ id: f.id, name: f.name, href: fileHref(o.id, f.id) })), action: ORDERS_COPY.proofAction }
      : null,
    pay: o.status === 'pending_payment' ? { label: PAYMENT_COPY.cont } : null,
    cancel: cancellable(o)
      ? {
          label: CANCEL_COPY.label,
          confirm: `Cancel order #${o.number}? We refund ${formatMinor(refundable(o), o.currency)} to the card you paid with, within ${REFUND_DAYS} working days.`,
          yes: CANCEL_COPY.yes,
          no: CANCEL_COPY.no,
        }
      : null,
    withdraw: withdrawView(o, opts.email ?? o.billingEmail, now),
    claim: claimView(o, now) ? { label: CLAIM_COPY.open } : null,
    claimSent: o.claim?.status === 'open'
      ? `We got your refund request on ${dayOf(o.claim.at)}. We’ll email you when the refund is on its way.`
      : null,
  };
}

/* ---------- delivery, "It's live" and the result (boards Portal-Delivery #1 and #2) ---------- */

/** "a", "a and b", "a, b and c". */
export const nameList = (names: readonly string[]): string => (names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** Where "Write to us" goes. */
export const SUPPORT_EMAIL = 'hello@datonum.com';
/** "Something doesn’t work? Write to us": a mailto with the order number in the (URL-encoded) subject. */
export const writeToUsHref = (orderNumber: number): string => `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(`Order #${orderNumber}: something doesn’t work`)}`;

/**
 * Plan 3b, Task 8 (Ros, 13 Dec 2026): an order not marked live by the end of the Madrid day GO_LIVE_DAYS calendar days after
 * delivery is closed automatically (worker/lib/neverLive.ts).
 */
export const GO_LIVE_DAYS = 14;

/** The last day (Madrid, YYYY-MM-DD) to click "It’s live": GO_LIVE_DAYS calendar days after the delivery's Madrid day. */
export function goLiveLastDay(deliveredAt: number): string {
  return addDays(madridIso(deliveredAt), GO_LIVE_DAYS);
}

/**
 * QB8: the last instant (epoch ms) "It’s live" keeps the payback guarantee and the order open: the end of goLiveLastDay(), the
 * day the card and the reminder name. One rule for the close timer (due one ms later), the live route's guarantee cutoff, the
 * admin's close and the spend-proof timer's "live in time".
 */
export function goLiveDeadline(deliveredAt: number): number {
  return madridDayEnd(goLiveLastDay(deliveredAt));
}

/** "Click “It’s live” by 30 Dec. …": the card's last day (goLiveLastDay). */
function liveDeadline(o: OrderDetail): string {
  const delivered = o.deliveredAt ?? enteredAt(o, 'delivered') ?? Date.now();
  return `Click “It’s live” by ${dayText(goLiveLastDay(delivered))}. If you don’t, we’ll close the order.`;
}

/**
 * The card's message after "It’s live" was refused (409 `not_delivered`) and the order read again: the never-live close copy
 * when the order was closed without going live, else null (it went live meanwhile, and the card already shows it).
 */
export function liveRefusedText(o: Pick<OrderDetail, 'status' | 'liveAt'> | undefined): string | null {
  return o?.status === 'done' && o.liveAt === null ? ORDERS_COPY.liveClosed : null;
}

/** Board Portal-Delivery #1, verbatim. */
const LIVE_STEPS = {
  title: 'Put it live',
  steps: [
    { text: 'In n8n, open Workflows › ⋯ › Import from file, and choose the .json.', sub: null },
    { text: 'Pick your credentials on the nodes marked in the report.', sub: 'Credentials are never inside the file, so n8n asks for them once.' },
    { text: 'Deactivate the old workflow, then activate the new one.', sub: 'Keep the old one for a week in case you want to switch back.' },
    { text: 'Tell us it’s live. The measurement week starts then.', sub: null },
  ] as { text: string; sub: string | null }[],
  help: 'Something doesn’t work? Write to us',
};

/**
 * The three figures of the result, formatted with formatMinor: the week before, the week after (the average weekly cost over
 * the weeks measured, so "Average week after" when there are several) and the saving per week. Email 7 and the Done panel
 * both read this one helper. `saving` is false for a zero or negative saving: no "Saved per week", no payback.
 */
export interface ResultFigures {
  weeks: number;
  weekBefore: string;
  weekAfterLabel: 'Week after' | 'Average week after';
  weekAfter: string;
  savedPerWeek: string | null;
  price: string;
  paybackWeeks: number | null;
  saving: boolean;
}

export function resultFigures(m: MeasurementInput, netMinor: number, currency: Currency): ResultFigures {
  const s = savingView(m, netMinor);
  const n = m.weeks.length;
  const average = n ? Math.round(m.weeks.reduce((a, w) => a + w.costMinor, 0) / n) : 0;
  const saving = s.paybackWeeks !== null;
  return {
    weeks: n, weekBefore: formatMinor(m.weekBeforeMinor, currency), weekAfterLabel: n === 1 ? 'Week after' : 'Average week after', weekAfter: formatMinor(average, currency),
    savedPerWeek: saving ? formatMinor(s.savedPerWeekMinor, currency) : null, price: formatMinor(netMinor, currency), paybackWeeks: s.paybackWeeks, saving,
  };
}

/** Run counts this close (within 20%) are called "similar" in the Done panel's footnote. */
const SIMILAR_RUNS = 0.2;

export interface ResultCard {
  title: string;
  tiles: { label: string; value: string; accent: boolean }[];
  payback: string | null;
  note: string;
  pdf: FileLink | null;
  scan: { label: string; href: string };
}

/** Board Portal-Delivery #2. The "Example figures" tag is the mock's and is left out. */
function resultCard(o: OrderDetail, names: string[], report: { id: string; name: string } | null): ResultCard {
  const m = o.result!;
  const f = resultFigures(m, o.netMinor, o.currency);
  const guaranteed = o.lines.some((l) => (l.size === 'S' || l.size === 'M') && l.guarantee.offered);
  // "Well inside the 90 days" (the order's own period) only where the guarantee applies and the payback is under half of it.
  const inside = guaranteed && f.paybackWeeks !== null && f.paybackWeeks * 7 * 2 <= o.guaranteeDays ? `, well inside the ${o.guaranteeDays} days` : '';
  const payback = f.paybackWeeks === null ? null : `At this rate the fix pays back its ${f.price} in about ${f.paybackWeeks} ${f.paybackWeeks === 1 ? 'week' : 'weeks'}${inside}.`;
  const after = m.weeks[0]!.runs;
  const runs = (n: number) => n.toLocaleString('en-US');
  let note: string;
  if (!f.saving) {
    note = `We didn’t measure a saving in ${f.weeks === 1 ? 'the week' : 'the weeks'} after the change. The numbers come from your provider’s invoice for the same model and API key.`;
  } else if (f.weeks === 1) {
    const similar = m.runsBefore > 0 && Math.abs(after - m.runsBefore) / m.runsBefore <= SIMILAR_RUNS;
    note = `Both weeks come from your provider’s invoice for the same model and API key. Run counts were ${similar ? 'similar in both weeks: ' : ''}${runs(m.runsBefore)} and ${runs(after)}.`;
  } else {
    note = 'The weeks come from your provider’s invoice for the same model and API key.';
  }
  return {
    title: `${nameList(names)} · the saving, from your invoice`,
    tiles: [
      { label: 'Week before', value: f.weekBefore, accent: false },
      { label: f.weekAfterLabel, value: f.weekAfter, accent: false },
      ...(f.savedPerWeek !== null ? [{ label: 'Saved per week', value: f.savedPerWeek, accent: true }] : []),
    ],
    payback, note,
    pdf: report ? { id: report.id, name: report.name, href: fileHref(o.id, report.id) } : null,
    scan: { label: 'Scan another workflow', href: '/account' },
  };
}

/** Fired on `window` by <payment-return> when its banner shows or changes: the orders list then gives up its primary button. */
export const PAYMENT_BANNER_EVENT = 'datonum:payment-banner';

/**
 * One primary button per page: "Upload inputs" on the first paid order still waiting for them (the board's card), else
 * "It’s live" on the first delivered one, else "Continue to payment" on the first unpaid one.
 */
export function pageActions(cards: readonly OrderCard[], quotes: readonly QuoteCard[] = []): { primary: string | null } {
  return { primary: (cards.find((c) => c.inputs) ?? cards.find((c) => c.live) ?? cards.find((c) => c.pay) ?? quotes.find((q) => q.action))?.id ?? null };
}

/* ---------- custom quotes on the Orders page (Task 13) ---------- */

/**
 * One open quote of GET /api/orders (`quotes`), amounts in minor units of its currency; `validUntil` a Madrid date. QB16:
 * `grossMinor` is the amount with the tax the billing row now gets (`vatPct`, the treatment's rate); both null without one.
 */
export type QuoteItem = {
  id: string; title: string; workflows: number | null; aiNodes: number | null; amountMinor: number; currency: Currency; deliveryDays: number | null;
  validUntil: string; expired: boolean; grossMinor: number | null; vatPct: number | null;
};

/** Email 9 and the quote row (board Emails #9: "Accept and pay"; the row's head is not on a board). */
export const QUOTE_COPY = {
  accept: 'Accept and pay',
  /** Not on the board: the Orders page quote row and its messages. */
  billing: 'Add your billing details first. Then accept the quote.',
  expired: 'This quote has expired. Write to us and we’ll send a new one.',
  accepted: 'You already accepted this quote.',
  failed: 'We couldn’t start the payment. Try again in a minute.',
} as const;

/** "14 workflows, 61 AI nodes" (email 9's table row). */
const countOf = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const quoteScope = (q: Pick<QuoteItem, 'workflows' | 'aiNodes'>): string =>
  [q.workflows === null ? null : countOf(q.workflows, 'workflow'), q.aiNodes === null ? null : countOf(q.aiNodes, 'AI node')].filter(Boolean).join(', ');
/** "15 working days" (email 9's Delivery row). */
export const quoteDelivery = (days: number): string => countOf(days, 'working day');

export interface QuoteCard {
  id: string;
  /** The element id ("quote-{id}") email 9's button links to. */
  anchor: string;
  head: string;
  title: string;
  scope: string;
  price: string;
  /** QB16: "{gross} incl. {rate}% VAT" under the price for an individual; null for a business or a 0% treatment. */
  privateGross: string | null;
  delivery: string | null;
  expired: boolean;
  /** The one action; none once the quote has expired. */
  action: { label: string } | null;
  /** The boxes "Accept and pay" waits for: the Terms (and the DPA for a business), and an individual's withdrawal consent. */
  agree: { dpa: boolean; consent: string | null };
}

/** `buyer` is GET /api/orders' `buyer`: null before billing details exist, which is shown as a business (the API asks for them first). */
export function quoteCardView(q: QuoteItem, buyer: BuyerKind | null = null): QuoteCard {
  const date = dayText(q.validUntil, true);
  return {
    id: q.id,
    anchor: `quote-${q.id}`,
    head: q.expired ? `Quote · expired ${date}` : `Quote · valid until ${date}`,
    title: q.title,
    scope: quoteScope(q),
    price: formatMinor(q.amountMinor, q.currency),
    privateGross: buyer === 'private' && q.grossMinor !== null && q.vatPct ? `${formatMinor(q.grossMinor, q.currency)} incl. ${q.vatPct}% VAT` : null,
    delivery: q.deliveryDays ? quoteDelivery(q.deliveryDays) : null,
    expired: q.expired,
    action: q.expired ? null : { label: QUOTE_COPY.accept },
    agree: { dpa: buyer !== 'private', consent: buyer === 'private' ? WITHDRAWAL_CONSENT.text : null },
  };
}

/* ---------- the inputs dialog (board Portal-Dialogs #1) ---------- */

/** Board Portal-Dialogs #1, verbatim. */
export const INPUTS_COPY = {
  consent: 'I confirm these inputs contain no personal or sensitive data, or that I have removed or anonymized it. I’m responsible for what I send.',
  dataTerms: 'Data terms',
  mix: 'Pick a mix: typical messages and a few unusual ones.',
  uploaded: 'Or uploaded files',
  uploadFiles: 'Upload files',
  remove: 'Remove',
  cancel: 'Cancel',
  /** Not on the board. */
  sending: 'Sending your files.',
  close: 'Close',
} as const;

export interface InputsDialogView { title: string; sub: string; ready: string; send: string; consent: string; mix: string }

/** The dialog's words for `order` with the files picked so far (their item counts). */
export function inputsDialogView(o: Pick<OrderDetail, 'number' | 'lines' | 'inputs'>, files: readonly { items: number }[]): InputsDialogView {
  const need = inputsNeeded(o);
  const one = o.lines.length === 1 ? o.lines[0]! : null;
  const n = files.reduce((a, f) => a + f.items, 0);
  return {
    title: one ? `Send past inputs for ${one.name}` : `Send past inputs for order #${o.number}`,
    sub: one
      ? `Order #${o.number}. We test the fixed copy on these and check it gives the same results.`
      : `Order #${o.number}. We run each fixed copy on these inputs and check it gives the same results.`,
    ready: `${n} ${n === 1 ? 'input' : 'inputs'} ready${n < need.min ? ` · ${rangeText(need)} needed` : ''}`,
    send: files.length ? `Send ${n} ${n === 1 ? 'input' : 'inputs'}` : 'Send inputs',
    consent: INPUTS_COPY.consent,
    mix: INPUTS_COPY.mix,
  };
}

/* ---------- the invoices table (board Portal, Invoices and billing) ---------- */

/** One row of GET /api/invoices (the brief's fields, plus what the table shows: the net amount, the order and its lines). */
export type InvoiceItem = {
  number: string; date: string; totalMinor: number; netMinor: number; currency: Currency; orderId: string; orderNumber: number; lines: string[];
  status?: OrderStatusName;
};

/** The table rows: amounts without VAT (the page says so), "#1042 · support-inbox" or "#1042 · 2 fixes". */
export function invoiceRows(items: readonly InvoiceItem[]) {
  return items.map((i) => ({
    anchor: `invoice-${i.orderId}`,
    number: i.number,
    date: dayText(i.date, true),
    order: `#${i.orderNumber} · ${i.lines.length === 1 ? i.lines[0] : fixes(i.lines.length)}`,
    amount: formatMinor(i.netMinor, i.currency),
    // The order's state (QA30): a refunded or cancelled order's invoice is not shown as "Paid".
    status: i.status === 'refunded' ? ORDERS_COPY.refunded : i.status === 'cancelled' ? ORDERS_COPY.cancelled : 'Paid',
    tone: (i.status === 'refunded' || i.status === 'cancelled' ? 'muted' : 'ac') as 'ac' | 'muted',
    pdf: `/api/invoices/${encodeURIComponent(i.orderId)}/pdf`,
    pdfLabel: 'PDF',
  }));
}

/* ---------- delivery outcomes and the saving (Task 9, catalogue section F) ---------- */

/** The fix taxonomy of the data catalogue (`fix_outcomes.fix_code`). */
export const FIX_CODES = ['memory-window', 'tool-description-trim', 'model-downgrade', 'prompt-caching', 'batching', 'trigger-debounce', 'dedupe', 'output-cap', 'routing', 'other'] as const;
export type FixCode = (typeof FIX_CODES)[number];
/** Model providers the spend proof names (`orders.spend_provider`). */
export const SPEND_PROVIDERS = ['openai', 'anthropic', 'google', 'other'] as const;
export type SpendProvider = (typeof SPEND_PROVIDERS)[number];

/** The measurement Ros enters: the week before go-live, then one entry per week after. Money in minor units of the order's currency. */
export type MeasurementInput = { weekBeforeMinor: number; runsBefore: number; weeks: { costMinor: number; runs: number }[] };

export interface SavingView {
  /** Terms §9 total over the weeks measured, rounded once to minor units. */
  savedMinor: number;
  /** The total averaged over the weeks measured (0 with none). */
  savedPerWeekMinor: number;
  /** Weeks until the saving pays back `netMinor`, rounded up; null when nothing is saved. */
  paybackWeeks: number | null;
  weeksMeasured: number;
}

/**
 * The saving as terms §9 measures it: Σ (cost per run before − cost per run in the week) × runs in that week, where cost per
 * run = cost ÷ runs in floating point; the sum is rounded once. A week with no runs adds nothing. Without runs before there is
 * no cost per run to compare with, so nothing is saved.
 */
export function savingView(m: MeasurementInput, netMinor: number): SavingView {
  const before = m.runsBefore > 0 ? m.weekBeforeMinor / m.runsBefore : null;
  let sum = 0;
  if (before !== null) for (const w of m.weeks) if (w.runs > 0) sum += (before - w.costMinor / w.runs) * w.runs;
  const n = m.weeks.length;
  const savedMinor = Math.round(sum) + 0;
  const savedPerWeekMinor = n ? Math.round(sum / n) + 0 : 0;
  return { savedMinor, savedPerWeekMinor, paybackWeeks: savedPerWeekMinor > 0 ? Math.max(1, Math.ceil(netMinor / savedPerWeekMinor)) : null, weeksMeasured: n };
}

/* ---------- cancelling before inputs (terms §10) and the guarantee claim (terms §9, board Portal-Delivery #3), Task 11 ---------- */

/** Not on the board: the card's cancel control and its question. */
export const CANCEL_COPY = {
  label: 'Cancel order',
  yes: 'Cancel and refund',
  no: 'Keep the order',
  failed: 'We couldn’t cancel the order just now. Try again in a minute.',
  /** 409 inputs_received: the inputs arrived meanwhile (terms §10: no cancel after that). */
  tooLate: 'We’ve received your inputs, so you can’t cancel this order anymore.',
} as const;

/** Statuses an order can be cancelled from, before any input arrives (P14). */
export const CANCEL_STATUSES: readonly OrderStatusName[] = ['paid', 'data_requested'];

/** The client may cancel: paid or data requested, and no input sent yet (terms §10). The server checks again under the lock. */
export const cancellable = (o: Pick<OrderDetail, 'status' | 'inputsReceivedAt' | 'files'>): boolean =>
  CANCEL_STATUSES.includes(o.status) && o.inputsReceivedAt === null && !o.files.some((f) => f.kind === 'input');

/* ---------- withdrawal by a private person (plan 3b, Task 6; art. 11a CRD) ---------- */

/** "Withdraw from contract" and its confirm step (copy-task-6.md). The label is the statutory wording. */
export const WITHDRAW_COPY = {
  label: 'Withdraw from contract',
  until: (date: string) => `You can withdraw until ${date}.`,
  title: (n: number) => `Withdraw from order #${n}?`,
  bodyFull: 'We’ll cancel the order and refund the full amount within 14 days.',
  bodyShare: 'We’ll stop the work, cancel the order and refund the price of the work we haven’t done yet within 14 days. We’ll email you the amount.',
  sendTo: (email: string, name: string) => `We’ll send the confirmation to ${email}. Name on the order: ${name}.`,
  yes: 'Confirm withdrawal',
  no: 'Keep the order',
  /** 409 not_withdrawable. */
  tooLate: 'You can’t withdraw from this order anymore. Either the 14 days have passed or we’ve delivered the work.',
  failed: 'We couldn’t record that just now. Try again, or email legal@datonum.com.',
} as const;

/** The withdraw control while withdrawUntil() has not passed at `now`; the refund wording follows whether any input arrived. */
function withdrawView(o: OrderDetail, email: string, now: number): OrderCard['withdraw'] {
  const until = withdrawUntil(o);
  if (until === null || now > until) return null;
  const noInputs = o.inputsReceivedAt === null && !o.files.some((f) => f.kind === 'input');
  return {
    label: WITHDRAW_COPY.label,
    until: WITHDRAW_COPY.until(dayText(withdrawalEndDate(o.paidAt!), true)),
    title: WITHDRAW_COPY.title(o.number),
    body: noInputs ? WITHDRAW_COPY.bodyFull : WITHDRAW_COPY.bodyShare,
    sendTo: WITHDRAW_COPY.sendTo(email, o.buyerName),
    yes: WITHDRAW_COPY.yes,
    no: WITHDRAW_COPY.no,
  };
}

/** What is left to refund, VAT included: the total less the refunds already made or under way. */
export const refundable = (o: Pick<OrderDetail, 'totalMinor' | 'refundedMinor'>): number => Math.max(0, o.totalMinor - (o.refundedMinor ?? 0));

export type ClaimReason =
  | 'not-s-or-m' | 'not-offered' | 'spend-unchecked' | 'spend-below' | 'late-go-live' | 'never-live' | 'too-early' | 'window-closed' | 'saved-enough'
  | 'already-refunded';

/**
 * What claimEligibility reads of an order: the row; the §9 sum of its measurement (savingView's savedMinor) or null, and how
 * many weeks after go-live that measurement has; whether a guarantee refund was already made or is under way.
 */
export type ClaimOrder = {
  status: OrderStatusName; liveAt: number | null; guaranteeVoid: string | null; spendProofChecked: boolean | null; spendProofMonthlyMinor: number | null;
  savedMinor: number | null; measuredWeeks: number; guaranteeRefunded: boolean;
  /** The guarantee period the order was sold with (plan 4: orders.guarantee_days, 90 by default). */
  guaranteeDays: number;
};
/**
 * What claimEligibility reads of a line. `amountMinor` is the line's price, ex. VAT; `guaranteeMinMinor` the monthly spend the
 * line's guarantee needed when it was sold (order_lines.guarantee_min_minor, W3), null when its size had none.
 */
export type ClaimLine = { size: string; amountMinor: number; taxMinor: number; guaranteeOffered: boolean; guaranteeMinMinor: number | null };

const DAY_MS = 86_400_000;
/** Terms §9: the refund is asked for within this many days after the guarantee period ends (W5). */
export const CLAIM_AFTER_DAYS = 30;
/** Terms §9: the saving is measured over the order's guarantee period from going live (90 days by default): the claim opens then. */
export const claimOpensDays = (o: { guaranteeDays: number }): number => o.guaranteeDays;
/** The claim window closes CLAIM_AFTER_DAYS after the period (day 120 for 90 days). */
export const claimClosesDays = (o: { guaranteeDays: number }): number => o.guaranteeDays + CLAIM_AFTER_DAYS;
/** Weeks of measurement that cover the period (13 weeks for 90 days): fewer, and the saving is left to the admin (QA36). */
export const claimFullWeeks = (o: { guaranteeDays: number }): number => Math.ceil(o.guaranteeDays / 7);

const isSM = (size: string) => size === 'S' || size === 'M';

/**
 * The lines the guarantee covers (terms §9): S or M, the guarantee offered when ordered, and the monthly spend the checked
 * provider invoice shows at or above the line's own minimum, frozen when it was sold (W3: a Save never moves an open
 * guarantee). Compared in whole units, as guaranteeCovered does. Without a confirmed spend none are covered.
 */
export function coveredLines<L extends ClaimLine>(o: Pick<ClaimOrder, 'spendProofChecked' | 'spendProofMonthlyMinor'>, lines: readonly L[]): L[] {
  if (o.spendProofChecked !== true || o.spendProofMonthlyMinor === null) return [];
  const spend = Math.round(o.spendProofMonthlyMinor / 100) * 100;
  return lines.filter((l) => isSM(l.size) && l.guaranteeOffered && l.guaranteeMinMinor !== null && spend >= l.guaranteeMinMinor);
}

/** The guarantee refund of an order: what was paid for the covered fixes, VAT included (their net plus their tax, P7). */
export const coveredGross = (lines: readonly ClaimLine[]): number => lines.reduce((a, l) => a + l.amountMinor + l.taxMinor, 0);

/**
 * Terms §9, condition by condition. "If an S or M fix does not save its price within 90 days of going live, we refund the
 * price of that fix. L fixes have no payback guarantee":
 *   - not-s-or-m: the order has no S or M fix;
 *   - not-offered: no S or M line carried the guarantee when ordered (the spend known then was below the threshold);
 *   - spend-unchecked / spend-below: "your model spend, shown by a provider invoice when you ordered, was $300 or more a month
 *     for an S fix, or $1,000 or more a month for an M fix": the admin has not confirmed the invoice, or the confirmed spend
 *     is below the threshold of every offered line;
 *   - never-live / late-go-live: "you put the fixed workflow live within 14 days of delivery and clicked 'It's live'";
 *   - too-early / window-closed: "you ask for the refund within 30 days after day 90": from day 90 to day 120 after going live (the order's own period: from claimOpensDays to claimClosesDays);
 *   - saved-enough: the saving (the §9 sum: cost per run before minus cost per run in each week, times that week's runs,
 *     added up) reached the price of the covered fixes, ex. VAT. Judged only for an order of one line (QA34: the measurement
 *     is per order, §9 per fix) and only once the weeks entered cover the guarantee period (claimFullWeeks, QA36). Otherwise it is
 *     not judged here (`savingChecked: false`) and the admin checks the saving from the provider invoices;
 *   - already-refunded: one guarantee refund per order (QA36): a claim was refunded, or a guarantee refund was made or is
 *     under way.
 * The conditions a page cannot check (the workflow left unchanged, the invoices sent) stay with the admin, who refunds by hand.
 * Every reason that applies is listed. Only an order measuring or done can be eligible (refunded and cancelled never are).
 */
export function claimEligibility(o: ClaimOrder, lines: readonly ClaimLine[], now: number): { eligible: boolean; reasons: ClaimReason[]; savingChecked: boolean } {
  const reasons: ClaimReason[] = [];
  const sm = lines.filter((l) => isSM(l.size));
  const offered = sm.filter((l) => l.guaranteeOffered);
  if (!sm.length) reasons.push('not-s-or-m');
  else if (!offered.length) reasons.push('not-offered');
  const covered = coveredLines(o, offered);
  if (offered.length) {
    if (o.spendProofChecked !== true || o.spendProofMonthlyMinor === null) reasons.push('spend-unchecked');
    else if (!covered.length) reasons.push('spend-below');
  }
  if (o.guaranteeVoid === 'late_go_live') reasons.push('late-go-live');
  if (o.liveAt === null || o.guaranteeVoid === 'never_live') reasons.push('never-live');
  if (o.liveAt !== null) {
    if (now < o.liveAt + claimOpensDays(o) * DAY_MS) reasons.push('too-early');
    else if (now > o.liveAt + claimClosesDays(o) * DAY_MS) reasons.push('window-closed');
  }
  const priced = covered.length ? covered : offered;
  const savingChecked = priced.length > 0 && lines.length === 1 && o.measuredWeeks >= claimFullWeeks(o);
  if (savingChecked) {
    const price = priced.reduce((a, l) => a + l.amountMinor, 0);
    if ((o.savedMinor ?? 0) >= price) reasons.push('saved-enough');
  }
  if (o.guaranteeRefunded) reasons.push('already-refunded');
  return { eligible: reasons.length === 0 && (o.status === 'measuring' || o.status === 'done'), reasons, savingChecked };
}

/** The claim inputs of an order as the Orders page has it. */
export const claimInput = (o: OrderDetail): { order: ClaimOrder; lines: ClaimLine[] } => ({
  order: {
    status: o.status, liveAt: o.liveAt, guaranteeVoid: o.guaranteeVoid ?? null, spendProofChecked: o.spendProofChecked ?? null,
    spendProofMonthlyMinor: o.spendProofMonthlyMinor ?? null, savedMinor: o.savedMinor ?? null, measuredWeeks: o.measuredWeeks ?? 0,
    guaranteeRefunded: o.guaranteeRefunded ?? false, guaranteeDays: o.guaranteeDays,
  },
  lines: o.lines.map((l) => ({ size: l.size, amountMinor: l.amountMinor, taxMinor: l.taxMinor, guaranteeOffered: l.guarantee.offered, guaranteeMinMinor: l.guarantee.minMinor })),
});

/** Board Portal-Delivery #3, verbatim where the board has the words. The board's "Example figures" tag is the mock's. */
export const CLAIM_COPY = {
  open: 'Ask for your money back',
  days: 'Days since it went live',
  saved: 'Saved so far, from your invoices',
  price: 'Price of the fix',
  /** Not on the board: several covered fixes. */
  prices: 'Price of the fixes',
  spend: 'Your monthly model spend',
  message: 'Anything you want to tell us?',
  optional: 'Optional',
  cancel: 'Cancel',
  submit: 'Request refund',
  keep: 'You keep the fixed workflow.',
  close: 'Close',
  /** Not on the board. */
  sending: 'Sending your request.',
  failed: 'We couldn’t send your request just now. Try again in a minute.',
  notEligible: 'The payback guarantee no longer applies to this order.',
} as const;

/** Not on the board (QA36): the weeks entered do not cover the guarantee period (`days`), so the saving is checked by hand. */
export const claimUncheckedText = (days: number): string => `Ask for your money back and we’ll check your provider invoices for the ${days} days.`;

/** Longest message with a claim (the API refuses more). */
export const MAX_CLAIM_MESSAGE = 2000;

export interface ClaimView {
  title: string;
  sub: string;
  rows: { label: string; value: string }[];
  note: string;
  /** The refund amount inside `note` (the board sets it in bold figures); `note` may not name it (the unchecked variant). */
  refund: string;
  message: string;
  optional: string;
  cancel: string;
  submit: string;
  keep: string;
}

/**
 * The claim panel (board Portal-Delivery #3), or null when it is not shown: the order is not eligible (claimEligibility,
 * computed from `now`, the page load or the order's event: never on a timer) or a claim is already open. The four figures:
 * days since going live, the §9 sum so far, the price of the covered fixes (ex. VAT) and the size threshold the checked
 * spend meets. The refund is what was paid for the covered fixes, VAT included, never more than is left to refund. The
 * board's sentence ("The fix saved less than its price in 90 days…") only when the saving was judged; otherwise the plain
 * promise to check the invoices (QA36).
 */
export function claimView(o: OrderDetail, now: number): ClaimView | null {
  if (o.claim?.status === 'open') return null;
  const { order, lines } = claimInput(o);
  const check = claimEligibility(order, lines, now);
  if (!check.eligible) return null;
  const covered = coveredLines(order, lines);
  const price = covered.reduce((a, l) => a + l.amountMinor, 0);
  const refund = Math.min(coveredGross(covered), refundable(o));
  // The minimum spend each covered line was sold with (W3), in whole units.
  const threshold = Math.max(...covered.map((l) => (l.guaranteeMinMinor ?? 0) / 100));
  const one = o.lines.length === 1 ? o.lines[0]! : null;
  const net = formatMinor(o.netMinor, o.currency);
  const what = one ? `${one.name.replace(/\.json$/i, '')} · Size ${one.size} · ${net}` : `${fixes(o.lines.length)} · ${net}`;
  const days = Math.floor((now - o.liveAt!) / DAY_MS);
  return {
    title: CLAIM_COPY.open,
    sub: `Order #${o.number} · ${what}. Paid ${dayOf(o.paidAt ?? o.createdAt)}, live ${dayOf(o.liveAt!)}.`,
    rows: [
      { label: CLAIM_COPY.days, value: `${days} of ${claimOpensDays(order)}` },
      { label: CLAIM_COPY.saved, value: formatMinor(Math.max(0, o.savedMinor ?? 0), o.currency) },
      { label: covered.length === 1 ? CLAIM_COPY.price : CLAIM_COPY.prices, value: formatMinor(price, o.currency) },
      { label: CLAIM_COPY.spend, value: `${formatPrice(threshold, o.currency)}+ · checked` },
    ],
    note: check.savingChecked
      ? `The fix saved less than its price in ${claimOpensDays(order)} days, so the guarantee applies. We refund ${formatMinor(refund, o.currency)} to the card you paid with, within ${REFUND_DAYS} working days.`
      : claimUncheckedText(claimOpensDays(order)),
    refund: formatMinor(refund, o.currency),
    message: CLAIM_COPY.message,
    optional: CLAIM_COPY.optional,
    cancel: CLAIM_COPY.cancel,
    submit: CLAIM_COPY.submit,
    keep: CLAIM_COPY.keep,
  };
}
