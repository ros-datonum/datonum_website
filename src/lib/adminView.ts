// Pure view logic for the back office (/admin): the side navigation, the counts it shows, shared date text, and the Orders page
// (Task 8): status labels and tones, the admin's allowed moves, the tabs, the "needs me" reasons, API error text and the list row.
// No DOM and no import of src/config/features.ts, so it is unit-tested; the islands (src/islands/AdminShell.ts, AdminOrders.ts,
// AdminQuoteDialog.ts) render it.
import type { IconName } from './icons';
import { formatMinor } from './quoteView';
import { dayText, madridDayEnd, type OrderStatusName } from './orderView';
import type { Currency } from './currency';

export type AdminPageId = 'orders' | 'scans' | 'clients' | 'settings';

/** GET /api/admin/counts. `orders` is null while the orders feature is off. */
export interface AdminCounts {
  orders: { active: number; needsMe: number; measuring: number; done: number; refunded: number; all: number } | null;
  scans: number;
  clients: number;
}

export interface AdminNavItem {
  id: AdminPageId;
  label: string;
  href: string;
  icon: IconName;
  /** Shown only when this feature is on. */
  feature?: 'orders';
  /** Which count the badge shows. */
  count?: 'orders' | 'scans' | 'clients';
}

/** Board Backoffice: Orders, Scans and leads, Clients, Settings. */
export const ADMIN_NAV: readonly AdminNavItem[] = [
  { id: 'orders', label: 'Orders', href: '/admin', icon: 'bag', feature: 'orders', count: 'orders' },
  { id: 'scans', label: 'Scans and leads', href: '/admin/scans', icon: 'grid', count: 'scans' },
  { id: 'clients', label: 'Clients', href: '/admin/clients', icon: 'person', count: 'clients' },
  { id: 'settings', label: 'Settings', href: '/admin/settings', icon: 'sliders' },
];

/** The nav items for the build's flags: no Orders item while the orders feature is off. */
export const adminNavItems = (features: { orders: boolean }): AdminNavItem[] => ADMIN_NAV.filter((n) => !n.feature || features[n.feature]);

/** The number a nav badge shows, or null for none (counts not loaded yet, a feature off, or nothing to count). */
export function badgeCount(item: Pick<AdminNavItem, 'count'>, counts: AdminCounts | null): number | null {
  if (!counts || !item.count) return null;
  // Ruling T7-r1: the Orders badge is the Active count (paid and not finished), not All.
  const n = item.count === 'orders' ? (counts.orders?.active ?? null) : counts[item.count];
  return n && n > 0 ? n : null;
}

/** What a non-admin (or an address that is not one) sees at any /admin URL: the same as a missing page. */
export const NOT_FOUND = { title: 'Page not found', text: 'The address may be mistyped, or the page has moved.', action: 'Go to the home page' } as const;

/** The chip under the nav: board "R Ros Datonum back-office". */
export function adminChip(user: { name: string | null; email: string }): { initial: string; who: string; sub: string } {
  const who = user.name?.trim() || user.email;
  return { initial: (who[0] ?? '?').toUpperCase(), who, sub: 'Datonum back-office' };
}

const MADRID = 'Europe/Madrid';
const part = (ms: number, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-GB', { timeZone: MADRID, ...o }).format(new Date(ms));

/** "4 Dec 2026" in Madrid time (the back office is run from Spain). */
export const adminDay = (ms: number): string => part(ms, { day: 'numeric', month: 'short', year: 'numeric' });
/** "4 Dec 2026, 14:05" in Madrid time. */
export const adminDateTime = (ms: number): string => `${adminDay(ms)}, ${part(ms, { hour: '2-digit', minute: '2-digit', hour12: false })}`;

/** "2026-12-04" (Madrid) for an instant. */
export const madridIsoDay = (ms: number): string => new Intl.DateTimeFormat('en-CA', { timeZone: MADRID }).format(new Date(ms));

/* ---------- Orders (Task 8) ---------- */

/** Fired on `window` by the shell after each counts load (detail: AdminCounts); the Orders page shows the tab counts from it. */
export const ADMIN_COUNTS_EVENT = 'datonum:admin-counts';
/** Fired on `window` by the order panel's "Refund order" (detail: { orderId }); Task 9's refund dialog listens for it. */

/** Back-office status names (the board's status rail). */
export const ADMIN_STATUS_LABEL: Record<OrderStatusName, string> = {
  pending_payment: 'Awaiting payment', paid: 'Paid', data_requested: 'Data requested', in_progress: 'In progress', delivered: 'Delivered',
  measuring: 'Measuring', done: 'Done', refunded: 'Refunded', cancelled: 'Cancelled',
};

/** The dot and text colour of a status (board): teal while we work, brass while measuring, red for a refund, quiet otherwise. */
export function statusTone(s: OrderStatusName): 'ac' | 'wn' | 'muted' | 'err' {
  if (s === 'data_requested' || s === 'in_progress' || s === 'delivered') return 'ac';
  if (s === 'measuring') return 'wn';
  if (s === 'refunded') return 'err';
  return 'muted';
}

/** The board's status rail, in order. Cancelled joins it only for an order that was cancelled. */
export const STATUS_RAIL: readonly OrderStatusName[] = ['paid', 'data_requested', 'in_progress', 'delivered', 'measuring', 'done', 'refunded'];

/**
 * The statuses the admin may move an order into from each status, for display only: the server's `ALLOWED` (worker/lib/orders.ts)
 * met with its ADMIN_TARGETS (worker/routes/admin.ts), mirrored here because the browser cannot import the API. Refunds and
 * cancels go through their own controls. tests/unit/adminView.test.ts checks the mirror.
 */
export const ADMIN_MOVES: Readonly<Record<OrderStatusName, readonly OrderStatusName[]>> = {
  pending_payment: [], paid: [], data_requested: ['in_progress'], in_progress: ['delivered'], delivered: ['done'], measuring: ['done'],
  done: [], refunded: [], cancelled: [],
};

/** delivered → done is the never-live close: the server needs a note (400 note_required). */
export const moveNeedsNote = (from: OrderStatusName, to: OrderStatusName): boolean => from === 'delivered' && to === 'done';

/** The button for a move. */
export function moveLabel(from: OrderStatusName, to: OrderStatusName): string {
  return moveNeedsNote(from, to) ? 'Close as never live' : `Move to ${ADMIN_STATUS_LABEL[to]}`;
}

export type AdminOrderTab = 'active' | 'needs_me' | 'measuring' | 'done' | 'refunded' | 'all';
/** Board order. `count`: the key of GET /api/admin/counts' `orders`. */
export const ORDER_TABS: readonly { id: AdminOrderTab; label: string; count: keyof NonNullable<AdminCounts['orders']> }[] = [
  { id: 'active', label: 'Active', count: 'active' },
  { id: 'needs_me', label: 'Needs me', count: 'needsMe' },
  { id: 'measuring', label: 'Measuring', count: 'measuring' },
  { id: 'done', label: 'Done', count: 'done' },
  { id: 'refunded', label: 'Refunded', count: 'refunded' },
  { id: 'all', label: 'All', count: 'all' },
];

export type NeedsMeCode = 'inputs_in' | 'day_60' | 'claim' | 'refund_failed' | 'job_failed' | 'withdrawal' | 'close_failed';
/** Why an order needs the admin (worker/lib/needsMe.ts). */
export const NEEDS_ME_LABEL: Record<NeedsMeCode, string> = {
  inputs_in: 'Inputs in, work not started',
  day_60: 'No inputs 60 days after payment',
  claim: 'Guarantee claim open',
  refund_failed: 'A refund failed',
  job_failed: 'A background job failed',
  withdrawal: 'Withdrawal to settle',
  close_failed: 'Never-live close failed',
};

/** The scanner's rule ids (src/lib/scanner/features.ts RULES), mirrored so the page does not load the scanner; the unit test checks it. */
export const FIX_RULES = ['large-model', 'tool-push', 'many-tools', 'long-memory', 'fast-schedule', 'reprocess'] as const;

/** An admin API error code as a sentence; anything unknown gets the generic one. */
export const ADMIN_ERRORS: Record<string, string> = {
  bad_request: 'Check the values and try again.',
  note_required: 'Add a note first.',
  not_found: 'This order no longer exists.',
  invalid_transition: 'That status change is not allowed from here.',
  invalid_status: 'The order is not in a status that takes this.',
  missing_deliverables: 'Upload the fixed workflow and the report first.',
  missing_testing: 'Enter the testing result first.',
  results_differ: 'The fixed copy must give the same results on every input tested.',
  no_measurement: 'Enter the measurement first.',
  too_early: 'Too early: an order closes as never live only after its 14 days.',
  not_accepting_files: 'Deliverables are taken only while the order is in progress, delivered or measuring.',
  no_account: 'The client’s account was deleted.',
  bad_file: 'That file does not match: the fixed workflow is a .json export, the report a .pdf.',
  too_large: 'The file is too large.',
  not_waiting: 'The order is not waiting for inputs.',
  no_open_claim: 'There is no open claim.',
  not_failed: 'It did not fail, or it was dealt with already.',
  already_retried: 'This refund was retried already.',
  exceeds_remaining: 'That is more than what is left to refund.',
  not_paid: 'The order was not paid, so there is nothing to refund.',
  nothing_to_refund: 'The whole order is refunded already.',
  amount_required: 'Enter the amount: the guarantee covers no line of this order.',
  not_withdrawable: 'Outside the withdrawal window, or the order cannot be withdrawn.',
  not_eligible: 'This account may not get marketing email (unsubscribed, or no consent).',
  send_failed: 'The mail provider did not take the email. Nothing was sent. Try again.',
  network: 'Could not reach the server. Try again.',
};
export const adminErrorText = (code: string): string => ADMIN_ERRORS[code] ?? 'That did not work. Try again in a minute.';

/** A money field in major units ("84.10", "1,690") → minor units; null when it is not a non-negative amount with at most 2 decimals. */
export function parseMajor(text: string): number | null {
  const t = text.trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const [whole, frac = ''] = t.split('.');
  const n = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return Number.isSafeInteger(n) ? n : null;
}
/** Minor units → the field text ("84.10"). */
export const majorText = (minor: number): string => (minor / 100).toFixed(2);

/** A whole number field; null when it is not one in [min, max]. */
export function parseWhole(text: string, min: number, max: number): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= min && n <= max ? n : null;
}

/** The instant a withdrawal that came by email is recorded at: the end of that Madrid day, or now for today (the server refuses the future). */
export const withdrawalReceivedAt = (iso: string, now: number): number => Math.min(now, madridDayEnd(iso));

/** One row of GET /api/admin/orders. */
export interface AdminOrderRow {
  id: string; number: number; status: OrderStatusName; currency: Currency; netMinor: number; totalMinor: number;
  createdAt: number; paidAt: number | null; dueDate: string | null; deliveredAt: number | null; inputsReceivedAt: number | null;
  email: string | null; companyName: string | null; lines: number; sizes: string[]; names: string[];
  needsMe: boolean; needsMeWhy: NeedsMeCode[]; claimOpen: boolean; failedRefund: boolean; failedJob: boolean; withdrawalToSettle: boolean;
}

/** The table row (board): order, client and its workflow (or "3 workflows"), sizes, amount, paid, status, due. */
export function orderRowView(r: AdminOrderRow) {
  return {
    number: `#${r.number}`,
    client: r.companyName || r.email || 'Deleted account',
    sub: r.names.length === 1 ? r.names[0]! : `${r.names.length} workflows`,
    sizes: r.sizes.map((x) => (x === 'custom' ? 'Custom' : x)).join(', '),
    amount: formatMinor(r.totalMinor, r.currency),
    paid: r.paidAt === null ? '—' : dayText(madridIsoDay(r.paidAt)),
    status: { label: ADMIN_STATUS_LABEL[r.status], tone: statusTone(r.status) },
    due: r.dueDate && r.deliveredAt === null && ['paid', 'data_requested', 'in_progress'].includes(r.status) ? dayText(r.dueDate) : '—',
    needs: r.needsMeWhy.map((c) => NEEDS_ME_LABEL[c] ?? c),
  };
}

/** Where a row goes among loaded rows: newest first, the number breaking a tie (as the server pages). */
export const rowBefore = (a: Pick<AdminOrderRow, 'createdAt' | 'number'>, b: Pick<AdminOrderRow, 'createdAt' | 'number'>): boolean =>
  a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.number > b.number);

/** A refund's state line. */
export function refundState(r: { steps: { failed?: { why: string }; retriedBy?: string; creditNote?: { number?: string } }; finishedAt: number | null }): string {
  if (r.steps.failed) return r.steps.retriedBy ? `Failed (${r.steps.failed.why}), retried` : `Failed (${r.steps.failed.why})`;
  if (r.finishedAt !== null) return `Refunded ${adminDay(r.finishedAt)}`;
  return 'Under way';
}

/** A failed job's line in the panel: "email · order-delivered · Error · 4 Dec 2026, 14:05". */
export const failedJobText = (j: { kind: string; what: string | null; lastError: string | null; at: number }): string =>
  [j.kind, j.what, j.lastError ?? 'Error', adminDateTime(j.at)].filter(Boolean).join(' · ');

/** The quote dialog's default "valid until": 14 days on, Madrid date. */
export const quoteValidDefault = (now: number): string => madridIsoDay(now + 14 * 86_400_000);

/** GET /api/admin/orders/:id, the fields the panel reads. */
export interface AdminOrderDetail {
  id: string; number: number; status: OrderStatusName; currency: Currency; userId: string | null;
  netMinor: number; taxMinor: number; totalMinor: number; createdAt: number; paidAt: number | null; dueDate: string | null;
  inputsRequestedAt: number | null; inputsReceivedAt: number | null; deliveredAt: number | null; liveAt: number | null; withdrawnAt: number | null;
  holdedInvoiceNumber: string | null; stripePaymentIntent: string | null; testedOn: number | null; equalOn: number | null; adminNote: string | null; guaranteeVoid: string | null;
  spendProofChecked: boolean | null; spendProofMonthlyMinor: number | null; spendProvider: string | null; usesN8n: boolean;
  email: string | null; companyName: string; billingEmail: string; country: string; buyerKind: 'business' | 'private';
  termsLabel: string; guaranteeDays: number; inputs: { min: number; max: number }; needsMe: boolean; needsMeWhy: NeedsMeCode[];
  lines: {
    id: number; workflowId: string | null; name: string; size: 'S' | 'M' | 'L' | 'custom'; amountMinor: number; hotspots: number | null; delivery: { min: number; max: number } | null;
    /** The saved, sanitized workflow export the line was ordered from, while it is kept. */
    export: { fileName: string; savedAt: number } | null;
  }[];
  /** Failed jobs of the order that still need the admin (ruling T8-r1): retry or mark handled. */
  jobs: { id: number; kind: string; what: string | null; lastError: string | null; at: number }[];
  events: { at: number; actor: string; from: OrderStatusName | null; to: OrderStatusName; note: string | null }[];
  files: { id: string; kind: 'input' | 'fixed' | 'report' | 'spend_proof'; name: string; size: number; items: number | null; createdAt: number; deletedAt: number | null }[];
  measurement: { weekBeforeMinor: number; runsBefore: number; weeks: { costMinor: number; runs: number }[]; enteredAt: number } | null;
  saving: { savedMinor: number; savedPerWeekMinor: number; paybackWeeks: number | null; weeksMeasured: number } | null;
  outcome: { hoursSpent: number | null } | null;
  fixes: { ruleId: string; fixCode: string; applied: boolean }[];
  refunds: { id: string; amountMinor: number; reason: string; note: string | null; steps: { failed?: { at: number; why: string }; retriedBy?: string; creditNote?: { number?: string } }; createdAt: number; finishedAt: number | null }[];
  claims: { id: string; at: number; message: string | null; status: 'open' | 'refunded' | 'rejected'; closedAt: number | null; closeNote: string | null }[];
  /** What the refund dialog shows, from the server: what is left to refund, and the guarantee refund's default (null: no covered line). */
  refundable: { leftMinor: number; guaranteeMinor: number | null };
}

/** The status rail (board): each status with the day the order first entered it, the current one marked. */
export function statusRail(d: Pick<AdminOrderDetail, 'status' | 'events'>): { status: OrderStatusName; label: string; date: string | null; current: boolean }[] {
  const rail = d.status === 'cancelled' || d.events.some((e) => e.to === 'cancelled') ? [...STATUS_RAIL.filter((s) => s !== 'refunded'), 'cancelled' as const] : STATUS_RAIL;
  return rail.map((s) => {
    const ev = d.events.find((e) => e.to === s);
    return { status: s, label: ADMIN_STATUS_LABEL[s], date: ev ? dayText(madridIsoDay(ev.at)) : null, current: d.status === s };
  });
}

/* ---------- Scans and leads (Task 10) ---------- */

/**
 * Fired on `window` by "Email" in a Scans row (detail: { userId, email }); Task 12's lead email dialog listens for it. The button
 * also carries `data-email-lead="<userId>"`.
 */
export const ADMIN_EMAIL_EVENT = 'datonum:admin-email';

export type MarketingStateName = 'consented' | 'client' | 'opted_out' | 'none';

/** One row of GET /api/admin/scans (mirrors worker/routes/adminScans.ts). */
export type AdminScanRow =
  | {
      kind: 'account'; userId: string; email: string; firstScanAt: number; workflows: number; hotspots: number; sizes: string[];
      reportOpened: boolean | null; orderNumbers: number[]; daysSinceFirstScan: number;
      marketing: MarketingStateName; canEmail: boolean; lastEmailedAt: number | null;
    }
  | { kind: 'anonymous'; id: string; at: number; workflows: 1; hotspots: number; size: string | null; country: string | null };

const SIZE_RANK: Record<string, number> = { L: 0, M: 1, S: 2, custom: 3 };

/** "L, M, M, S": every workflow's size, largest first (board). */
export const sizesText = (sizes: readonly string[]): string =>
  sizes.length === 0 ? '—' : [...sizes].sort((a, b) => (SIZE_RANK[a] ?? 9) - (SIZE_RANK[b] ?? 9)).map((s) => (s === 'custom' ? 'Custom' : s)).join(', ');

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The Scans table row (board): email or "No email yet", counts, sizes, report state, order state, and the action (Email, or why not). */
export function scanRowView(r: AdminScanRow) {
  if (r.kind === 'anonymous') {
    return {
      anonymous: true as const, email: 'No email yet', workflows: '1', hotspots: String(r.hotspots), sizes: sizesText(r.size ? [r.size] : []),
      report: '—', order: { text: '', tone: 'muted' as const }, action: { kind: 'none' as const, label: '' },
    };
  }
  const ordered = r.orderNumbers.length > 0;
  return {
    anonymous: false as const,
    email: r.email,
    workflows: String(r.workflows),
    hotspots: String(r.hotspots),
    sizes: sizesText(r.sizes),
    report: r.reportOpened === null ? 'Unknown' : r.reportOpened ? 'Report opened' : 'Not opened',
    order: ordered
      ? { text: `Ordered ${r.orderNumbers.map((n) => `#${n}`).join(', ')}`, tone: 'ac' as const }
      : { text: `Not ordered · ${plural(r.daysSinceFirstScan, 'day')}`, tone: 'wn' as const },
    action: r.canEmail
      ? { kind: 'email' as const, label: 'Email' }
      : { kind: 'none' as const, label: r.marketing === 'opted_out' ? 'Unsubscribed' : 'No consent' },
  };
}

/* ---------- Clients (Task 13; board Backoffice, "clients") ---------- */

type Money = Partial<Record<Currency, number>>;

/** One row of GET /api/admin/clients (mirrors worker/routes/adminClients.ts). */
export interface AdminClientRow {
  userId: string; email: string; name: string | null; company: string | null; createdAt: number; lastSeenAt: number | null;
  paidOrders: number; paidTotals: Money; marketing: MarketingStateName;
}

/** GET /api/admin/clients/:userId. */
export interface AdminClientDetail {
  user: { id: string; email: string; name: string | null; company: string | null; createdAt: number; lastSeenAt: number | null; adminNote: string };
  signIn: { providers: string[]; emailCode: boolean };
  billing: {
    kind: 'business' | 'private'; companyName: string | null; fullName: string | null; vatId: string | null; viesValid: boolean | null;
    city: string | null; country: string;
  } | null;
  n8n: { baseUrl: string; connectedAt: number; lastSyncAt: number | null } | null;
  spend: { monthlyMinor: number; provider: string | null; currency: Currency; orderNumber: number; paidAt: number } | null;
  totals: { paid: Money; refunded: Money };
  holdedContacts: string[];
  marketing: { state: MarketingStateName; canEmail: boolean; consentAt: number | null; consentVersion: string | null; optedOutAt: number | null; lastSentAt: number | null };
  /** Email activity (batch 4, item 5): Brevo may link opens and clicks to the person; `since` is when it was turned on. */
  emailActivity: { on: boolean; since: number | null };
  orders: { id: string; number: number; status: OrderStatusName; currency: Currency; totalMinor: number; paidAt: number; names: string[]; sizes: string[] }[];
  workflows: { id: string; name: string; source: string; hotspots: number | null; size: string | null; createdAt: number; reportOpened: boolean | null; orderNumber: number | null }[];
  invoices: { number: string; date: string; status: OrderStatusName; totalMinor: number; currency: Currency; orderId: string; orderNumber: number }[];
  creditNotes: { number: string; refundId: string; amountMinor: number; at: number; currency: Currency; orderId: string; orderNumber: number }[];
  quotes: { id: string; title: string; workflows: number; amountMinor: number; currency: Currency; validUntil: string; createdAt: number; acceptedOrderId: string | null }[];
}

/** "$889", or "$889 · €50" for several currencies, largest currency order USD, EUR, GBP; "—" for none. */
export function totalsText(m: Money): string {
  const parts = (['USD', 'EUR', 'GBP'] as const).filter((c) => (m[c] ?? 0) > 0).map((c) => formatMinor(m[c]!, c));
  return parts.length ? parts.join(' · ') : '—';
}

/** Name for a person or company: the company, else the name, else the email. */
export const clientTitle = (u: { company: string | null; name: string | null; email: string }): string => u.company?.trim() || u.name?.trim() || u.email;

export const MARKETING_LABEL: Record<MarketingStateName, string> = {
  consented: 'Consented to marketing email',
  client: 'Client: may be emailed',
  opted_out: 'Unsubscribed',
  none: 'No consent',
};

const PROVIDER: Record<string, string> = { google: 'Google', microsoft: 'Microsoft' };

/** The row of the Clients table. */
export function clientRowView(r: AdminClientRow) {
  return {
    title: clientTitle(r),
    sub: r.company || r.name ? r.email : '',
    created: adminDay(r.createdAt),
    lastSeen: r.lastSeenAt === null ? '—' : adminDay(r.lastSeenAt),
    orders: String(r.paidOrders),
    paid: totalsText(r.paidTotals),
    marketing: MARKETING_LABEL[r.marketing],
  };
}

const plainHost = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** The aside card's rows (board): label and text. Nothing here is HTML. */
export function clientFacts(d: AdminClientDetail): { label: string; text: string; key: string }[] {
  const u = d.user;
  const methods = [...d.signIn.providers.map((p) => PROVIDER[p] ?? p), ...(d.signIn.emailCode ? ['Email code'] : [])];
  const b = d.billing;
  const vies = b?.vatId ? (b.viesValid === true ? 'VIES valid' : b.viesValid === false ? 'VIES not valid' : 'VIES not checked') : null;
  const billing = !b
    ? 'No billing details'
    : b.kind === 'private'
      ? [b.fullName, 'Individual', [b.city, b.country].filter(Boolean).join(', ')].filter(Boolean).join(' · ')
      : [b.companyName, b.vatId ? `${b.vatId} (${vies})` : null, [b.city, b.country].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
  const n8n = !d.n8n ? 'Not connected' : `Connected · ${plainHost(d.n8n.baseUrl)} · ${d.n8n.lastSyncAt === null ? 'not synced yet' : `last sync ${adminDay(d.n8n.lastSyncAt)}`}`;
  const provider = d.spend?.provider ? ` (${d.spend.provider === 'openai' ? 'OpenAI' : d.spend.provider === 'anthropic' ? 'Anthropic' : d.spend.provider === 'google' ? 'Google' : 'other'})` : '';
  const m = d.marketing;
  const marketing = MARKETING_LABEL[m.state] + (m.lastSentAt ? ` · last emailed ${adminDay(m.lastSentAt)}` : '');
  return [
    { key: 'contact', label: 'Contact', text: [u.name, u.email].filter(Boolean).join(' · ') },
    { key: 'signin', label: 'Sign-in', text: `${methods.length ? methods.join(', ') : 'No sign-in yet'} · ${u.lastSeenAt === null ? 'never seen' : `last seen ${adminDay(u.lastSeenAt)}`}` },
    { key: 'billing', label: 'Billing', text: billing },
    { key: 'n8n', label: 'n8n', text: n8n },
    { key: 'spend', label: 'Model spend for the guarantee', text: d.spend ? `${formatMinor(d.spend.monthlyMinor, d.spend.currency)} a month · from order #${d.spend.orderNumber}${provider}` : 'No spend proof checked yet' },
    { key: 'marketing', label: 'Marketing email', text: marketing },
    { key: 'activity', label: 'Email activity', text: emailActivityText(d.emailActivity) },
  ];
}

/** "on since 18 Dec 2026" or "off" (an older API without the field reads as off). */
export function emailActivityText(a: AdminClientDetail['emailActivity'] | undefined): string {
  return a?.on ? (a.since !== null ? `on since ${adminDay(a.since)}` : 'on') : 'off';
}

/** The Holded link of a contact id. */
export const holdedContactUrl = (id: string): string => `https://app.holded.com/contacts/${encodeURIComponent(id)}`;
export const adminClientHref = (id: string): string => `/admin/client?id=${encodeURIComponent(id)}`;
export const adminOrderHref = (id: string): string => `/admin?order=${encodeURIComponent(id)}`;

const SOURCE: Record<string, string> = { upload: 'Upload', n8n: 'n8n' };
export const sourceLabel = (s: string): string => SOURCE[s] ?? s;
/** The Scans tab's Report column: ordered wins over opened. */
export const scanReportText = (w: { reportOpened: boolean | null; orderNumber: number | null }): string =>
  w.orderNumber !== null ? `Ordered #${w.orderNumber}` : w.reportOpened === null ? 'Unknown' : w.reportOpened ? 'Report opened' : 'Not opened';
