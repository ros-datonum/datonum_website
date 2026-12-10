import type { Env } from './env';
import { deleteAccount } from './lib/accounts';

const DAY = 86_400_000;
/** Dormant accounts handled per run, so one run stays inside Worker limits; the daily schedule works through a backlog. */
const DORMANT_BATCH = 50;

/** `now` minus whole calendar months (UTC). */
function monthsBefore(now: number, months: number): number {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.getTime();
}

async function deleted(stmt: D1PreparedStatement): Promise<number> {
  return (await stmt.run()).meta.changes ?? 0;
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

/**
 * Deletes accounts whose last sign-in is more than 12 months ago (never-seen accounts count from creation),
 * through the same deleteAccount as DELETE /api/me. At most 50 per run; returns how many were deleted.
 * One account failing does not stop the rest.
 */
export async function deleteDormantAccounts(env: Env, now: number): Promise<number> {
  const cutoff = monthsBefore(now, 12);
  const { results } = await env.DB.prepare('select id from users where coalesce(last_seen_at, created_at) < ? order by coalesce(last_seen_at, created_at) limit ?')
    .bind(cutoff, DORMANT_BATCH).all<{ id: string }>();
  let n = 0;
  let failed = 0;
  for (const { id } of results) {
    try {
      if (await deleteAccount(env, id)) n++;
    } catch {
      failed++;
    }
  }
  if (failed) throw new Error(`${failed} of ${results.length} dormant accounts failed`);
  return n;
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
