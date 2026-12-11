// Pure view logic for the portal (boards Portal and Portal-Empty): table rows, the selection line, empty states and the
// side navigation. No DOM here, so it is unit-tested; the <portal-app> island renders it.
import type { WorkflowRow } from './api';
import { hotspotCards, hotspotLabel, type Entry } from './scanView';
import type { Estimate } from './scanner/estimate';
import { quote, type Currency, type Quote } from './scanner/summary';
import type { ScanResult } from './scanner/scan';
import { DISCOUNTS, DISCOUNTS_CONFIRMED } from '../config/pricing';
import { FEATURES } from '../config/features';
import { formatPrice } from './quoteView';

export interface RowView {
  id: string; name: string; nodes: string; source: string; found: string; hasHotspots: boolean; size: string | null; price: string;
  /** Checkbox enabled: there is something to fix and it is not a duplicate. */
  selectable: boolean;
  /** Set when the row is the same workflow as an older one: `of` is that one's name. */
  duplicate: { of: string } | null;
  reportHref: string;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "4 Dec" (UTC day, so a row shows the same date everywhere). */
export const shortDate = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
const DASH = '—';

/** The displayed name of a row: the file name for an upload. */
const label = (r: WorkflowRow) => r.fileName || r.name;

function view(r: WorkflowRow, byId: Map<string, WorkflowRow>, currency: Currency): RowView {
  const original = r.duplicateOf ? byId.get(r.duplicateOf) : undefined;
  const noAi = r.size === null;
  const fixable = !noAi && r.hotspots > 0;
  const own = r.price[currency];
  const text = own !== null ? formatPrice(own, currency) : r.price.USD !== null ? formatPrice(r.price.USD, 'USD') : DASH;
  return {
    id: r.id,
    name: label(r),
    nodes: `${r.nodes} ${plural(r.nodes, 'node', 'nodes')}`,
    source: `${r.source === 'n8n' ? 'n8n · synced' : 'Uploaded'} ${shortDate(r.scannedAt)}`,
    found: noAi ? 'No AI nodes' : r.hotspots > 0 ? hotspotLabel(r.hotspots) : 'No cost hotspots',
    hasHotspots: r.hotspots > 0,
    size: noAi ? null : r.size === 'custom' ? 'Custom' : r.size,
    price: !fixable ? DASH : r.size === 'custom' ? 'Custom' : text,
    selectable: fixable && !original,
    duplicate: original ? { of: label(original) } : null,
    reportHref: `/account/report?id=${encodeURIComponent(r.id)}`,
  };
}

/** Table rows in list order; workflows with no AI nodes are kept apart, behind a toggle. */
export function rowsFor(rows: readonly WorkflowRow[], currency: Currency): { shown: RowView[]; noAi: RowView[] } {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const shown: RowView[] = [];
  const noAi: RowView[] = [];
  for (const r of rows) (r.size === null ? noAi : shown).push(view(r, byId, currency));
  return { shown, noAi };
}

/** The quote of the selected rows (volume discount from `DISCOUNTS`). */
export function quoteFor(selected: readonly WorkflowRow[], currency: Currency): Quote {
  return quote(
    selected.map((r) => ({ name: label(r), result: { size: r.size, hotspots: Array(r.hotspots).fill(null) } as unknown as ScanResult })),
    currency,
  );
}

const PENDING = DISCOUNTS_CONFIRMED ? '' : ' [to confirm]';

/** "2 selected · $1,380 · volume discount starts at 3 workflows"; with a discount: "3 selected · $1,421 · 10% volume discount applied". */
export function selectionLine(selected: number, q: Quote, currency: Currency): string {
  const priced = q.lines.filter((l) => l.price !== null).length;
  const parts = [`${selected} selected`];
  if (priced > 0) parts.push(formatPrice(q.total, currency) + (q.custom ? ' + custom quote' : ''));
  else if (q.custom) parts.push('custom quote');
  if (q.custom && priced === 0) return parts.join(' · ');
  if (q.discountPct > 0) parts.push(`${q.discountPct}% volume discount applied${PENDING}`);
  else if (priced > 0) parts.push(`volume discount starts at ${DISCOUNTS[0]!.from} workflows${PENDING}`);
  return parts.join(' · ');
}

/** "Order 2 fixes · $1,380". */
export const orderLabel = (selected: number, q: Quote, currency: Currency): string =>
  `Order ${selected} ${plural(selected, 'fix', 'fixes')} · ${formatPrice(q.total, currency)}`;

export const toggleLabel = (n: number, open: boolean): string => `${open ? 'Hide' : 'Show'} ${n} ${plural(n, 'workflow', 'workflows')} with no AI nodes`;

/** Board Portal-Empty, verbatim. */
export const EMPTY = {
  workflows: {
    title: 'No workflows yet',
    text: 'Upload a workflow export, or connect n8n and we pull them in. Each one gets a free scan.',
    action: 'Upload files',
    second: 'Connect n8n',
  },
  orders: {
    title: 'No orders yet',
    text: 'When you order a fix, you follow it here: from payment to the saving on your invoice.',
    action: 'Go to workflows',
  },
  billing: {
    title: 'No invoices yet',
    text: 'Invoices appear here after your first payment. Add your company details now so they come out right.',
    action: 'Add billing details',
  },
} as const;

/** The empty-state text of a page. The board text mentions n8n and billing details: it applies once those features are on (same rule as Ruling W). */
export const emptyText = (page: keyof typeof EMPTY, features: { orders: boolean; billing: boolean; n8n: boolean } = FEATURES): string => {
  if (page === 'workflows' && !features.n8n) return 'Upload a workflow export. Each one gets a free scan.';
  if (page === 'billing' && !features.billing) return 'Invoices appear here after your first payment.';
  return EMPTY[page].text;
};

export type PageId = 'workflows' | 'orders' | 'billing' | 'n8n' | 'profile';
export interface NavItem { id: PageId; label: string; href: string; icon: 'grid' | 'bag' | 'receipt' | 'plug' | 'person'; feature?: keyof typeof FEATURES; count?: boolean }
export const NAV: NavItem[] = [
  { id: 'workflows', label: 'Workflows', href: '/account', icon: 'grid', count: true },
  { id: 'orders', label: 'Orders', href: '/account/orders', icon: 'bag' },
  { id: 'billing', label: 'Invoices and billing', href: '/account/billing', icon: 'receipt' },
  { id: 'n8n', label: 'n8n connection', href: '/account/n8n', icon: 'plug', feature: 'n8n' },
  { id: 'profile', label: 'Profile', href: '/account/profile', icon: 'person' },
];
export const navItems = (features: Record<string, boolean> = FEATURES): NavItem[] => NAV.filter((n) => !n.feature || features[n.feature]);

/** Row checkboxes, the selection bar and the order button exist only once ordering does (Ruling W). */
export const canSelect = (features: { orders: boolean } = FEATURES): boolean => features.orders;

/** The Workflows page subtitle: no n8n and no "select several" sentence while those features are off. */
export const workflowsSub = (features: { orders: boolean; n8n: boolean } = FEATURES): string =>
  `${features.n8n ? 'From your n8n and from uploads.' : 'The workflows you uploaded.'}${canSelect(features) ? ' Select several to order the fixes together.' : ''}`;


/* ---------- feature-gated links (P12): the islands and pages render these; unit tests inject FEATURES ---------- */

type Flags = { orders: boolean; billing: boolean; n8n: boolean };
export type Link = { href: string; label: string };

/** The second button on the Workflows empty state ("Connect n8n"), or null while n8n is off. */
export const n8nEmptyLink = (features: Pick<Flags, 'n8n'> = FEATURES): Link | null =>
  features.n8n ? { href: '/account/n8n', label: EMPTY.workflows.second } : null;
/** "Sync n8n" in the Workflows header, or null while n8n is off. */
export const syncN8nLink = (features: Pick<Flags, 'n8n'> = FEATURES): Link | null => (features.n8n ? { href: '/account/n8n', label: 'Sync n8n' } : null);
/** The order button on the selection bar, or null while ordering is off. */
export const orderBarLink = (selected: number, q: Quote, currency: Currency, features: Pick<Flags, 'orders'> = FEATURES): Link | null =>
  features.orders ? { href: '/account/orders', label: orderLabel(selected, q, currency) } : null;
/** "Add billing details" on the invoices empty state, or null while billing is off. */
export const billingDetailsLink = (features: Pick<Flags, 'billing'> = FEATURES): Link | null =>
  features.billing ? { href: '#billing-details', label: EMPTY.billing.action } : null;
/**
 * The Invoices and billing page: the details form exists only with FEATURES.billing; without it the page keeps the plan-2
 * empty state (board Portal-Empty, billing-free text) and no "Add billing details" button.
 */
export const billingPageView = (features: Pick<Flags, 'billing'> = FEATURES): { form: boolean; empty: { title: string; text: string; link: Link | null } } => ({
  form: features.billing,
  empty: { title: EMPTY.billing.title, text: emptyText('billing', { orders: false, n8n: false, ...features }), link: billingDetailsLink(features) },
});
/** "Order fix · $690" on the report's fix card, or null while ordering is off. */
export const reportOrderLink = (priceText: string, features: Pick<Flags, 'orders'> = FEATURES): Link | null =>
  features.orders ? { href: '/account/orders', label: `Order fix · ${priceText}` } : null;
/** "Connect n8n" under the report's dollars card, or null while n8n is off. */
export const reportConnectN8n = (features: Pick<Flags, 'n8n'> = FEATURES): Link | null => (features.n8n ? { href: '/account/n8n', label: 'Connect n8n' } : null);
/** The dollars card text: it mentions n8n only while n8n is on. */
export const dollarsText = (features: Pick<Flags, 'n8n'> = FEATURES): string => (features.n8n ? REPORT.dollarsText : REPORT.dollarsTextNoN8n);

/* ---------- report in dollars (board Portal-Report-Dollars) ---------- */

export interface DollarRow { title: string; found: string; change: string; now: number | null; after: number | null }
/** `priced`: hotspots with a dollar figure. `estimated`: hotspots the estimate could price at all (a fix that saves nothing still counts). */
export interface Dollars { rows: DollarRow[]; totalNow: number; totalAfter: number; saved: number; priced: number; estimated: number }

/**
 * One row per hotspot, in card order. A node's monthly cost is shared between its hotspots in proportion to what each fix
 * saves, so the rows add up to the node's cost now and after all its fixes. A hotspot the estimate cannot price
 * (no model price, no run count, or a rule that needs execution data) has null `now` and `after`.
 */
export function dollarRows(entry: Entry, estimate: Estimate): Dollars {
  const cards = hotspotCards(entry);
  const hs = entry.result.hotspots;
  const figures = new Map<number, { now: number; after: number }>();
  const used = new Set<number>();
  let estimated = 0;
  for (const n of estimate.nodes) {
    if (n.nowPerMonth === undefined || n.afterPerMonth === undefined || !n.hotspots) continue;
    const mine = n.hotspots.map((h) => {
      const i = hs.findIndex((x, k) => !used.has(k) && x.rule === h.rule && x.node === h.node);
      if (i >= 0) used.add(i);
      return { i, save: h.savePerMonth };
    }).filter((h) => h.i >= 0);
    const sum = mine.reduce((a, h) => a + h.save, 0);
    estimated += n.hotspots.filter((h) => !h.needs).length;
    if (sum <= 0) continue;
    for (const h of mine) {
      if (h.save <= 0) continue;
      const now = (n.nowPerMonth * h.save) / sum;
      figures.set(h.i, { now, after: now - h.save });
    }
  }
  const rows = cards.map((c, i): DollarRow => {
    const f = figures.get(i);
    return { title: c.title, found: c.found, change: c.fix, now: f ? f.now : null, after: f ? f.after : null };
  });
  const totalNow = rows.reduce((a, r) => a + (r.now ?? 0), 0);
  const totalAfter = rows.reduce((a, r) => a + (r.after ?? 0), 0);
  return { rows, totalNow, totalAfter, saved: totalNow - totalAfter, priced: figures.size, estimated };
}

/** "about 4 weeks" up to 12 weeks, else "about 19 months"; null when nothing is saved or the payback is longer than 24 months (Ruling Z). */
export function paybackText(price: number, savedPerMonth: number): string | null {
  if (!(savedPerMonth > 0) || !(price > 0)) return null;
  const weeks = ((price / savedPerMonth) * 52) / 12;
  if (weeks <= 12) {
    const n = Math.max(1, Math.round(weeks));
    return `about ${n} ${plural(n, 'week', 'weeks')}`;
  }
  const months = (weeks * 12) / 52;
  if (months > 24) return null;
  const n = Math.max(1, Math.round(months));
  return `about ${n} ${plural(n, 'month', 'months')}`;
}

/** The sentence under the totals; `price` and the saving are in USD (list prices). */
export function paybackSentence(price: number, savedPerMonth: number): string | null {
  const t = paybackText(price, savedPerMonth);
  return t ? `The fix costs ${formatPrice(price, 'USD')}, so it would pay back in ${t} at this volume.` : null;
}

/** Whole dollars; under a dollar reads "under $1" rather than "$0". */
export const usd = (n: number): string => (n > 0 && n < 0.5 ? 'under $1' : formatPrice(Math.round(n), 'USD'));

/** The scan with `model` as the model of its agent roots (the field "Agent model"); null keeps the workflow's own. */
export function withAgentModel(result: ScanResult, model: string | null): ScanResult {
  if (!model) return result;
  return { ...result, roots: result.roots.map((r) => (/agent/i.test(r.type) ? { ...r, model } : r)) };
}

/** The estimate caveat, verbatim from the board. */
export const ESTIMATE_CAVEAT =
  'This is an estimate from token counts in the workflow, your run count and list prices. Your provider’s invoice is the real number, and that is what we measure after the fix.';

/** "4 Dec 2026" (UTC day). */
export const longDate = (ms: number): string => `${shortDate(ms)} ${new Date(ms).getUTCFullYear()}`;

/** Parses the "Runs per month" field: "43,200" or "43 200" → 43200; null when it is not a whole number from 1 to 10,000,000. */
export function parseRuns(text: string): number | null {
  const t = text.replace(/[\s,]/g, '');
  if (!/^\d{1,8}$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= 10_000_000 ? n : null;
}

/** Board Portal (Report page), verbatim; the delivery days come from DELIVERY_DAYS. */
export const REPORT = {
  fixTitle: 'Fix this workflow',
  includes: (hotspots: number) => [
    `${hotspots === 1 ? 'The hotspot' : `All ${hotspots} hotspots`} fixed in a copy`,
    'Tested on 10–20 of your past inputs',
    'Cost before and after, on your invoice',
  ],
  guarantee: '90-day payback guarantee',
  terms: (days: string | undefined) => (days ? `One-time, ex. VAT. Delivery in ${days} working days.` : 'One-time, ex. VAT.'),
  dollarsTitle: 'Want numbers in dollars?',
  dollarsText: 'Connect n8n or add your monthly runs, and the report estimates cost per hotspot.',
  dollarsTextNoN8n: 'Add your monthly runs, and the report estimates cost per hotspot.',
};
