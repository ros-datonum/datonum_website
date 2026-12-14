import type { Env } from './env';
import type { Stmt } from './platform/pg';
import { ACTIVE_SQL, claimWindowOpenSql, deleteAccount } from './lib/accounts';

const DAY = 86_400_000;
/** Dormant accounts handled per run, so one run stays short; the daily schedule works through a backlog. */
const DORMANT_BATCH = 50;

/** `now` minus whole calendar months (UTC), clamped to the last day of the target month (31 Mar - 1 month = 28/29 Feb). */
export function monthsBefore(now: number, months: number): number {
  const d = new Date(now);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.getTime();
}

async function deleted(stmt: Stmt): Promise<number> {
  return (await stmt.run()).meta.changes;
}

/** Sign-in and change-email codes (any purpose) that have expired or are over a day old. Returns rows removed. */
export function pruneCodes(env: Env, now: number): Promise<number> {
  return deleted(env.DB.prepare('delete from email_codes where expires_at < ? or created_at < ?').bind(now, now - DAY));
}
export const pruneEmailCodes = pruneCodes;

/** Sessions past their expiry. */
export function pruneSessions(env: Env, now: number): Promise<number> {
  return deleted(env.DB.prepare('delete from sessions where expires_at < ?').bind(now));
}

/** Expired pending provider links. */
export function pruneIdentities(env: Env, now: number): Promise<number> {
  return deleted(env.DB.prepare('delete from pending_identities where expires_at < ?').bind(now));
}

/** Rate-limit events older than 24 hours (the longest window is shorter). */
export function pruneRateEvents(env: Env, now: number): Promise<number> {
  return deleted(env.DB.prepare('delete from rate_events where at < ?').bind(now - DAY));
}

// P33: accounts that cannot be deleted (an active order, a done or measuring order inside its claim window, or an open
// claim, R17/QA38) are left
// out here, in the query, so they never fill the batch. The claim window is each order's own (its guarantee period + 30 days
// after going live, plan 4), checked against ?2 (now).
const DORMANT_WHERE = `coalesce(last_seen_at, created_at) < ?1
  and not exists (select 1 from sessions s where s.user_id = users.id and s.expires_at > ?2)
  and not exists (select 1 from orders o where o.user_id = users.id
    and (o.status in (${ACTIVE_SQL}) or (o.status in ('done', 'measuring') and ${claimWindowOpenSql('?2')})
      or exists (select 1 from claims c where c.order_id = o.id and c.status = 'open')))`;

/**
 * Deletes accounts whose last sign-in or session use is more than 12 months ago (never-seen accounts count from
 * creation), that have no unexpired session and no order that blocks deletion (R17, P33), through the same deleteAccount as DELETE /api/me. At most 50 per run;
 * each account is re-checked right before it is deleted. Returns how many were deleted; failures are only counted
 * (logged as counts) so one bad account neither stops the rest nor loses the number deleted.
 */
export async function deleteDormantAccounts(env: Env, now: number): Promise<number> {
  const cutoff = monthsBefore(now, 12);
  const { results } = await env.DB.prepare(`select id from users where ${DORMANT_WHERE} order by coalesce(last_seen_at, created_at) limit ?3`)
    .bind(cutoff, now, DORMANT_BATCH).all<{ id: string }>();
  let deletedCount = 0;
  let failed = 0;
  for (const { id } of results) {
    try {
      const still = await env.DB.prepare(`select 1 as ok from users where id = ?3 and ${DORMANT_WHERE}`).bind(cutoff, now, id).first();
      if (still && (await deleteAccount(env, id))) deletedCount++;
    } catch {
      failed++;
    }
  }
  if (failed) console.error(`retention job partly failed: deleteDormantAccounts deleted=${deletedCount} failed=${failed}`);
  return deletedCount;
}

/* ---------- plan 3, Task 12: order records, id tables, jobs and stray order files ---------- */

/** Order and billing records are kept 6 years (invoices live in Holded). */
const ORDER_KEEP_MONTHS = 72;
/** Orders handled per batch; a run repeats batches until none is left. */
const ORDER_BATCH = 100;

/**
 * Deletes the orders paid more than 6 years ago, and whose refunds (credit notes) are older than that too. Every row that
 * hangs on an order goes with it: order_lines, order_events, order_files, measurements, claims and refunds by cascade (0002);
 * section F rows (funnel_events, order_outcomes, fix_outcomes) stay, set to null by their foreign key; the links without a
 * foreign key are handled here (the accepted quote deleted with its order; stripe_events, paid_sessions; queued jobs cancelled). The order's stored files
 * go first (a missing one is no error). Unpaid orders (paid_at null) never come here: `remove-unpaid` handles them.
 */
export async function pruneOrderRecords(env: Env, now: number): Promise<number> {
  const cutoff = monthsBefore(now, ORDER_KEEP_MONTHS);
  const DUE = `paid_at < ?1 and coalesce(refunded_at, 0) < ?1
    and not exists (select 1 from refunds r where r.order_id = orders.id and greatest(r.created_at, coalesce(r.finished_at, 0)) >= ?1)`;
  let removed = 0;
  for (;;) {
    const { results } = await env.DB.prepare(`select id from orders where ${DUE} order by paid_at limit ?2`).bind(cutoff, ORDER_BATCH).all<{ id: string }>();
    if (!results.length) break;
    for (const { id } of results) {
      const keys = (await env.DB.prepare('select file_key as "fileKey" from order_files where order_id = ?').bind(id).all<{ fileKey: string }>()).results.map((f) => f.fileKey);
      if (keys.length) await env.FILES.delete(keys);
      const out = await env.DB.batch([
        env.DB.prepare("update jobs set status = 'cancelled' where status = 'queued' and payload->>'orderId' = ?").bind(id),
        // The accepted quote is part of the order record (QA38): it goes with the order.
        env.DB.prepare('delete from quotes where accepted_order_id = ?').bind(id),
        env.DB.prepare('delete from stripe_events where order_id = ?').bind(id),
        env.DB.prepare('delete from paid_sessions where order_id = ?').bind(id),
        env.DB.prepare(`delete from orders where id = ?2 and ${DUE}`).bind(cutoff, id),
      ]);
      removed += out.at(-1)!.meta.changes;
    }
    if (results.length < ORDER_BATCH) break;
  }
  return removed;
}

/** Handled Stripe webhook event ids older than 90 days (Stripe stops redelivering after 3 days). */
export function pruneStripeEvents(env: Env, now: number): Promise<number> {
  return deleted(env.DB.prepare('delete from stripe_events where received_at < ?').bind(now - 90 * DAY));
}

/** Paid Checkout Session ids older than 90 days. */
export function prunePaidSessions(env: Env, now: number): Promise<number> {
  return deleted(env.DB.prepare('delete from paid_sessions where at < ?').bind(now - 90 * DAY));
}

/** Done and cancelled jobs older than 30 days (a cancelled job counts from when it was created). Failed jobs stay for a person. */
export function pruneJobs(env: Env, now: number): Promise<number> {
  return deleted(env.DB.prepare("delete from jobs where status in ('done', 'cancelled') and coalesce(done_at, created_at) < ?").bind(now - 30 * DAY));
}

/** A client upload: `u/{userId}/orders/{orderId}/inputs/…` or `…/spend-proof/…`. */
const UPLOAD_KEY = /^u\/[^/]+\/orders\/[^/]+\/(?:inputs|spend-proof)\/[^/]+$/;

/** Listing pages one sweep may read (each page holds up to 1,000 keys), so one run stays bounded. */
export const SWEEP_MAX_PAGES = 2_000;
/** Accounts read per query while sweeping. */
const SWEEP_USERS = 500;
/** The sweep's row in housekeeping_cursors. */
const SWEEP_CURSOR = 'sweepOrderFiles';

/** Accounts with an order (order files exist only under an order), by id, after `after` and up to `upTo` (inclusive). */
const SWEEP_ACCOUNTS = `select id from users u where id > ? and (? = '' or id <= ?)
  and exists (select 1 from orders o where o.user_id = u.id) order by id limit ?`;

/**
 * Carry-over from Task 8: an upload is written to the volume before its row commits, so a failure in between can leave a
 * file no row lists. For each account with an order (by id, in pages) lists `u/{id}/orders/` and deletes client uploads
 * (inputs and spend proofs) over a day old that have no live order_files row (none, or one already marked removed).
 * Deliverables and workflows are not touched; a deleted account's prefix is the `account-files` job's. At most `maxPages`
 * listing pages per run (SWEEP_MAX_PAGES). The walk is a ring: it starts after the account where the last run stopped
 * (housekeeping_cursors), wraps around to the first, and a run cut short keeps its place, so every account is reached in
 * turn and none is starved. Returns files deleted.
 */
export async function sweepOrderFiles(env: Env, now: number, maxPages = SWEEP_MAX_PAGES): Promise<number> {
  const start = (await env.DB.prepare('select after_id as "afterId" from housekeeping_cursors where job = ?').bind(SWEEP_CURSOR).first<{ afterId: string }>())?.afterId ?? '';
  const save = (afterId: string) => env.DB.prepare(
    'insert into housekeeping_cursors (job, after_id, updated_at) values (?, ?, ?) on conflict (job) do update set after_id = excluded.after_id, updated_at = excluded.updated_at',
  ).bind(SWEEP_CURSOR, afterId, now).run();
  let removed = 0;
  let pages = 0;
  let done: string | null = null;
  // The accounts after `start`, then (wrapped) the first ones up to and including `start`.
  for (const [from, upTo] of start ? [[start, ''], ['', start]] : [['', '']]) {
    let after = from!;
    for (;;) {
      const { results: users } = await env.DB.prepare(SWEEP_ACCOUNTS).bind(after, upTo, upTo, SWEEP_USERS).all<{ id: string }>();
      for (const { id } of users) {
        let cursor: string | undefined;
        do {
          if (pages >= maxPages) {
            // Next run: after the last account finished here; past this one if it alone filled the run (never stuck on it).
            await save(done ?? id);
            console.error(`sweepOrderFiles stopped at ${maxPages} pages (removed=${removed}); the next run goes on from there`);
            return removed;
          }
          pages++;
          const page = await env.FILES.list({ prefix: `u/${id}/orders/`, cursor });
          const old = page.objects.filter((o) => UPLOAD_KEY.test(o.key) && o.uploaded.getTime() < now - DAY).map((o) => o.key);
          if (old.length) {
            const marks = old.map(() => '?').join(', ');
            const live = new Set((await env.DB.prepare(`select file_key as "fileKey" from order_files where deleted_at is null and file_key in (${marks})`)
              .bind(...old).all<{ fileKey: string }>()).results.map((r) => r.fileKey));
            const stray = old.filter((k) => !live.has(k));
            if (stray.length) await env.FILES.delete(stray);
            removed += stray.length;
          }
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
        done = id;
      }
      if (users.length < SWEEP_USERS) break;
      after = users.at(-1)!.id;
    }
  }
  // The whole ring in one run: the next one starts from the first account.
  await save('');
  return removed;
}

const JOBS = {
  pruneCodes, pruneSessions, pruneIdentities, pruneRateEvents, deleteDormantAccounts,
  pruneOrderRecords, pruneStripeEvents, prunePaidSessions, pruneJobs, sweepOrderFiles,
} as const;

/** Runs every job independently. A job that throws yields null and logs only its name and the error class. */
export async function runRetention(env: Env, now: number): Promise<Record<keyof typeof JOBS, number | null>> {
  const out = {} as Record<keyof typeof JOBS, number | null>;
  for (const [name, job] of Object.entries(JOBS) as [keyof typeof JOBS, (e: Env, n: number) => Promise<number>][]) {
    try {
      out[name] = await job(env, now);
    } catch (err) {
      out[name] = null;
      console.error(`retention job failed: ${name} (${err instanceof Error ? err.name : 'error'})`);
    }
  }
  console.log(`retention: ${Object.entries(out).map(([k, v]) => `${k}=${v ?? 'failed'}`).join(' ')}`);
  return out;
}
