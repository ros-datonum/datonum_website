// Pure view logic for the back office (/admin): the side navigation, the counts it shows and shared date text. No DOM and no
// import of src/config/features.ts, so it is unit-tested; the <admin-app> island (src/islands/AdminShell.ts) renders it.
import type { IconName } from './icons';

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
  const n = item.count === 'orders' ? (counts.orders?.all ?? null) : counts[item.count];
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
