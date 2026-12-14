// The event-driven job runner (plan 3, Task 2): enqueue with pg_notify in the caller's transaction, an in-process kick after
// commit (QA5), a one-shot timer at the earliest due time, the lease, the backoff and the job-failed notice. No periodic
// schedule of any kind (P32). Real-Postgres races are in pg-concurrency.test.ts ("one runner on postgres").
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { recordEvent } from '../../worker/lib/facts';
import {
  BACKOFF_MIN, JOB_TIMEOUT_MS, LEASE_MS, cancelJobs, enqueue, registerJob, runDueJobs, startJobRunner, type JobKind,
} from '../../worker/lib/jobs';
import { testMailer } from '../../worker/lib/mailer';
import type { Db } from '../../worker/platform/pg';
import { env } from './env';

const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);
const MIN = 60_000;

/** Lets PGlite and the runner's promise chains settle without moving the (fake) clock. */
async function settle(cond: () => boolean | Promise<boolean> = () => false, rounds = 400): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (await cond()) return;
    await new Promise((r) => setImmediate(r));
  }
}

type Spy = {
  db: Db;
  queries: string[];
  locks: number;
  onListen: (() => void) | null;
  onNotify: ((p: string) => void) | null;
};

/** A Db that counts statements and lock attempts; with `fakeListen` it never receives notifications and lets the test call onListen. */
function spyDb(target: Db, o: { fakeListen?: boolean } = {}): Spy {
  const spy: Spy = { db: target, queries: [], locks: 0, onListen: null, onNotify: null };
  spy.db = new Proxy(target, {
    get(t, k) {
      if (k === 'prepare') return (sql: string) => (spy.queries.push(sql), t.prepare(sql));
      if (k === 'tryLock') return (key: number, fn: () => Promise<unknown>) => (spy.locks++, t.tryLock(key, fn));
      if (k === 'listen' && o.fakeListen) {
        return async (_ch: string, n: (p: string) => void, l: () => void) => {
          spy.onNotify = n;
          spy.onListen = l;
          l();
          return { unlisten: async () => undefined };
        };
      }
      const v = Reflect.get(t, k);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return spy;
}

// Timers set by the runner (and by withTimeout), not PGlite's: its wasm build arms a 10 s itimer of its own on some
// statements, which would blur timers().
const live = new Set<unknown>();
let restoreTimers = () => undefined as void;
function trackTimers(): void {
  const st = globalThis.setTimeout;
  const ct = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
    if (new Error().stack?.includes('pglite')) return st(fn, ms, ...a);
    const id: unknown = st(() => { live.delete(id); fn(...a); }, ms);
    live.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => { live.delete(id); ct(id as never); }) as typeof clearTimeout;
  restoreTimers = () => { globalThis.setTimeout = st; globalThis.clearTimeout = ct; live.clear(); };
}
const timers = () => live.size;

const runners: { stop(): Promise<void> }[] = [];
function start(e: Env, o?: Parameters<typeof startJobRunner>[1]) {
  const r = startJobRunner(e, o);
  runners.push(r);
  return r;
}

const job = (id: number) => env.DB.prepare('select * from jobs where id = ?').bind(id).first<Record<string, any>>();
const jobs = () => env.DB.prepare('select * from jobs order by id').all<Record<string, any>>().then((r) => r.results);
/** A queued job written straight to the table: no notification and no kick. */
const insertJob = (runAt: number, payload: object = {}) =>
  env.DB.prepare("insert into jobs (kind, payload, run_at, created_at) values ('email', ?::jsonb, ?, ?)").bind(JSON.stringify(payload), runAt, Date.now()).run();
const lastId = () => env.DB.prepare('select max(id) as id from jobs').first<number>('id').then((v) => v!);

let calls: { kind: JobKind; payload: unknown }[] = [];
const ok = async (_e: Env, payload: unknown) => void calls.push({ kind: 'email', payload });

beforeEach(async () => {
  calls = [];
  testMailer.reset();
  openBus();
  await env.DB.exec('delete from jobs');
  registerJob('email', ok);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 });
  trackTimers();
});

afterEach(async () => {
  // Stop while the fake clock still owns any pending timer, then go back to real time.
  for (const r of runners.splice(0)) await r.stop();
  restoreTimers();
  vi.useRealTimers();
});

describe('enqueue and wake-ups', () => {
  it('a job enqueued in a committed transaction runs once and is done without any timer firing', async () => {
    start(env);
    await settle();
    await env.DB.tx(async (t) => {
      await enqueue(t, 'email', { template: 'x', n: 1 });
    });
    await settle(async () => (await job(await lastId()))?.status === 'done');
    const row = await job(await lastId());
    expect(row).toMatchObject({ status: 'done', attempts: 1, locked_until: null, last_error: null });
    expect(row!.done_at).toBe(T0);
    expect(calls).toEqual([{ kind: 'email', payload: { template: 'x', n: 1 } }]);
    // Nothing waited on the clock: the fake clock never moved, so no timer can have fired, and none is left.
    expect(Date.now()).toBe(T0);
    await settle(() => timers() === 0);
    expect(timers()).toBe(0);
  });

  it('an enqueue in a rolled-back transaction leaves no job and no wake', async () => {
    // A real LISTEN here: neither the notification nor the in-process kick may arrive.
    const spy = spyDb(env.DB);
    start({ ...env, DB: spy.db });
    await settle(() => spy.locks > 0);
    await settle();
    const locks = spy.locks;
    await expect(env.DB.tx(async (t) => {
      await enqueue(t, 'email', { n: 1 });
      throw new Error('stop');
    })).rejects.toThrow('stop');
    await settle();
    expect(await jobs()).toEqual([]);
    expect(spy.locks).toBe(locks);
    expect(calls).toEqual([]);
  });

  it('a job due in 3 days runs when the clock reaches it and not before: one timer armed, no queries in between', async () => {
    const spy = spyDb(env.DB, { fakeListen: true });
    const r = start({ ...env, DB: spy.db });
    await settle(() => spy.locks > 0);
    await insertJob(T0 + 3 * 86_400_000, { later: true });
    r.wake();
    await settle(() => timers() === 1);
    await settle();
    expect(timers()).toBe(1);
    const queries = spy.queries.length;
    await vi.advanceTimersByTimeAsync(3 * 86_400_000 - 1);
    expect(spy.queries.length).toBe(queries);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await settle(() => calls.length > 0);
    await settle(async () => (await job(await lastId()))?.status === 'done');
    expect(calls).toEqual([{ kind: 'email', payload: { later: true } }]);
    await settle(() => timers() === 0);
    expect(timers()).toBe(0);
  });

  it('a startup with due jobs runs them without a notification', async () => {
    await env.DB.prepare("insert into jobs (kind, payload, run_at, created_at) values ('email', '{\"a\":1}', ?, ?)").bind(T0 - 5 * MIN, T0 - 5 * MIN).run();
    const spy = spyDb(env.DB, { fakeListen: true });
    start({ ...env, DB: spy.db });
    await settle(async () => (await jobs())[0]?.status === 'done');
    expect((await jobs())[0]).toMatchObject({ status: 'done', attempts: 1 });
    expect(calls).toHaveLength(1);
  });

  it('a job whose lease expired (a crashed run) is picked up at startup', async () => {
    await env.DB.prepare("insert into jobs (kind, payload, run_at, created_at, attempts, locked_until) values ('email', '{}', ?, ?, 1, ?)")
      .bind(T0 - 20 * MIN, T0 - 20 * MIN, T0 - 1).run();
    start({ ...env, DB: spyDb(env.DB, { fakeListen: true }).db });
    await settle(async () => (await jobs())[0]?.status === 'done');
    expect((await jobs())[0]).toMatchObject({ status: 'done', attempts: 2 });
  });

  it('a job still under a live lease waits for the lease, then runs', async () => {
    await env.DB.prepare("insert into jobs (kind, payload, run_at, created_at, attempts, locked_until) values ('email', '{}', ?, ?, 1, ?)")
      .bind(T0 - MIN, T0 - MIN, T0 + 4 * MIN).run();
    start({ ...env, DB: spyDb(env.DB, { fakeListen: true }).db });
    await settle(() => timers() === 1);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(4 * MIN);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await settle(async () => (await jobs())[0]?.status === 'done');
    expect(calls).toHaveLength(1);
  });

  it('a second onListen call (a LISTEN reconnect) triggers one full run', async () => {
    const spy = spyDb(env.DB, { fakeListen: true });
    start({ ...env, DB: spy.db });
    await settle(() => spy.locks === 1);
    await settle();
    expect(spy.locks).toBe(1);
    // Inserted while the listen connection was down: no notification, no kick.
    await env.DB.prepare("insert into jobs (kind, payload, run_at, created_at) values ('email', '{}', ?, ?)").bind(T0, T0).run();
    spy.onListen!();
    await settle(async () => (await jobs())[0]?.status === 'done');
    await settle();
    expect(spy.locks).toBe(2);
    expect(calls).toHaveLength(1);
  });

  it('a notification wakes the runner (another process enqueued)', async () => {
    const spy = spyDb(env.DB, { fakeListen: true });
    start({ ...env, DB: spy.db });
    await settle(() => spy.locks === 1);
    await env.DB.prepare("insert into jobs (kind, payload, run_at, created_at) values ('email', '{}', ?, ?)").bind(T0, T0).run();
    spy.onNotify!('1');
    await settle(async () => (await jobs())[0]?.status === 'done');
    expect(calls).toHaveLength(1);
  });

  it('no periodic query: with no jobs and 24 hours passing, nothing runs after the startup run', async () => {
    const spy = spyDb(env.DB, { fakeListen: true });
    start({ ...env, DB: spy.db });
    await settle(() => spy.locks === 1);
    await settle();
    const queries = spy.queries.length;
    expect(timers()).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    await settle();
    expect(spy.queries.length).toBe(queries);
    expect(spy.locks).toBe(1);
  });

  it('a wake during a run sets one "again" flag: many wakes give one more run, not many', async () => {
    let release!: () => void;
    registerJob('email', () => new Promise<void>((r) => (release = r)));
    const spy = spyDb(env.DB, { fakeListen: true });
    const r = start({ ...env, DB: spy.db });
    await settle(() => spy.locks === 1);
    await settle();
    await enqueue(env.DB, 'email', {});
    await settle(() => release !== undefined);
    for (let i = 0; i < 10; i++) r.wake();
    release();
    await settle(async () => (await jobs())[0]?.status === 'done');
    await settle();
    // startup, the enqueue kick, and one more for the ten wakes during the run.
    expect(spy.locks).toBe(3);
  });

  it('a timer beyond the 24.8-day setTimeout limit is re-armed without a query and fires on time', async () => {
    const spy = spyDb(env.DB, { fakeListen: true });
    const r = start({ ...env, DB: spy.db });
    await settle(() => spy.locks === 1);
    const at = T0 + 40 * 86_400_000;
    await insertJob(at);
    r.wake();
    await settle(() => timers() === 1);
    await settle();
    const queries = spy.queries.length;
    await vi.advanceTimersByTimeAsync(2_147_483_647);
    expect(timers()).toBe(1);
    expect(spy.queries.length).toBe(queries);
    await vi.advanceTimersByTimeAsync(at - Date.now() - 1);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await settle(() => calls.length === 1);
    expect(calls).toHaveLength(1);
  });

  it('with the lock held by another process the runner runs nothing, re-arms from the database and does not spin', async () => {
    const spy = spyDb(env.DB, { fakeListen: true });
    const held: Db = new Proxy(spy.db, {
      get(t, k) {
        if (k === 'tryLock') return async () => (spy.locks++, { ran: false });
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const r = start({ ...env, DB: held });
    await settle(() => spy.locks === 1);
    // A future job: the timer is set for it.
    await insertJob(T0 + 5 * MIN);
    r.wake();
    await settle(() => timers() === 1);
    await settle();
    expect(spy.locks).toBe(2);
    // A job due now that the other process will run: look again after one lease, not in a loop.
    await insertJob(T0 - 1);
    r.wake();
    await settle(() => spy.locks === 3);
    await settle();
    expect(timers()).toBe(1);
    await vi.advanceTimersByTimeAsync(5 * MIN - 1);
    expect(spy.locks).toBe(3);
    expect(calls).toEqual([]);
  });

  it('stop() ends the runner: no more wakes, no timer, no listener', async () => {
    const spy = spyDb(env.DB, { fakeListen: true });
    const r = start({ ...env, DB: spy.db });
    await settle(() => spy.locks === 1);
    await enqueue(env.DB, 'email', {}, { runAt: T0 + MIN });
    await settle(() => timers() === 1);
    await r.stop();
    expect(timers()).toBe(0);
    const locks = spy.locks;
    r.wake();
    await enqueue(env.DB, 'email', {});
    await vi.advanceTimersByTimeAsync(2 * MIN);
    await settle();
    expect(spy.locks).toBe(locks);
    expect(calls).toEqual([]);
  });
});

describe('failures, backoff and the lease', () => {
  it('a throwing handler is retried at exactly +1, +5, +30 and +120 minutes, then failed with one admin email and one job_failed event', async () => {
    expect(BACKOFF_MIN).toEqual([1, 5, 30, 120]);
    class QuotaError extends Error { name = 'QuotaError'; }
    const attempts: number[] = [];
    registerJob('email', async () => {
      attempts.push(Date.now());
      throw new QuotaError('customer secret detail');
    });
    const admin: LiveEvent[] = [];
    const users: LiveEvent[] = [];
    const offA = subscribe({ userId: 'admin', sessionHash: 'a', isAdmin: true }, (e) => admin.push(e));
    const offU = subscribe({ userId: 'someone', sessionHash: 'u', isAdmin: false }, (e) => users.push(e));
    try {
      start({ ...env, DB: spyDb(env.DB, { fakeListen: true }).db });
      await settle(() => timers() === 0);
      await enqueue(env.DB, 'email', { template: 'x' });
      const id = await lastId();
      await settle(() => attempts.length === 1);
      await settle(async () => (await job(id))?.attempts === 1 && (await job(id))?.locked_until === null);
      let t = T0;
      for (const [i, m] of BACKOFF_MIN.entries()) {
        const row = await job(id);
        expect(row).toMatchObject({ status: 'queued', attempts: i + 1, run_at: t + m * MIN, locked_until: null, last_error: 'QuotaError' });
        // Not at the lease expiry, not a moment early.
        await vi.advanceTimersByTimeAsync(m * MIN - 1);
        expect(attempts).toHaveLength(i + 1);
        await vi.advanceTimersByTimeAsync(1);
        t += m * MIN;
        await settle(() => attempts.length === i + 2);
        await settle(async () => (await job(id))?.attempts === i + 2 && ((await job(id))?.locked_until === null));
        expect(attempts[i + 1]).toBe(t);
      }
      const row = await job(id);
      expect(row).toMatchObject({ status: 'failed', attempts: 5, last_error: 'QuotaError', locked_until: null });
      expect(JSON.stringify(row)).not.toContain('customer secret detail');
      const mails = testMailer.sent.filter((m) => m.tags.includes('job-failed'));
      expect(mails).toHaveLength(1);
      expect(mails[0]!.to).toBe('hello@datonum.com');
      expect(mails[0]!.text).toContain(`#${id}`);
      expect(mails[0]!.text).toContain('email');
      expect(mails[0]!.text).not.toContain('customer secret detail');
      expect(admin).toEqual([{ type: 'admin', change: 'job_failed', jobId: id }]);
      expect(users).toEqual([]);
      // Nothing is left to wake for.
      await settle();
      expect(timers()).toBe(0);
    } finally {
      offA();
      offU();
    }
  });

  it('the job-failed email goes to every admin address, once each', async () => {
    registerJob('email', async () => { throw new TypeError('x'); });
    await env.DB.prepare("insert into jobs (kind, payload, run_at, created_at, attempts) values ('email', '{}', ?, ?, 4)").bind(T0, T0).run();
    const r = await runDueJobs({ ...env, ADMIN_EMAILS: ' ros@datonum.com, Hello@datonum.com ,,ros@datonum.com' }, T0);
    expect(r).toEqual({ done: 0, failed: 1 });
    expect(testMailer.sent.map((m) => m.to).sort()).toEqual(['hello@datonum.com', 'ros@datonum.com']);
    expect((await jobs())[0]).toMatchObject({ status: 'failed', last_error: 'TypeError' });
  });

  it('a handler that exceeds JOB_TIMEOUT_MS keeps its lease and is not run again before LEASE_MS', async () => {
    expect(JOB_TIMEOUT_MS).toBe(120_000);
    expect(LEASE_MS).toBe(600_000);
    let started = 0;
    registerJob('email', () => { started++; return new Promise<void>(() => undefined); });
    start({ ...env, DB: spyDb(env.DB, { fakeListen: true }).db });
    await settle(() => timers() === 0);
    await enqueue(env.DB, 'email', {});
    const id = await lastId();
    await settle(() => started === 1);
    await vi.advanceTimersByTimeAsync(JOB_TIMEOUT_MS);
    await settle(async () => (await job(id))?.last_error === 'JobTimeoutError');
    expect(await job(id)).toMatchObject({ status: 'queued', attempts: 1, run_at: T0 + LEASE_MS, locked_until: T0 + LEASE_MS, last_error: 'JobTimeoutError' });
    await vi.advanceTimersByTimeAsync(LEASE_MS - JOB_TIMEOUT_MS);
    await settle();
    expect(started).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle(() => started === 2);
    expect(started).toBe(2);
    // Let the second attempt time out too, so the runner is idle when the test stops it.
    await vi.advanceTimersByTimeAsync(JOB_TIMEOUT_MS);
    await settle(async () => (await job(id))?.run_at === T0 + LEASE_MS + 1 + LEASE_MS);
    expect(await job(id)).toMatchObject({ attempts: 2, run_at: T0 + LEASE_MS + 1 + LEASE_MS });
  });

  it('T8-m1: a handler that times out on its last attempt fails the job but keeps the lease', async () => {
    registerJob('email', () => new Promise<void>(() => undefined));
    start({ ...env, DB: spyDb(env.DB, { fakeListen: true }).db });
    await settle(() => timers() === 0);
    await env.DB.prepare("insert into jobs (kind, payload, run_at, created_at, attempts) values ('email', '{}', ?, ?, 4)").bind(T0, T0).run();
    const id = await lastId();
    await vi.advanceTimersByTimeAsync(1);
    await settle(async () => (await job(id))?.status === 'queued' && (await job(id))?.attempts === 5);
    await vi.advanceTimersByTimeAsync(JOB_TIMEOUT_MS);
    await settle(async () => (await job(id))?.status === 'failed');
    expect(await job(id)).toMatchObject({ status: 'failed', last_error: 'JobTimeoutError', locked_until: T0 + LEASE_MS });
  });

  it('the backoff counts from the failure time, not from when the run started (one clock read per outcome)', async () => {
    registerJob('email', () => new Promise<void>((_, reject) => setTimeout(() => reject(new RangeError('late')), 70_000)));
    await insertJob(T0);
    const id = await lastId();
    const run = runDueJobs(env, () => Date.now());
    await settle(() => timers() === 1);
    await vi.advanceTimersByTimeAsync(70_000);
    await run;
    expect(await job(id)).toMatchObject({ status: 'queued', run_at: T0 + 70_000 + MIN, last_error: 'RangeError', locked_until: null });
  });

  it('each claim reads the clock: a later batch gets a cutoff and a lease from its own claim time', async () => {
    const leases: Record<number, number> = {};
    registerJob('email', async (_e, p) => {
      const n = (p as { n: number }).n;
      if (n < 20) return new Promise<void>((r) => setTimeout(r, 100_000)); // 100 s each, inside JOB_TIMEOUT_MS
      leases[n] = (await env.DB.prepare("select locked_until as l from jobs where payload->>'n' = ?").bind(String(n)).first<number>('l'))!;
    });
    // 20 jobs fill the first batch (claimed at T0); jobs 20 and 21 fall due at +90 s, after that claim.
    for (let n = 0; n < 20; n++) await insertJob(T0 - 1000 + n, { n });
    await insertJob(T0 + 90_000, { n: 20 });
    await insertJob(T0 + 90_000, { n: 21 });
    const run = runDueJobs(env, () => Date.now());
    await settle(() => timers() === 20);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(await run).toEqual({ done: 22, failed: 0 });
    // Claimed at T0 + 100 s: due by then (a stale T0 cutoff would have left them), leased until claim time + LEASE_MS.
    expect(leases).toEqual({ 20: T0 + 100_000 + LEASE_MS, 21: T0 + 100_000 + LEASE_MS });
  });

  it('a batch settles every job before a failed outcome update is passed on', async () => {
    let releaseB!: () => void;
    registerJob('email', async (_e, p) => {
      if ((p as { n: number }).n === 2) await new Promise<void>((r) => (releaseB = r));
    });
    await insertJob(T0 - 2, { n: 1 });
    await insertJob(T0 - 1, { n: 2 });
    let failOnce = true;
    const flaky: Db = new Proxy(env.DB, {
      get(t, k) {
        if (k === 'prepare') {
          return (sql: string) => {
            if (failOnce && sql.includes("status = 'done'")) {
              failOnce = false;
              throw new Error('db hiccup');
            }
            return t.prepare(sql);
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    let settled = false;
    const run = runDueJobs({ ...env, DB: flaky }, T0).finally(() => (settled = true));
    run.catch(() => undefined);
    await settle(() => releaseB !== undefined);
    await settle();
    expect(settled).toBe(false);
    releaseB();
    await expect(run).rejects.toThrow('db hiccup');
    expect((await jobs()).map((j) => [j.payload.n, j.status])).toEqual([[1, 'queued'], [2, 'done']]);
  });

  it('after a failed run and a failed 60 s retry, the runner arms the next due time it already knew, then nothing more', async () => {
    let down = false;
    const spy = spyDb(env.DB, { fakeListen: true });
    const flaky: Db = new Proxy(spy.db, {
      get(t, k) {
        if (k === 'tryLock') return (key: number, fn: () => Promise<unknown>) => (down ? (spy.locks++, Promise.reject(new Error('ECONNREFUSED'))) : t.tryLock(key, fn));
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const r = start({ ...env, DB: flaky });
      await settle(() => spy.locks === 1);
      await insertJob(T0 + 10 * MIN);
      r.wake();
      await settle(() => timers() === 1);
      await settle();
      down = true;
      r.wake();
      await settle(() => spy.locks === 3);
      await settle();
      expect(timers()).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await settle(() => spy.locks === 4);
      await settle();
      // The known due time (T0 + 10 min) is armed again, not forgotten and not a loop.
      expect(timers()).toBe(1);
      await vi.advanceTimersByTimeAsync(10 * MIN - 60_000 - 1);
      expect(spy.locks).toBe(4);
      down = false;
      await vi.advanceTimersByTimeAsync(1);
      await settle(() => calls.length === 1);
      expect(calls).toHaveLength(1);
      // A further failure with nothing known ahead arms nothing.
      down = true;
      r.wake();
      await settle(() => spy.locks === 6);
      await vi.advanceTimersByTimeAsync(60_000);
      await settle(() => spy.locks === 7);
      await settle();
      expect(timers()).toBe(0);
    } finally {
      err.mockRestore();
    }
  });

  it('a job that keeps failing the run while already due does not hide a later one: the next future due time is armed (QA14)', async () => {
    let down = false;
    let fake: { at: number; future: number } | null = null;
    const spy = spyDb(env.DB, { fakeListen: true });
    const flaky: Db = new Proxy(spy.db, {
      get(t, k) {
        if (k === 'tryLock') return (key: number, fn: () => Promise<unknown>) => (down ? (spy.locks++, Promise.reject(new Error('lock timeout'))) : t.tryLock(key, fn));
        if (k === 'prepare') {
          return (sql: string) => {
            // The re-arm after a run that saw a job fall due after its last claim: due now, and a later one at +10 min.
            if (fake && sql.includes('as future')) {
              const answer = fake;
              fake = null;
              return { bind: () => ({ first: async () => answer }) };
            }
            return t.prepare(sql);
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const r = start({ ...env, DB: flaky });
      await settle(() => spy.locks === 1);
      await settle();
      fake = { at: T0, future: T0 + 10 * MIN };
      r.wake();
      await settle(() => spy.locks === 2 && fake === null);
      down = true;
      // The due job is armed at once; that run fails, then the 60 s retry fails.
      await vi.advanceTimersByTimeAsync(0);
      await settle(() => spy.locks === 3);
      await vi.advanceTimersByTimeAsync(60_000);
      await settle(() => spy.locks === 4);
      await settle();
      expect(timers()).toBe(1);
      await vi.advanceTimersByTimeAsync(10 * MIN - 60_000 - 1);
      expect(spy.locks).toBe(4);
      await vi.advanceTimersByTimeAsync(1);
      await settle(() => spy.locks === 5);
      expect(spy.locks).toBe(5);
    } finally {
      err.mockRestore();
    }
  });

  it('a job with no registered handler fails like a throwing one (retried, error class only)', async () => {
    // A kind nobody registers (`refund` has its handler since Task 11).
    await env.DB.prepare("insert into jobs (kind, payload, run_at, created_at) values ('no-such-kind', '{}', ?, ?)").bind(T0, T0).run();
    expect(await runDueJobs(env, T0)).toEqual({ done: 0, failed: 0 });
    expect((await jobs())[0]).toMatchObject({ status: 'queued', attempts: 1, run_at: T0 + MIN, last_error: 'NoHandlerError' });
  });

  it('runDueJobs claims due jobs in run_at order, skips future and leased ones, and loops until none is due', async () => {
    const order: unknown[] = [];
    registerJob('email', async (_e, p) => void order.push((p as { n: number }).n));
    const ins = (n: number, runAt: number, lockedUntil: number | null = null) =>
      env.DB.prepare("insert into jobs (kind, payload, run_at, created_at, locked_until) values ('email', ?::jsonb, ?, ?, ?)").bind(JSON.stringify({ n }), runAt, T0, lockedUntil).run();
    for (let n = 0; n < 25; n++) await ins(n, T0 - 1000 + n);
    await ins(100, T0 + 1);
    await ins(101, T0 - 1, T0 + MIN);
    expect(await runDueJobs(env, T0)).toEqual({ done: 25, failed: 0 });
    expect(order.slice(0, 20).sort((a, b) => (a as number) - (b as number))).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(order).toHaveLength(25);
    expect((await jobs()).filter((j) => j.status === 'queued').map((j) => j.payload.n).sort()).toEqual([100, 101]);
  });

  it('cancelJobs cancels queued jobs whose dedupe key starts with the prefix, and only those', async () => {
    await enqueue(env.DB, 'order-timer', { a: 1 }, { dedupeKey: 'order:o1:reminder', runAt: T0 + MIN });
    await enqueue(env.DB, 'order-timer', { a: 2 }, { dedupeKey: 'order:o1:remove', runAt: T0 + MIN });
    await enqueue(env.DB, 'order-timer', { a: 3 }, { dedupeKey: 'order:o10:reminder', runAt: T0 + MIN });
    await enqueue(env.DB, 'order-timer', { a: 4 }, { dedupeKey: 'order_o1_x', runAt: T0 + MIN });
    expect(await cancelJobs(env.DB, 'order:o1:')).toBe(2);
    expect((await jobs()).map((j) => [j.payload.a, j.status])).toEqual([[1, 'cancelled'], [2, 'cancelled'], [3, 'queued'], [4, 'queued']]);
    // LIKE wildcards in the prefix are literal.
    expect(await cancelJobs(env.DB, 'order_')).toBe(1);
    expect(await cancelJobs(env.DB, '%')).toBe(0);
  });

  it('a job cancelled while its handler runs stays cancelled', async () => {
    let release!: () => void;
    registerJob('email', () => new Promise<void>((r) => (release = r)));
    await enqueue(env.DB, 'email', {}, { dedupeKey: 'k:1' });
    const run = runDueJobs(env, T0);
    await settle(() => release !== undefined);
    await cancelJobs(env.DB, 'k:');
    release();
    await run;
    expect((await jobs())[0]!.status).toBe('cancelled');
  });
});

describe('enqueue result', () => {
  it('enqueue returns the new job id, and null when the dedupe key is already queued', async () => {
    const a = await enqueue(env.DB, 'email', {}, { dedupeKey: 'k:r' });
    expect(a).toEqual({ id: await lastId() });
    expect(await enqueue(env.DB, 'email', {}, { dedupeKey: 'k:r' })).toBeNull();
    // A leased (running) job is still queued, so it still holds its key.
    await env.DB.prepare('update jobs set locked_until = ? where id = ?').bind(T0 + LEASE_MS, a!.id).run();
    expect(await enqueue(env.DB, 'email', {}, { dedupeKey: 'k:r' })).toBeNull();
  });
});

describe('dedupe (P1)', () => {
  it('a second enqueue with the same dedupe key is a no-op while the first is queued; after the first is done a new one runs', async () => {
    await enqueue(env.DB, 'n8n-sync', { u: 1 }, { dedupeKey: 'n8n-sync:u1' });
    await enqueue(env.DB, 'n8n-sync', { u: 2 }, { dedupeKey: 'n8n-sync:u1' });
    expect((await jobs()).map((j) => j.payload)).toEqual([{ u: 1 }]);
    registerJob('n8n-sync', async () => undefined);
    expect(await runDueJobs(env, T0)).toEqual({ done: 1, failed: 0 });
    await enqueue(env.DB, 'n8n-sync', { u: 3 }, { dedupeKey: 'n8n-sync:u1' });
    expect((await jobs()).map((j) => [j.payload.u, j.status])).toEqual([[1, 'done'], [3, 'queued']]);
    expect(await runDueJobs(env, T0)).toEqual({ done: 1, failed: 0 });
    // Jobs without a key never collide.
    await enqueue(env.DB, 'email', {});
    await enqueue(env.DB, 'email', {});
    expect((await jobs()).filter((j) => j.kind === 'email')).toHaveLength(2);
  });
});

describe('recordEvent inside a transaction (P5)', () => {
  it('recordEvent(env, e, tx) inside db.tx on PGlite commits with the transaction and does not hang', async () => {
    await env.DB.exec("delete from funnel_events; delete from users where id = 'rev-u'");
    await env.DB.prepare("insert into users (id, email, created_at) values ('rev-u', 'rev@acme.io', 1)").run();
    await env.DB.tx(async (t) => {
      await recordEvent(env, { kind: 'order_paid', userId: 'rev-u', props: { lines: 1 } }, t);
    });
    expect(await env.DB.prepare("select count(*) as n from funnel_events where user_id = 'rev-u'").first('n')).toBe(1);
    await expect(env.DB.tx(async (t) => {
      await recordEvent(env, { kind: 'order_paid', userId: 'rev-u' }, t);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await env.DB.prepare("select count(*) as n from funnel_events where user_id = 'rev-u'").first('n')).toBe(1);
  });

  it('a failed event insert inside a transaction does not abort it, and orderId is stored', async () => {
    await env.DB.exec("delete from funnel_events; delete from users where id = 'rev-u'");
    await env.DB.prepare("insert into users (id, email, created_at) values ('rev-u', 'rev@acme.io', 1)").run();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await env.DB.tx(async (t) => {
        await recordEvent(env, { kind: 'order_paid', userId: 'rev-u', orderId: 'no-such-order' }, t);
        await t.prepare("update users set name = 'still here' where id = 'rev-u'").run();
      });
    } finally {
      err.mockRestore();
    }
    expect(await env.DB.prepare("select name from users where id = 'rev-u'").first('name')).toBe('still here');
    expect(await env.DB.prepare("select count(*) as n from funnel_events where user_id = 'rev-u'").first('n')).toBe(0);
    await env.DB.prepare("insert into orders (id, user_id, status, currency, subtotal_minor, net_minor, tax_kind, tax_rate_pct, tax_minor, total_minor, billing_snapshot, created_at) values ('ord-rev', 'rev-u', 'pending_payment', 'USD', 1, 1, 'not-subject', 0, 0, 1, '{}', 1)").run();
    await recordEvent(env, { kind: 'order_paid', userId: 'rev-u', orderId: 'ord-rev' });
    expect(await env.DB.prepare("select order_id from funnel_events where user_id = 'rev-u'").first('order_id')).toBe('ord-rev');
  });

  it('an objected account gets no event, inside a transaction too', async () => {
    await env.DB.exec("delete from funnel_events; delete from users where id = 'rev-o'");
    await env.DB.prepare("insert into users (id, email, created_at, analytics_objected) values ('rev-o', 'o@acme.io', 1, true)").run();
    await env.DB.tx(async (t) => {
      await recordEvent(env, { kind: 'order_paid', userId: 'rev-o' }, t);
    });
    expect(await env.DB.prepare("select count(*) as n from funnel_events where user_id = 'rev-o'").first('n')).toBe(0);
  });
});
