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
  /** Past inputs the fixed copy was tested on (all gave the same results, P40); null until delivered. */
  testedOn: number | null;
  /** The measurement behind the result, once the order is done; null before, and for an order closed without one. */
  result: MeasurementInput | null;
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

/** Where an order's invoice link goes: its entry in the invoices table on Invoices and billing (Task 8), with the PDF. */
export const invoiceHref = (orderId: string): string => `/account/billing#invoice-${orderId}`;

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

/** Largest uploaded file (R13): one file per request, at most this many bytes. */
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
/** Past inputs: n8n execution exports and plain lists. */
export const INPUT_EXTS = ['json', 'csv', 'txt'] as const;
/** The provider invoice for the payback guarantee (spend proof). */
export const PROOF_EXTS = ['pdf', 'png', 'jpg'] as const;
export type InputExt = (typeof INPUT_EXTS)[number];
export type ProofExt = (typeof PROOF_EXTS)[number];
/** Spend-proof files per order at most (QA30). */
export const MAX_PROOF_FILES = 5;
/** Past inputs the fix is tested on, per workflow (board: "10–20 needed"). */
export const INPUTS_NEEDED = { min: 10, max: 20 } as const;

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

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const PHONES = [/(?:\+|\b00)\d{1,3}(?:[ .-]?\(?\d{1,4}\)?){2,5}/g, /\(\d{3}\)\s?\d{3}[ .-]\d{4}\b/g, /\b\d{3}[.-]\d{3}[.-]\d{4}\b/g];

/** What in a text looks like personal data (a warning in the dialog; it never blocks a send). */
export function personalDataHints(text: string): ('email' | 'phone')[] {
  const out: ('email' | 'phone')[] = [];
  if (EMAIL.test(text)) out.push('email');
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

/** Messages for a refused upload (the dialog and the orders page). */
export const UPLOAD_COPY = {
  tooLarge: 'This file is over 8 MB. Split it into smaller files.',
  inputType: 'Use a .json, .csv or .txt file.',
  proofType: 'Use a PDF, PNG or JPG file.',
  badJson: 'This file isn’t valid JSON.',
  tooMany: 'You’ve sent a lot of files in the last hour. Try again later.',
  closed: 'This order no longer takes new files.',
  tooManyProofs: 'You’ve added the maximum of 5 files to this order.',
  failed: 'We couldn’t send this file just now. Try again in a minute.',
} as const;

/** The message for an upload error code from the API. */
export function uploadErrorText(code: string, kind: 'input' | 'proof' = 'input'): string {
  if (code === 'too_large') return UPLOAD_COPY.tooLarge;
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

/** Board Portal, Orders, verbatim where the board has the words. */
export const ORDERS_COPY = {
  inputsOne: 'We need 10–20 past inputs for this workflow',
  /** Not on the board: an order of several workflows. */
  inputsMany: 'We need 10–20 past inputs for each workflow',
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
  cancelled: 'Cancelled',
  refunded: 'Refunded',
  /** Board Portal-Delivery #1, the button. */
  live: 'It’s live',
  /** Board Portal-Delivery #2, the button. */
  resultPdf: 'Result as PDF',
  /** Not on the board: "It’s live" could not be saved. */
  liveFailed: 'We couldn’t save that. Try again in a minute.',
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
  /** Board Portal-Delivery #1, "Put it live": the import steps, "It’s live" and "Write to us". Only while the order is delivered. */
  live: { title: string; steps: { text: string; sub: string | null }[]; action: string; help: { label: string; href: string } } | null;
  /** Board Portal-Delivery #2, the result: only for a done order that was measured. */
  result: ResultCard | null;
  /** The spend proof (P15, QA28): an S or M line that carries the guarantee, before delivery. */
  proof: { title: string; text: string; files: FileLink[]; action: string } | null;
  pay: { label: string } | null;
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

export function orderCardView(o: OrderDetail, opts: { n8n: boolean }): OrderCard {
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
    title: one ? `${one.name} · Size ${one.size} · ${net}` : `${fixes(o.lines.length)} · ${net}`,
    lines: one ? [] : o.lines.map((l) => `${l.name} · Size ${l.size}`),
    status,
    timeline,
    inputs: o.status === 'data_requested' && inputFiles.length === 0
      ? { title: one ? ORDERS_COPY.inputsOne : ORDERS_COPY.inputsMany, text: opts.n8n ? ORDERS_COPY.inputsText : ORDERS_COPY.inputsTextNoN8n, action: ORDERS_COPY.upload }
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
    live: o.status === 'delivered' ? { title: LIVE_STEPS.title, steps: LIVE_STEPS.steps, action: ORDERS_COPY.live, help: { label: LIVE_STEPS.help, href: writeToUsHref(o.number) } } : null,
    result: o.status === 'done' && o.result && o.result.weeks.length ? resultCard(o, names, deliverables.find((f) => f.kind === 'report') ?? null) : null,
    proof: guaranteed && PROOF_STATUSES.includes(o.status) && o.deliveredAt === null
      ? { title: ORDERS_COPY.proofTitle, text: ORDERS_COPY.proofText, files: proofs.map((f) => ({ id: f.id, name: f.name, href: fileHref(o.id, f.id) })), action: ORDERS_COPY.proofAction }
      : null,
    pay: o.status === 'pending_payment' ? { label: PAYMENT_COPY.cont } : null,
  };
}

/* ---------- delivery, "It's live" and the result (boards Portal-Delivery #1 and #2) ---------- */

/** "a", "a and b", "a, b and c". */
export const nameList = (names: readonly string[]): string => (names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** Where "Write to us" goes. */
export const SUPPORT_EMAIL = 'hello@datonum.com';
/** "Something doesn’t work? Write to us": a mailto with the order number in the (URL-encoded) subject. */
export const writeToUsHref = (orderNumber: number): string => `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(`Order #${orderNumber}: something doesn’t work`)}`;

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

/** The payback guarantee runs this many days (GUARANTEE.refund: "in 90 days"). */
const GUARANTEE_DAYS = 90;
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
  // "Well inside the 90 days" only where the guarantee applies and the payback is under half the window.
  const inside = guaranteed && f.paybackWeeks !== null && f.paybackWeeks * 7 * 2 <= GUARANTEE_DAYS ? `, well inside the ${GUARANTEE_DAYS} days` : '';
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
export function pageActions(cards: readonly OrderCard[]): { primary: string | null } {
  return { primary: (cards.find((c) => c.inputs) ?? cards.find((c) => c.live) ?? cards.find((c) => c.pay))?.id ?? null };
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
export function inputsDialogView(o: Pick<OrderDetail, 'number' | 'lines'>, files: readonly { items: number }[]): InputsDialogView {
  const one = o.lines.length === 1 ? o.lines[0]! : null;
  const n = files.reduce((a, f) => a + f.items, 0);
  return {
    title: one ? `Send past inputs for ${one.name}` : `Send past inputs for order #${o.number}`,
    sub: one
      ? `Order #${o.number}. We test the fixed copy on these and check it gives the same results.`
      : `Order #${o.number}. We run each fixed copy on these inputs and check it gives the same results.`,
    ready: `${n} ${n === 1 ? 'input' : 'inputs'} ready${n < INPUTS_NEEDED.min ? ` · ${INPUTS_NEEDED.min}–${INPUTS_NEEDED.max} needed` : ''}`,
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
