// Pure view logic for the portal (boards Portal and Portal-Empty): table rows, the selection line, empty states and the
// side navigation. No DOM here, so it is unit-tested; the <portal-app> island renders it.
import type { WorkflowRow } from './api';
import { hotspotLabel } from './scanView';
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
