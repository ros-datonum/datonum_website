// Background jobs (plan 3, Task 2): Holded invoices, emails, refunds, timed order actions and n8n syncs run here, out of
// the request. Event-driven, never polled (P32): the runner wakes on
//   - a `jobs` notification (`pg_notify` in the enqueueing transaction, delivered on commit; for a second process),
//   - an in-process kick after every enqueue commits (QA5: a lost LISTEN never strands jobs this process created),
//   - one one-shot timer at the earliest time a queued job becomes due (re-armed after every run, never a fixed interval),
//   - every `onListen`: the first subscribe at startup and each driver re-listen after a lost connection (QA2).
// One process runs jobs at a time (advisory lock JOBS_LOCK); a claimed job holds a lease, so a crashed run is picked up
// once the lease expires. Handlers must be idempotent: a job can run again after a timeout or a crash.
import type { Env } from '../env';
import { JOBS_LOCK, type Db } from '../platform/pg';
import { publishAdmin } from './bus';
import { jobFailedEmail } from './emails';
import { mailerFor } from './mailer';

export type JobKind = 'holded-invoice' | 'email' | 'refund' | 'order-timer' | 'n8n-sync';
export type JobHandler = (env: Env, payload: Record<string, unknown>) => Promise<void>;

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
/** After a run of our own, a due job the claim skipped (row locked by another transaction) is tried again this soon. */
const SKIPPED_RETRY_MS = 1_000;
/** After a run that failed (database unreachable, say), one retry this much later; a second failure waits for an event. */
const ERROR_RETRY_MS = 60_000;
/** stop() waits this long for a run in progress (Docker stops the container after 10 s). */
const STOP_WAIT_MS = 5_000;

export class JobTimeoutError extends Error {
  override name = 'JobTimeoutError';
}
class NoHandlerError extends Error {
  override name = 'NoHandlerError';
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
 * hold its key. The `jobs` notification is sent in the same transaction (delivered on commit, dropped on rollback), and
 * the runners in this process are kicked once it has committed.
 */
export async function enqueue(db: Db, kind: JobKind, payload: object, o: { runAt?: number; dedupeKey?: string } = {}): Promise<void> {
  const now = Date.now();
  const row = await db
    .prepare(`insert into jobs (kind, payload, dedupe_key, run_at, created_at) values (?, ?::jsonb, ?, ?, ?)
      on conflict (dedupe_key) where status = 'queued' do nothing returning id`)
    .bind(kind, JSON.stringify(payload), o.dedupeKey ?? null, o.runAt ?? now, now)
    .first<{ id: number }>();
  if (!row) return;
  await db.prepare("select pg_notify('jobs', ?)").bind(String(row.id)).run();
  db.afterCommit(kickRunners);
}

/** Cancels the queued jobs whose dedupe key starts with `prefix` (taken literally). Returns how many. */
export async function cancelJobs(db: Db, dedupeKeyPrefix: string): Promise<number> {
  const like = `${dedupeKeyPrefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const r = await db.prepare("update jobs set status = 'cancelled' where status = 'queued' and dedupe_key like ? escape '\\'").bind(like).run();
  return r.meta.changes;
}

type JobRow = { id: number; kind: JobKind; payload: Record<string, unknown>; attempts: number };

// One statement, so the claim is its own short transaction; `skip locked` lets a second process claim other rows.
const CLAIM = `update jobs set locked_until = ?2, attempts = attempts + 1
  where id in (
    select id from jobs
    where status = 'queued' and run_at <= ?1 and (locked_until is null or locked_until < ?1)
    order by run_at limit ?3
    for update skip locked)
  returning id, kind, payload, attempts`;

// When the next queued job becomes claimable: its run_at, or just after its lease if that is later.
const NEXT_DUE = `select min(greatest(run_at, coalesce(locked_until + 1, run_at))) as at from jobs where status = 'queued'`;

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

async function runOne(env: Env, job: JobRow, now: number): Promise<Outcome> {
  let error: unknown = null;
  try {
    const handler = handlers.get(job.kind);
    if (!handler) throw new NoHandlerError(job.kind);
    await withTimeout(Promise.resolve().then(() => handler(env, job.payload)), JOB_TIMEOUT_MS);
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
  if (job.attempts > BACKOFF_MIN.length) {
    const r = await env.DB.prepare("update jobs set status = 'failed', locked_until = null, last_error = ? where id = ? and status = 'queued'")
      .bind(name, job.id).run();
    console.error(`job ${job.id} (${job.kind}) failed after ${job.attempts} attempts (${name})`);
    if (r.meta.changes) await reportFailure(env, job);
    return 'failed';
  }
  if (error instanceof JobTimeoutError) {
    // The abandoned handler may still be running: keep the lease, so nothing runs a second copy beside it (P6).
    await env.DB.prepare('update jobs set run_at = ?, locked_until = ?, last_error = ? where id = ? and status = \'queued\'')
      .bind(now + LEASE_MS, now + LEASE_MS, name, job.id).run();
  } else {
    await env.DB.prepare('update jobs set run_at = ?, locked_until = null, last_error = ? where id = ? and status = \'queued\'')
      .bind(now + BACKOFF_MIN[job.attempts - 1]! * 60_000, name, job.id).run();
  }
  return 'retry';
}

/**
 * Claims and runs every job due at `now`, CLAIM_BATCH at a time, until none is left. Success → `done`; a failure → retried
 * after BACKOFF_MIN; a timeout keeps the lease; a failure after the last retry → `failed` plus the admin notice. Call it
 * under JOBS_LOCK (startJobRunner does).
 */
export async function runDueJobs(env: Env, now: number, o: { stopped?: () => boolean } = {}): Promise<{ done: number; failed: number }> {
  let done = 0;
  let failed = 0;
  while (!o.stopped?.()) {
    const { results } = await env.DB.prepare(CLAIM).bind(now, now + LEASE_MS, CLAIM_BATCH).all<JobRow>();
    if (!results.length) break;
    const outcomes = await Promise.all(results.map((job) => runOne(env, job, now)));
    for (const r of outcomes) {
      if (r === 'done') done++;
      else if (r === 'failed') failed++;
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
    const at = (await env.DB.prepare(NEXT_DUE).first<{ at: number | null }>())?.at ?? null;
    if (stopped) return;
    if (at === null) return clearTimer();
    const t = now();
    if (at > t) return armAt(at);
    // Due now but not claimed. After our own run: a row another transaction held; try again shortly. With the lock held
    // by another process: that process runs it; look again once its lease would have run out.
    armAt(t + (ranHere ? SKIPPED_RETRY_MS : LEASE_MS));
  };

  const runOnce = async () => {
    const r = await env.DB.tryLock(JOBS_LOCK, () => runDueJobs(env, now(), { stopped: () => stopped }));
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
          // One retry, then wait for an event (a kick, a notification, or onListen after the driver reconnects): nothing
          // repeats on a timer while the database is unreachable.
          if (++failures === 1 && !stopped) armAt(now() + ERROR_RETRY_MS);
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
