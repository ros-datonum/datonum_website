// Pure view logic for orders (plan 3): the order dialog (board Portal-Dialogs #2) now; the orders page and the saving view
// join it in Tasks 8 and 10. No DOM, no import.meta, never config/features or portalView (P10): the API may import it.
// Every order amount goes through formatMinor (P23); "[n]" comes from DELIVERY_DAYS and "[Exact terms to confirm]" from the
// guarantee copy in quoteView.ts.
import { DELIVERY_DAYS, DISCOUNTS } from '../config/pricing';
import { hotspotLabel } from './scanView';
import { GUARANTEE, formatMinor, guaranteeIfLine, type Size } from './quoteView';
import type { Currency } from './scanner/summary';

export type TaxKind = 'not-subject' | 'reverse-charge' | 'spanish-vat';
export type SpendBasis = 'estimate' | 'n8n' | 'stated';

/** One priced line of `serverQuote()` (worker/lib/pricing.ts), in minor units of the order's currency. */
export type ServerQuoteLine = {
  workflowId: string; name: string; size: Size; unitMinor: number; discountPct: number; amountMinor: number; taxMinor: number;
  guarantee: { minMinor: number | null; offered: boolean; basis: SpendBasis | null; monthlyMinor: number | null };
};
/** What POST /api/orders/quote returns; the order frozen by POST /api/orders carries the same numbers. */
export type ServerQuote = {
  lines: ServerQuoteLine[]; subtotalMinor: number; discountPct: number; netMinor: number;
  tax: { kind: TaxKind; ratePct: 0 | 21; note: string | null }; taxMinor: number; totalMinor: number;
};

/** Board Portal-Dialogs #2, verbatim where the board has the words. */
export const ORDER_COPY = {
  sub: 'We fix a copy of each workflow, test it on your past inputs, and check the saving on your invoice.',
  noDiscount: `Volume discount starts at ${DISCOUNTS[0]!.from} workflows`,
  total: 'Total, one-time',
  nextTitle: 'What happens next',
  terms: { before: 'I agree to the ', terms: 'Terms', mid: ' and the ', dpa: 'Data Processing Agreement', after: '.' },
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

/** "[n]" in "You get each fixed copy in [n] working days": one size's days, or the range over the sizes ordered. */
export function deliveryDaysText(sizes: readonly Size[]): string {
  const bounds = sizes.map((s) => DELIVERY_DAYS[s].split(/[–-]/).map(Number));
  const low = Math.min(...bounds.map((b) => b[0]!));
  const high = Math.max(...bounds.map((b) => b[b.length - 1]!));
  return low === high ? String(low) : `${low}–${high}`;
}

/** What the opener knows about each workflow (the portal row or the report's detail). */
export type DialogRow = { id: string; name: string; nodes: number; hotspots: number };
/** The saved billing details the dialog needs. The order is priced in their currency (QA19). */
export type DialogBilling = { companyName: string; country: string; vatId: string | null; viesValid: boolean | null };

export interface OrderDialogView {
  title: string;
  sub: string;
  lines: { workflowId: string; name: string; size: Size; meta: string; amount: string; guarantee: { offered: boolean; text: string } | null }[];
  discount: { label: string; value: string };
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
}

const VIES_PENDING = 'We couldn’t check your VAT number just now, so 21% Spanish VAT applies. We’ll check it again when you order.';
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

export function orderDialogView(q: ServerQuote, rows: readonly DialogRow[], billing: DialogBilling, currency: Currency): OrderDialogView {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const lines = q.lines.map((l) => {
    const r = byId.get(l.workflowId);
    const ifLine = guaranteeIfLine(l.size, currency);
    return {
      workflowId: l.workflowId,
      name: r?.name ?? l.name,
      size: l.size,
      meta: r ? `${r.nodes} ${plural(r.nodes, 'node', 'nodes')} · ${hotspotLabel(r.hotspots)}` : '',
      amount: formatMinor(l.unitMinor, currency),
      guarantee: l.guarantee.offered ? { offered: true, text: GUARANTEE.label } : ifLine ? { offered: false, text: ifLine } : null,
    };
  });
  const vatApplies = q.tax.kind === 'spanish-vat';
  const viesPending = vatApplies && billing.country !== 'ES' && !!billing.vatId && billing.viesValid === null;
  return {
    title: orderTitle(q.lines.length),
    sub: ORDER_COPY.sub,
    lines,
    discount: q.discountPct > 0
      ? { label: `${q.discountPct}% volume discount applied`, value: `−${formatMinor(q.subtotalMinor - q.netMinor, currency)}` }
      : { label: ORDER_COPY.noDiscount, value: '—' },
    vat: vatApplies ? { label: `VAT ${q.tax.ratePct}%`, value: formatMinor(q.taxMinor, currency) } : null,
    total: { label: ORDER_COPY.total, sub: `${vatApplies ? 'incl.' : 'ex.'} VAT · ${currency}`, value: formatMinor(q.totalMinor, currency) },
    taxNote: vatApplies ? (viesPending ? VIES_PENDING : null) : q.tax.note,
    next: {
      title: ORDER_COPY.nextTitle,
      steps: [
        'You pay on the next screen. Card, Apple Pay or Google Pay.',
        'We ask for 10–20 past inputs for each workflow.',
        `You get each fixed copy in ${deliveryDaysText(q.lines.map((l) => l.size))} working days, then we measure the saving.`,
      ],
    },
    refund: q.lines.some((l) => l.guarantee.offered) ? GUARANTEE.refund : null,
    spendField: q.lines.some((l) => l.guarantee.minMinor !== null && !l.guarantee.offered),
    invoiceTo: `Invoice to ${billing.companyName}`,
  };
}

/** The dialog's message for a failed quote or order request (error codes from worker/routes/orders.ts). */
export function quoteErrorText(code: string): string {
  if (code === 'billing_required') return 'Add your billing details first. We need them for the invoice.';
  if (code === 'not_found') return 'We couldn’t find one of these workflows. It may have been removed.';
  if (code === 'not_orderable') return 'One of these workflows has no fix we can offer at a fixed price.';
  if (code === 'currency_mismatch') return 'Prices changed since this page loaded. Reload to see them.';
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
  subtotalMinor: number; discountPct: number; netMinor: number; taxKind: TaxKind; taxRatePct: number; taxMinor: number; totalMinor: number;
  companyName: string; billingEmail: string;
  createdAt: number; paidAt: number | null; inputsRequestedAt: number | null; inputsReceivedAt: number | null; dueDate: string | null;
  deliveredAt: number | null; liveAt: number | null; measureUntil: number | null; doneAt: number | null; refundedAt: number | null; cancelledAt: number | null;
  lines: {
    id: number; workflowId: string | null; kind: 'fix' | 'custom'; name: string; size: Size | 'custom'; unitMinor: number; discountPct: number; amountMinor: number; taxMinor: number;
    guarantee: { offered: boolean; minMinor: number | null; basis: SpendBasis | null; monthlyMinor: number | null };
  }[];
  events: { at: number; from: OrderStatusName | null; to: OrderStatusName }[];
  files: { id: string; kind: 'input' | 'fixed' | 'report' | 'spend_proof'; name: string; size: number; items: number | null; createdAt: number }[];
};

/** What the Orders page shows after Stripe sends the client back. `error`: the payment could not be checked. */
export type PaymentState = 'paid' | 'pending' | 'not_paid' | 'cancelled' | 'error';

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
  cancelled: 'Payment cancelled',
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
} as const;

/** Statuses that mean the order is paid ("Payment received"); `cancelled` and `refunded` never do. */
export const PAID_STATUSES: readonly OrderStatusName[] = ['paid', 'data_requested', 'in_progress', 'delivered', 'measuring', 'done'];

/** What a status the stream (or a reread) reports means for the return banner: paid, not paid, or still waiting. */
export function paymentStateFor(status: OrderStatusName): PaymentState | null {
  if (PAID_STATUSES.includes(status)) return 'paid';
  if (status === 'cancelled' || status === 'refunded') return 'not_paid';
  return null;
}

/** Where "See the order" goes from outside the Orders page (the dialog). */
export const orderHref = (orderId: string): string => `/account/orders#order-${orderId}`;

const fixes = (n: number) => `${n} ${n === 1 ? 'fix' : 'fixes'}`;

/** Where the invoice link goes: Invoices and billing (Task 8 lists the invoices there, with the PDF). */
export const INVOICES_HREF = '/account/billing';

/**
 * The return banner for `state`; `order` fills the order line, the amounts and "[n]" (null while it could not be read).
 * `invoiced`: the invoice exists (the order's `invoice` event arrived, or the read said so) → "See the invoice" when paid.
 */
export function paymentView(state: PaymentState, order: OrderDetail | null, invoiced = false): PaymentView {
  const total = order ? formatMinor(order.totalMinor, order.currency) : '';
  const anchor = order ? `#order-${order.id}` : '#';
  const back = { label: PAYMENT_COPY.back, href: '/account' };
  const base = { need: null, actions: [], link: null, invoice: null, foot: null };
  if (state === 'paid') {
    const sizes = (order?.lines ?? []).map((l) => l.size).filter((s): s is Size => s !== 'custom');
    const when = sizes.length ? `, and delivery takes ${deliveryDaysText(sizes)} working days from then` : '';
    return {
      ...base, state, tone: 'ok', title: PAYMENT_COPY.paid,
      text: order ? `Order #${order.number} · ${fixes(order.lines.length)} · ${total}. The receipt is on its way to ${order.billingEmail}.` : '',
      need: {
        title: PAYMENT_COPY.needTitle,
        text: `Send 10–20 past inputs for each workflow. The work starts when they arrive${when}.`,
        action: { label: PAYMENT_COPY.sendInputs, href: anchor },
      },
      link: { label: PAYMENT_COPY.seeOrder, href: anchor },
      invoice: invoiced || order?.invoiceIssued ? { label: PAYMENT_COPY.seeInvoice, href: INVOICES_HREF } : null,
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
