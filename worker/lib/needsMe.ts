// The back office's order tabs and the "needs me" condition (plan 4, Task 8): what the admin has to act on. One set of SQL
// fragments serves the orders list (worker/routes/admin.ts: the `needs_me` tab, each row's `needsMeWhy`) and the nav counts
// (worker/routes/adminCore.ts), so a count always equals its tab's length. Fragments read the orders table through `alias`
// and take `now` as a literal (no bound values), so they can sit in any statement.
//   inputs_in      data requested and the first inputs arrived: the work can start
//   day_60         data requested, no inputs, paid more than 60 days ago (terms §7; the `inputs-60-day` timer)
//   claim          an open guarantee claim
//   refund_failed  a refund marked failed (steps.failed) and not retried
//   job_failed     a failed background job of the order (its payload's orderId, or its refundId's order), unless the admin
//                  marked it handled or retried it (T8-r1), a later job with the same dedupe key is queued or done, the refund
//                  was retried or is already `refund_failed`; the never-live close timer is `close_failed` instead
//   withdrawal     an individual withdrew after the inputs arrived and no withdrawal refund (not failed) exists yet
//   close_failed   delivered, and the never-live close timer failed for good (and is not handled): close it by hand (POST status
//                  `done` with a note)
import { INPUTS_60_DAY_MS } from './orders';
import { ACTIVE_STATUSES } from './orderStatus';

export const NEEDS_ME_CODES = ['inputs_in', 'day_60', 'claim', 'refund_failed', 'job_failed', 'withdrawal', 'close_failed'] as const;
export type NeedsMeCode = (typeof NEEDS_ME_CODES)[number];

/** The orders-page tabs (board Backoffice, Orders). */
export const ORDER_TABS = ['active', 'needs_me', 'measuring', 'done', 'refunded', 'all'] as const;
export type OrderTab = (typeof ORDER_TABS)[number];

const NEVER_LIVE = "j.kind = 'order-timer' and j.payload->>'action' = 'never-live-close'";

/**
 * A SQL boolean over the jobs table `j` (the alias must be `j`) and the orders table `o`: a failed job of the order that still
 * needs the admin. Linked by its payload's orderId, or its refundId's order (a refund that was not retried and is not marked
 * failed: those show as `refund_failed` with their own Retry). Not when handled (ruling T8-r1), not when a later job with the
 * same dedupe key is queued or done, and never the never-live close timer (`close_failed`). The panel lists these jobs.
 */
export function orderFailedJobSql(j: 'j', o: string): string {
  return `${j}.status = 'failed' and ${j}.handled_at is null and not (${NEVER_LIVE})
        and (${j}.payload->>'orderId' = ${o}.id
          or exists (select 1 from refunds r where r.id = ${j}.payload->>'refundId' and r.order_id = ${o}.id and r.steps->'retriedBy' is null and r.steps->'failed' is null))
        and not exists (select 1 from jobs k where k.dedupe_key = ${j}.dedupe_key and k.id > ${j}.id and k.status in ('queued', 'done'))`;
}

function conditions(o: string, now: number): Record<NeedsMeCode, string> {
  const t = Math.floor(now);
  return {
    inputs_in: `(${o}.status = 'data_requested' and ${o}.inputs_received_at is not null)`,
    day_60: `(${o}.status = 'data_requested' and ${o}.inputs_received_at is null and ${o}.paid_at < ${t - INPUTS_60_DAY_MS})`,
    claim: `exists (select 1 from claims c where c.order_id = ${o}.id and c.status = 'open')`,
    refund_failed: `exists (select 1 from refunds r where r.order_id = ${o}.id and r.steps->'failed' is not null and r.steps->'retriedBy' is null)`,
    job_failed: `exists (select 1 from jobs j where ${orderFailedJobSql('j', o)})`,
    withdrawal: `(${o}.withdrawn_at is not null and ${o}.status = 'cancelled' and ${o}.inputs_received_at is not null
        and not exists (select 1 from refunds r where r.order_id = ${o}.id and r.reason = 'withdrawal' and r.steps->'failed' is null))`,
    close_failed: `(${o}.status = 'delivered' and exists (select 1 from jobs j where j.status = 'failed' and j.handled_at is null and ${NEVER_LIVE} and j.payload->>'orderId' = ${o}.id))`,
  };
}

/** A SQL boolean over jobs `j` and orders `o`: the failed jobs the order panel lists (job_failed's, plus a failed never-live close). */
export function panelFailedJobSql(o: string): string {
  return `((${orderFailedJobSql('j', o)}) or (j.status = 'failed' and j.handled_at is null and ${NEVER_LIVE} and j.payload->>'orderId' = ${o}.id))`;
}

/** A SQL boolean over the orders table `alias`: the order needs the admin. */
export function needsMeSql(alias: string, now = Date.now()): string {
  return `(${Object.values(conditions(alias, now)).join(' or ')})`;
}

/** A SQL text[] over the orders table `alias`: the codes that hold, in NEEDS_ME_CODES order (empty when none). */
export function needsMeWhySql(alias: string, now = Date.now()): string {
  const c = conditions(alias, now);
  return `array_remove(array[${NEEDS_ME_CODES.map((k) => `case when ${c[k]} then '${k}' end`).join(', ')}]::text[], null)`;
}

/** A SQL boolean over the orders table `alias`: the order belongs in `tab`. Refunded is a refunded order, or a cancelled one with a finished refund (ruling T7-r1). */
export function orderTabSql(tab: OrderTab, alias: string, now = Date.now()): string {
  switch (tab) {
    case 'active':
      return `${alias}.status in (${ACTIVE_STATUSES.map((s) => `'${s}'`).join(', ')})`;
    case 'needs_me':
      return needsMeSql(alias, now);
    case 'measuring':
      return `${alias}.status = 'measuring'`;
    case 'done':
      return `${alias}.status = 'done'`;
    case 'refunded':
      return `(${alias}.status = 'refunded' or (${alias}.status = 'cancelled'
        and exists (select 1 from refunds r where r.order_id = ${alias}.id and r.finished_at is not null and r.steps->'failed' is null)))`;
    case 'all':
      return 'true';
  }
}
