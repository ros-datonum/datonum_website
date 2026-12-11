// Order statuses (plan 3, P11). Defined here, before orders.ts exists, so the live-event types and the orders module
// share one list; `orders.check` in worker/db/pg/0002_orders.sql allows exactly these values.

/** A quote not yet paid is `pending_payment`; then `paid` → `data_requested` → `in_progress` → `delivered` → `measuring` → `done`, or `refunded` / `cancelled`. */
export type OrderStatus = 'pending_payment' | 'paid' | 'data_requested' | 'in_progress' | 'delivered' | 'measuring' | 'done' | 'refunded' | 'cancelled';

/** Every status, in order. */
export const ORDER_STATUSES: readonly OrderStatus[] = ['pending_payment', 'paid', 'data_requested', 'in_progress', 'delivered', 'measuring', 'done', 'refunded', 'cancelled'];

/** Paid and not yet finished: not `pending_payment`, `done`, `refunded` or `cancelled`. */
export const ACTIVE_STATUSES: readonly OrderStatus[] = ['paid', 'data_requested', 'in_progress', 'delivered', 'measuring'];
