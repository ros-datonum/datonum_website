import type { Env } from './env';
import type { Stmt } from './platform/pg';
import { deleteAccount } from './lib/accounts';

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

/** Anonymous scan counters older than 24 months. */
export function pruneAnonScans(env: Env, now: number): Promise<number> {
  return deleted(env.DB.prepare('delete from anon_scans where at < ?').bind(monthsBefore(now, 24)));
}

const DORMANT_WHERE = `coalesce(last_seen_at, created_at) < ?1
  and not exists (select 1 from sessions s where s.user_id = users.id and s.expires_at > ?2)`;

/**
 * Deletes accounts whose last sign-in or session use is more than 12 months ago (never-seen accounts count from
 * creation) and that have no unexpired session, through the same deleteAccount as DELETE /api/me. At most 50 per run;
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

const JOBS = { pruneCodes, pruneSessions, pruneIdentities, pruneRateEvents, pruneAnonScans, deleteDormantAccounts } as const;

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
