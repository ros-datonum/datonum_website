// Working days and due dates (plan 3, Task 8). R5: Monday to Friday, no holiday calendar, counted on Europe/Madrid calendar
// dates. Due dates are text `YYYY-MM-DD` (AD2). Pure: no database, no clock of its own.
import { DELIVERY_DAYS } from '../../src/config/pricing';

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

/** Epoch ms → the Europe/Madrid calendar date, YYYY-MM-DD. */
export function madridDate(epochMs: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date(epochMs));
}

/** `isoDate` plus `n` working days (Mon–Fri). A start on a weekend counts from the next Monday; n = 0 is the date itself. */
export function addWorkdays(isoDate: string, n: number): string {
  const m = ISO.exec(isoDate);
  if (!m || !Number.isInteger(n) || n < 0) throw new RangeError('addWorkdays needs a YYYY-MM-DD date and a whole number of days');
  let t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (new Date(t).toISOString().slice(0, 10) !== isoDate) throw new RangeError('addWorkdays: no such date');
  for (let left = n; left > 0; ) {
    t += DAY_MS;
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6) left -= 1;
  }
  return new Date(t).toISOString().slice(0, 10);
}

/** The upper bound of a DELIVERY_DAYS entry ("14–21" → 21, "10" → 10). */
const upper = (s: string): number => Number(s.split(/[–-]/).at(-1));

/**
 * Working days from the first input to delivery (P25): the longest line wins. S, M and L take the upper bound of
 * DELIVERY_DAYS (5, 10, 21); a custom line takes its quote's `delivery_days` (Task 13 fills it), or L's when it has none.
 */
export function dueDays(order: { lines: readonly { size: 'S' | 'M' | 'L' | 'custom' }[]; quoteDeliveryDays?: number | null }): number {
  const days = order.lines.map((l) =>
    l.size === 'custom' ? (order.quoteDeliveryDays && order.quoteDeliveryDays > 0 ? order.quoteDeliveryDays : upper(DELIVERY_DAYS.L)) : upper(DELIVERY_DAYS[l.size]));
  return Math.max(0, ...days);
}
