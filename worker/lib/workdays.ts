// Working days and due dates (plan 3, Task 8). R5: Monday to Friday, no holiday calendar, counted on Europe/Madrid calendar
// dates. Due dates are text `YYYY-MM-DD` (AD2). Pure: no database, no clock of its own.
import type { Settings } from '../../src/lib/settings';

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

/**
 * Working days from the first input to delivery (P25): the longest line wins. A line takes the upper bound of the delivery
 * range frozen on it when the order was created (`deliveryMax`, plan 4 T2-r2). A line from before (null) falls back as before:
 * S, M and L to the upper bound of their range in `delivery` (the live settings; W1: 5, 10, 21 by default), a custom line to
 * its quote's `delivery_days` (Task 13 fills it), or L's when it has none.
 */
export function dueDays(
  order: { lines: readonly { size: 'S' | 'M' | 'L' | 'custom'; deliveryMax?: number | null }[]; quoteDeliveryDays?: number | null },
  delivery: Settings['delivery'],
): number {
  const days = order.lines.map((l) =>
    l.deliveryMax != null ? l.deliveryMax
    : l.size === 'custom' ? (order.quoteDeliveryDays && order.quoteDeliveryDays > 0 ? order.quoteDeliveryDays : delivery.L.max)
    : delivery[l.size].max);
  return Math.max(0, ...days);
}
