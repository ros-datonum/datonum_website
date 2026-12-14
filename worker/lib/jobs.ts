// Background jobs (plan 3, Task 2): Holded invoices, emails, refunds, timed order actions, n8n syncs and VIES re-checks run
// here, out of the request. Event-driven, never polled (P32): the runner wakes on
//   - a `jobs` notification (`pg_notify` in the enqueueing transaction, delivered on commit; for a second process),
//   - an in-process kick after every enqueue commits (QA5: a lost LISTEN never strands jobs this process created),
//   - one one-shot timer at the earliest time a queued job becomes due (re-armed after every run, never a fixed interval),
//   - every `onListen`: the first subscribe at startup and each driver re-listen after a lost connection (QA2).
// One process runs jobs at a time (advisory lock JOBS_LOCK); a claimed job holds a lease, so a crashed run is picked up
// once the lease expires. A due job whose row another transaction holds is waited for (the claim blocks on the row lock,
// bounded by lock_timeout), never retried on a timer (QA11).
//
// Delivery is at least once. Handlers must be idempotent: a job runs again after a timeout, a crash, or a handler that
// succeeded but whose `done` update failed. Cancellation wins: every outcome update requires `status = 'queued'`, so a job
// cancelled while its handler runs (also by the handler's own transaction cancelling its key prefix) ends `cancelled`;
// the side effects that handler already caused still happen. A running (leased) job is still `queued`, so it still holds
// its dedupe key: an enqueue with that key while it runs is a no-op.
import type { Env } from '../env';
import { JOBS_LOCK, type Db } from '../platform/pg';
import { publishAdmin } from './bus';
import { jobFailedEmail } from './emails';
import { mailerFor } from './mailer';

export type JobKind = 'holded-invoice' | 'email' | 'refund' | 'order-timer' | 'n8n-sync' | 'account-files' | 'vies-check';
/** A handler gets the job's JSON payload and the job's own id (to check, in its own transaction, that it was not cancelled). */
export type JobHandler = (env: Env, payload: Record<string, unknown>, job: { id: number }) => Promise<void>;

/** A claimed job is held this long; another run may take it only after the lease has expired. */
export const LEASE_MS = 10 * 60_000;
/** A handler that runs longer is abandoned for this run (it keeps the lease, P6). */
export const JOB_TIMEOUT_MS = 120_000;
/** Minutes to wait before retry 1, 2, 3 and 4. A job that fails once more after the last retry is `failed`. */
export const BACKOFF_MIN = [1, 5, 30, 120] as const;
/** Jobs claimed per round; their handlers run side by side, so a round ends well within the lease. */
export const CLAIM_BATCH = 20;

/** Longest delay setTimeout accepts (about 24.8 days); a later due time is reached by re-arming. */
const MAX_DELAY = 2_147_483_647;
/**
 * After a run that failed (database unreachable, a lock timeout), one retry this much later. If that fails too, the runner
 * arms the next due time it last knew (if still ahead) and otherwise waits for an event: nothing repeats while it fails.
 */
const ERROR_RETRY_MS = 60_000;
/** stop() waits this long for a run in progress (Docker stops the container after 10 s). */
const STOP_WAIT_MS = 5_000;

export class JobTimeoutError extends Error {
  override name = 'JobTimeoutError';
}
class NoHandlerError extends Error {
  override name = 'NoHandlerError';
}

/**
 * Thrown by a handler that must not run again by itself (a retry could do harm, P8): the job is `failed` at once, with no
 * backoff. The handler has already queued its own, more specific notice, so the generic job-failed email is not sent; the
 * admin `job_failed` stream event still is. Subclass it per case (InvoiceNeedsAttention).
 */
export class FailJobNow extends Error {
  override name = 'FailJobNow';
}

const handlers = new Map<JobKind, JobHandler>();

/** Sets the handler of `kind` (a later call replaces it). Handlers get the job's JSON payload. */
export function registerJob(kind: JobKind, handler: JobHandler): void {
  handlers.set(kind, handler);
}

/** The wake functions of the runners in this process: enqueue kicks them after its transaction commits (QA5). */
const kicks = new Set<() => void>();
const kickRunners = () => {
  for (const wake of [...kicks]) wake();
};

/**
 * Queues a job. Call it with the transaction's `db`, so the job exists only if the transaction commits. With `dedupeKey`
 * a second enqueue is a no-op while a job with that key is still queued (P1); a done, failed or cancelled job does not
 * hold its key, a running (leased) one does. The `jobs` notification is sent in the same transaction (delivered on commit,
 * dropped on rollback), and the runners in this process are kicked once it has committed. Returns the new job's id, or
 * null when a queued job already holds `dedupeKey`.
 */
export async function enqueue(db: Db, kind: JobKind, payload: object, o: { runAt?: number; dedupeKey?: string } = {}): Promise<{ id: number } | null> {
  const now = Date.now();
  const row = await db
    .prepare(`insert into jobs (kind, payload, dedupe_key, run_at, created_at) values (?, ?::jsonb, ?, ?, ?)
      on conflict (dedupe_key) where status = 'queued' do nothing returning id`)
    .bind(kind, JSON.stringify(payload), o.dedupeKey ?? null, o.runAt ?? now, now)
    .first<{ id: number }>();
  if (!row) return null;
  await db.prepare("select pg_notify('jobs', ?)").bind(String(row.id)).run();
  db.afterCommit(kickRunners);
  return { id: row.id };
}

/** A LIKE pattern (with `escape '\\'`) matching every dedupe key that starts with `prefix`, taken literally. */
export const keyPrefixLike = (prefix: string): string => `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Cancels the queued jobs whose dedupe key starts with `prefix` (taken literally). Returns how many. */
export async function cancelJobs(db: Db, dedupeKeyPrefix: string): Promise<number> {
  const like = keyPrefixLike(dedupeKeyPrefix);
  const r = await db.prepare("update jobs set status = 'cancelled' where status = 'queued' and dedupe_key like ? escape '\\'").bind(like).run();
  return r.meta.changes;
}

type JobRow = { id: number; kind: JobKind; payload: Record<string, unknown>; attempts: number; locked_until: number };

// One statement, so the claim is its own short transaction. No `skip locked` (QA11): JOBS_LOCK already serialises
// claimers, and a row held by another transaction (a cancel, an update by a handler) is waited for; Postgres resumes the
// claim when that transaction ends, and lock_timeout (5 s) bounds the wait (a timeout fails the run).
const CLAIM = `update jobs set locked_until = ?2, attempts = attempts + 1
  where id in (
    select id from jobs
    where status = 'queued' and run_at <= ?1 and (locked_until is null or locked_until < ?1)
    order by run_at limit ?3
    for update)
  returning id, kind, payload, attempts, locked_until`;

// When the next queued job becomes claimable: its run_at, or just after its lease if that is later.
// `future`: the earliest such time after ?1 (now), remembered for a run that fails (QA14).
const NEXT_DUE = `select min(due) as at, min(due) filter (where due > ?1) as future
  from (select greatest(run_at, coalesce(locked_until + 1, run_at)) as due from jobs where status = 'queued') q`;

const errName = (e: unknown) => (e instanceof Error ? e.name : 'Error');

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new JobTimeoutError(`job ran over ${ms} ms`)), ms); // one-shot per handler
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

/** The job-failed notice: one email to each ADMIN_EMAILS address, sent directly (P43), and one admin stream event. */
async function reportFailure(env: Env, job: JobRow): Promise<void> {
  const admins = [...new Set(env.ADMIN_EMAILS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];
  const mail = jobFailedEmail(job.id, job.kind);
  for (const to of admins) {
    try {
      await mailerFor(env).send({ to, subject: mail.subject, html: mail.html, text: mail.text, tags: ['job-failed'] });
    } catch (err) {
      console.error(`job-failed email not sent (${errName(err)})`);
    }
  }
  publishAdmin({ type: 'admin', change: 'job_failed', jobId: job.id });
}

type Outcome = 'done' | 'retry' | 'failed';

async function runOne(env: Env, job: JobRow, clock: () => number): Promise<Outcome> {
  let error: unknown = null;
  try {
    const handler = handlers.get(job.kind);
    if (!handler) throw new NoHandlerError(job.kind);
    await withTimeout(Promise.resolve().then(() => handler(env, job.payload, { id: job.id })), JOB_TIMEOUT_MS);
  } catch (err) {
    error = err ?? new Error('job failed');
  }
  // `status = 'queued'` in every update: a job cancelled while its handler ran stays cancelled.
  if (!error) {
    await env.DB.prepare("update jobs set status = 'done', done_at = ?, locked_until = null, last_error = null where id = ? and status = 'queued'")
      .bind(Date.now(), job.id).run();
    return 'done';
  }
  // Only the error class is stored: messages may carry client data.
  const name = errName(error).slice(0, 100);
  if (error instanceof FailJobNow) {
    const r = await env.DB.prepare("update jobs set status = 'failed', locked_until = null, last_error = ? where id = ? and status = 'queued'")
      .bind(name, job.id).run();
    console.error(`job ${job.id} (${job.kind}) failed at once (${name})`);
    if (r.meta.changes) publishAdmin({ type: 'admin', change: 'job_failed', jobId: job.id });
    return 'failed';
  }
  if (job.attempts > BACKOFF_MIN.length) {
    // A timeout keeps the lease: the abandoned handler may still run, and an admin retry waits for the lease to pass (T8-m1).
    const lease = error instanceof JobTimeoutError ? job.locked_until : null;
    const r = await env.DB.prepare("update jobs set status = 'failed', locked_until = ?, last_error = ? where id = ? and status = 'queued'")
      .bind(lease, name, job.id).run();
    console.error(`job ${job.id} (${job.kind}) failed after ${job.attempts} attempts (${name})`);
    if (r.meta.changes) await reportFailure(env, job);
    return 'failed';
  }
  if (error instanceof JobTimeoutError) {
    // The abandoned handler may still be running: keep the lease the claim set, so nothing runs a second copy beside it (P6).
    await env.DB.prepare('update jobs set run_at = ?, locked_until = ?, last_error = ? where id = ? and status = \'queued\'')
      .bind(job.locked_until, job.locked_until, name, job.id).run();
  } else {
    // The backoff counts from the failure, read now (a handler may have run for minutes).
    await env.DB.prepare('update jobs set run_at = ?, locked_until = null, last_error = ? where id = ? and status = \'queued\'')
      .bind(clock() + BACKOFF_MIN[job.attempts - 1]! * 60_000, name, job.id).run();
  }
  return 'retry';
}

/**
 * Claims and runs every due job, CLAIM_BATCH at a time, until none is left. Success → `done`; a failure → retried after
 * BACKOFF_MIN from the failure time; a timeout keeps the lease; a failure after the last retry → `failed` plus the admin
 * notice. `now` is the clock (read for each claim's cutoff and lease and at each outcome), or a fixed time. Every job of a
 * batch settles before an error (a failed outcome update) is passed on. Call it under JOBS_LOCK (startJobRunner does).
 */
export async function runDueJobs(
  env: Env, now: number | (() => number) = Date.now, o: { stopped?: () => boolean } = {},
): Promise<{ done: number; failed: number }> {
  const clock = typeof now === 'number' ? () => now : now;
  let done = 0;
  let failed = 0;
  while (!o.stopped?.()) {
    const at = clock();
    const { results } = await env.DB.prepare(CLAIM).bind(at, at + LEASE_MS, CLAIM_BATCH).all<JobRow>();
    if (!results.length) break;
    const settled = await Promise.allSettled(results.map((job) => runOne(env, job, clock)));
    const rejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (rejected) throw rejected.reason;
    for (const r of settled) {
      if (r.status !== 'fulfilled') continue;
      if (r.value === 'done') done++;
      else if (r.value === 'failed') failed++;
    }
  }
  return { done, failed };
}

/**
 * Starts the runner. A wake while a run is in progress sets one "again" flag, so any number of wakes during a run give
 * one more run. `wake()` asks for a run; `stop()` ends the runner (no more wakes, no timer, no listener).
 */
export function startJobRunner(env: Env, o: { now?: () => number } = {}): { wake(): void; stop(): Promise<void> } {
  const now = o.now ?? (() => Date.now());
  let stopped = false;
  let running: Promise<void> | null = null;
  let again = false;
  let failures = 0;
  /**
   * The earliest due time still in the future when the last re-arm ran (null: none). Armed after repeated failures, so a
   * job that keeps failing the run (the earliest one, say) does not hide a later one (QA14).
   */
  let knownNext: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unlisten: (() => Promise<void>) | null = null;

  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  /** One one-shot timer for epoch ms `at`; past the setTimeout limit it re-arms itself without asking the database. */
  const armAt = (at: number) => {
    clearTimer();
    if (stopped) return;
    const wait = Math.min(Math.max(at - now(), 0), MAX_DELAY);
    timer = setTimeout(() => {
      timer = undefined;
      if (now() < at) armAt(at);
      else wake();
    }, wait); // timer-ok: one-shot at a known due time
    (timer as { unref?: () => void }).unref?.();
  };

  /** Arms the timer for the next due job, or clears it when nothing is queued. */
  const rearm = async (ranHere: boolean) => {
    const row = await env.DB.prepare(NEXT_DUE).bind(now()).first<{ at: number | null; future: number | null }>();
    const at = row?.at ?? null;
    knownNext = row?.future ?? null;
    if (stopped) return;
    if (at === null) return clearTimer();
    // After our own run a job can only be due already if it fell due after the last claim: run for it at once (the claim
    // waits on locked rows instead of skipping them, so this cannot repeat). With the lock held by another process, that
    // process runs due jobs; look again once its lease would have run out.
    if (ranHere || at > now()) return armAt(at);
    armAt(now() + LEASE_MS);
  };

  const runOnce = async () => {
    const r = await env.DB.tryLock(JOBS_LOCK, () => runDueJobs(env, now, { stopped: () => stopped }));
    if (stopped) return;
    await rearm(r.ran);
  };

  function wake(): void {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await runOnce();
          failures = 0;
        } catch (err) {
          console.error(`jobs run failed (${errName(err)})`);
          // One retry; after that only the next due time already known (if still ahead), then events (a kick, a
          // notification, or onListen after the driver reconnects): nothing repeats on a timer while runs fail.
          if (!stopped) {
            if (++failures === 1) armAt(now() + ERROR_RETRY_MS);
            else if (knownNext !== null && knownNext > now()) armAt(knownNext);
            else clearTimer();
          }
        }
      } while (again && !stopped);
    })().finally(() => {
      running = null;
    });
  }

  kicks.add(wake);
  // The first onListen is the startup scan; later ones follow each driver re-listen (QA2). Never re-listen here.
  void env.DB.listen('jobs', () => wake(), () => wake()).then(
    (sub) => {
      if (stopped) void sub.unlisten().catch(() => undefined);
      else unlisten = () => sub.unlisten();
    },
    (err) => {
      console.error(`jobs listen failed (${errName(err)})`);
      wake();
    },
  );

  let stopping: Promise<void> | undefined;
  return {
    wake,
    stop() {
      return (stopping ??= (async () => {
        stopped = true;
        kicks.delete(wake);
        clearTimer();
        await unlisten?.().catch(() => undefined);
        if (running) {
          let cap: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([running, new Promise<void>((r) => { cap = setTimeout(r, STOP_WAIT_MS); })]); // timer-ok: shutdown cap
          clearTimeout(cap);
        }
      })());
    },
  };
}
