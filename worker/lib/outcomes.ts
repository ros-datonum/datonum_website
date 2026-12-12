// Delivery outcomes (data catalogue section F, class B): `order_outcomes`, one row per order, and `fix_outcomes`, one row
// per fix. Written by the admin entries (worker/routes/admin.ts) after the request's own transaction has committed.
// Nothing here throws into the admin request: an error is logged by its class name and the entry goes on. Both writers do
// nothing for an order with no user (account deleted) and for an account that objected (`users.analytics_objected`).
import type { Env } from '../env';
import { sizeCounts, type OrderLine } from './orders';
import { FIX_CODES, type FixCode, type SpendProvider } from '../../src/lib/orderView';

export type SpendBand = 'under_300' | '300_999' | '1000_2999' | '3000_plus';

/**
 * The monthly model spend band of the catalogue (section D enums). The thresholds are the guarantee's own numbers in the
 * order's currency, with no FX conversion (QA1), so the band is read from major units: 300, 1,000 and 3,000.
 */
export function spendBand(monthlyMinor: number | null): SpendBand | null {
  if (monthlyMinor === null) return null;
  const major = monthlyMinor / 100;
  return major < 300 ? 'under_300' : major < 1000 ? '300_999' : major < 3000 ? '1000_2999' : '3000_plus';
}

/** The columns a later write may set (the base columns are filled once, by the first write). */
export type OrderOutcome = {
  hoursSpent: number | null;
  inputsTested: number | null;
  inputsEqual: number | null;
  weekBeforeMinor: number | null;
  runsBefore: number | null;
  weeksAfter: { costMinor: number; runs: number }[] | null;
  savedMinor: number | null;
  claimed: boolean | null;
  refunded: boolean | null;
  spendBand: SpendBand | null;
  spendProvider: SpendProvider | null;
};

const COLUMN: Record<keyof OrderOutcome, string> = {
  hoursSpent: 'hours_spent', inputsTested: 'inputs_tested', inputsEqual: 'inputs_equal', weekBeforeMinor: 'week_before_minor', runsBefore: 'runs_before',
  weeksAfter: 'weeks_after', savedMinor: 'saved_minor', claimed: 'claimed', refunded: 'refunded', spendBand: 'spend_band', spendProvider: 'spend_provider',
};

const logged = (what: string, err: unknown) => console.error(`${what} not recorded`, err instanceof Error ? err.name : 'error');

/** The order's user when outcomes may be recorded for it, else null. */
async function recordable(env: Env, orderId: string): Promise<{ userId: string } | null> {
  const r = await env.DB.prepare(
    'select o.user_id as "userId", u.analytics_objected as objected from orders o join users u on u.id = o.user_id where o.id = ?',
  ).bind(orderId).first<{ userId: string; objected: boolean }>();
  return r && r.objected !== true ? { userId: r.userId } : null;
}

/**
 * `insert … on conflict (order_id) do update` (P17). The first write fills the base columns from the order (lines per size,
 * currency, net, guarantee offered on any line, country from the billing snapshot, the time); later writes set only the
 * columns in `patch`. A key left out (undefined) is not touched; null clears the column.
 */
export async function upsertOutcome(env: Env, orderId: string, patch: Partial<OrderOutcome>): Promise<void> {
  try {
    if (!(await recordable(env, orderId))) return;
    const o = await env.DB.prepare('select currency, net_minor as "netMinor", billing_snapshot as snap from orders where id = ?').bind(orderId)
      .first<{ currency: string; netMinor: number; snap: { country?: string } | string }>();
    if (!o) return;
    const snap = typeof o.snap === 'string' ? (JSON.parse(o.snap) as { country?: string }) : o.snap;
    const lines = (await env.DB.prepare('select size, guarantee_offered as "guaranteeOffered" from order_lines where order_id = ?').bind(orderId)
      .all<Pick<OrderLine, 'size' | 'guaranteeOffered'>>()).results;
    const n = sizeCounts(lines);
    const keys = (Object.keys(patch) as (keyof OrderOutcome)[]).filter((k) => patch[k] !== undefined && k in COLUMN);
    const cols = ['order_id', 'at', 'size_s', 'size_m', 'size_l', 'currency', 'net_minor', 'guarantee_offered', 'country', ...keys.map((k) => COLUMN[k])];
    const vals = [orderId, Date.now(), n.s, n.m, n.l, o.currency, o.netMinor, lines.some((l) => l.guaranteeOffered), snap.country ?? null,
      ...keys.map((k) => (k === 'weeksAfter' ? JSON.stringify(patch[k]) : patch[k]))];
    const marks = cols.map((c) => (c === 'weeks_after' ? '?::jsonb' : '?')).join(', ');
    const set = keys.length ? `do update set ${keys.map((k) => `${COLUMN[k]} = excluded.${COLUMN[k]}`).join(', ')}` : 'do nothing';
    await env.DB.prepare(`insert into order_outcomes (${cols.join(', ')}) values (${marks}) on conflict (order_id) ${set}`).bind(...vals).run();
  } catch (err) {
    logged('outcome', err);
  }
}

export type FixEntry = { ruleId: string; fixCode: FixCode; applied: boolean };

/** Replaces the order's `fix_outcomes` rows with `fixes`, in one transaction. */
export async function replaceFixes(env: Env, orderId: string, fixes: readonly FixEntry[]): Promise<void> {
  try {
    if (!(await recordable(env, orderId))) return;
    const now = Date.now();
    await env.DB.tx(async (db) => {
      await db.prepare('delete from fix_outcomes where order_id = ?').bind(orderId).run();
      for (const f of fixes) {
        if (!(FIX_CODES as readonly string[]).includes(f.fixCode)) throw new RangeError('unknown fix code');
        await db.prepare('insert into fix_outcomes (order_id, at, rule_id, fix_code, applied) values (?, ?, ?, ?, ?)').bind(orderId, now, f.ruleId, f.fixCode, f.applied).run();
      }
    });
  } catch (err) {
    logged('fix outcomes', err);
  }
}
