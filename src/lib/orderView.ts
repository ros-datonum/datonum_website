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
