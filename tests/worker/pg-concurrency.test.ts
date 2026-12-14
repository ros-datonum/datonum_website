// Real-Postgres tests (V4, V5): what PGlite cannot prove, because it runs one connection and serialises everything.
// Run with `npm run test:pg` and TEST_DATABASE_URL pointing at a server where the user may create databases; each run
// works in a database of its own and drops it at the end. Without TEST_DATABASE_URL the suite is skipped.
import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { hmacHex } from '../../worker/lib/codes';
import { testMailer } from '../../worker/lib/mailer';
import { MIGRATIONS_DIR, migrate } from '../../worker/platform/migrate';
import { copyFileSync } from 'node:fs';
import { JOBS_LOCK, openPg, type Db } from '../../worker/platform/pg';
import { enqueue, registerJob, startJobRunner } from '../../worker/lib/jobs';
import { recordEvent } from '../../worker/lib/facts';
import { runBackup } from '../../worker/platform/backup';
import { extractFeatures } from '../../src/lib/scanner/features';
import { sanitizeWorkflow } from '../../src/lib/scanner/parse';
import { PRICES_V } from '../../src/lib/scanner/prices';
import { SCANNER_V, scanWorkflow } from '../../src/lib/scanner/scan';
import { callWith, createEnv, NO_NETWORK, ORIGIN, tempDir } from './env';
import { markPaid, transition } from '../../worker/lib/orders';
import { runOrderTimer } from '../../worker/lib/orderTimers';
import { deleteAccount } from '../../worker/lib/accounts';
import { createStripeFake } from '../portal/stubs.mjs';
import { WITHDRAWAL_CONSENT } from '../../src/lib/orderView';
import { resetSettingsCache } from '../../worker/lib/settings';

const execFileP = promisify(execFile);

const BASE = process.env.TEST_DATABASE_URL;
if (!BASE) console.warn('pg-concurrency: TEST_DATABASE_URL is not set, so the real-Postgres tests are skipped (see npm run test:pg).');

const ROUNDS = 5;
/** pg_locks rows of the current database only (advisory keys are per database; the server may run other tests). */
const HERE = 'database = (select oid from pg_database where datname = current_database())';

describe.skipIf(!BASE)(BASE ? 'bursts on postgres' : 'bursts on postgres: SKIPPED, set TEST_DATABASE_URL to a Postgres server to run them', () => {
  const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const names = [`datonum_test_${suffix}`, `datonum_test_${suffix}_m`];
  const urlFor = (name: string) => { const u = new URL(BASE!); u.pathname = `/${name}`; return u.toString(); };
  let admin: postgres.Sql;
  const opened: Db[] = [];
  let target: Env;
  let call: ReturnType<typeof callWith>;
  const open = (name: string) => { const db = openPg(urlFor(name), { max: 20 }); opened.push(db); return db; };
  const count = async (sql: string, ...v: unknown[]) => (await target.DB.prepare(`select count(*) as n from ${sql}`).bind(...v).first<number>('n'))!;
  const post = (path: string, body: unknown, ip: string) =>
    call(path, { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify(body) });

  beforeAll(async () => {
    admin = postgres(BASE!, { max: 1, onnotice: () => {} });
    for (const n of names) await admin.unsafe(`create database ${n}`);
    target = await createEnv({ db: open(names[0]!) });
    call = callWith(target);
  });

  afterAll(async () => {
    for (const db of opened) await db.close();
    for (const n of names) await admin.unsafe(`drop database if exists ${n} with (force)`);
    await admin.end();
  });

  beforeEach(async () => {
    testMailer.reset();
    await target.DB.exec('delete from rate_events; delete from email_codes; delete from sessions; delete from users');
  });

  it('the schema applies once, even with two servers migrating at the same time', async () => {
    expect(await count('schema_migrations')).toBe(3);
    const [a, b] = [open(names[1]!), open(names[1]!)];
    const results = await Promise.all([migrate(a), migrate(b)]);
    expect(results.flat()).toEqual(['0001_init.sql', '0002_orders.sql', '0003_backoffice.sql']);
    expect(await a.prepare('select count(*) as n from schema_migrations').first('n')).toBe(3);
    expect(await migrate(a)).toEqual([]);
  });

  it('0002 and 0003 apply on top of a 0001 database with data in it (the previous image\'s schema)', async () => {
    const name = `${names[0]}_o`;
    await admin.unsafe(`create database ${name}`);
    names.push(name);
    const db = open(name);
    const only1 = tempDir();
    copyFileSync(join(MIGRATIONS_DIR, '0001_init.sql'), join(only1, '0001_init.sql'));
    expect(await migrate(db, only1)).toEqual(['0001_init.sql']);
    await db.exec("insert into users (id, email, created_at) values ('u', 'u@acme.io', 1); insert into funnel_events (at, user_id, kind) values (1, 'u', 'scan_done')");
    expect(await migrate(db)).toEqual(['0002_orders.sql', '0003_backoffice.sql']);
    expect(await migrate(db)).toEqual([]);
    // Money and order numbers as numbers; the outcome and funnel links set null with the order; one outcome per order.
    await db.exec(`insert into orders (id, user_id, status, currency, subtotal_minor, net_minor, tax_kind, tax_rate_pct, tax_minor, total_minor, billing_snapshot, created_at)
      values ('o', 'u', 'paid', 'USD', 429900000, 429900000, 'not-subject', 0, 0, 429900000, '{}', 1)`);
    expect(await db.prepare("select number, total_minor from orders where id = 'o'").first()).toEqual({ number: 1001, total_minor: 429_900_000 });
    // Plan 4: an order written as the previous image writes it gets the 90-day period and Terms version 0; no inputs range frozen.
    expect(await db.prepare("select guarantee_days, terms_version, inputs_min, inputs_max from orders where id = 'o'").first())
      .toEqual({ guarantee_days: 90, terms_version: 0, inputs_min: null, inputs_max: null });
    await db.exec("insert into order_outcomes (order_id, at) values ('o', 1); insert into funnel_events (at, order_id, kind) values (1, 'o', 'paid')");
    await expect(db.exec("insert into order_outcomes (order_id, at) values ('o', 2)")).rejects.toMatchObject({ code: '23505' });
    await db.exec("insert into jobs (kind, payload, dedupe_key, status, run_at, created_at) values ('k', '{}', 'd', 'done', 1, 1), ('k', '{}', 'd', 'queued', 1, 1)");
    await expect(db.exec("insert into jobs (kind, payload, dedupe_key, status, run_at, created_at) values ('k', '{}', 'd', 'queued', 1, 1)")).rejects.toMatchObject({ code: '23505' });
    await db.exec("delete from users where id = 'u'");
    expect(await db.prepare("select user_id from orders where id = 'o'").first('user_id')).toBeNull();
    await db.exec("delete from orders where id = 'o'");
    expect(await db.prepare('select count(*) as n from order_outcomes where order_id is null').first('n')).toBe(1);
    expect(await db.prepare("select count(*) as n from funnel_events where kind = 'paid' and order_id is null").first('n')).toBe(1);
  });

  it('tryLock: refused while another connection holds the key, runs once it is free, releases after fn throws', async () => {
    const holder = postgres(urlFor(names[0]!), { max: 1, onnotice: () => {} });
    try {
      await holder.unsafe('select pg_advisory_lock($1::bigint)', [JOBS_LOCK]);
      let called = false;
      expect(await target.DB.tryLock(JOBS_LOCK, async () => { called = true; return 1; })).toEqual({ ran: false });
      expect(called).toBe(false);
      await holder.unsafe('select pg_advisory_unlock($1::bigint)', [JOBS_LOCK]);

      // fn uses the normal pool while the lock is held on the reserved connection.
      const db2 = open(names[0]!);
      const r = await target.DB.tryLock(JOBS_LOCK, async () => {
        const inner = await db2.tryLock(JOBS_LOCK, async () => 'second');
        const held = await target.DB.prepare(`select count(*) as n from pg_locks where locktype = 'advisory' and granted and ${HERE}`).first<number>('n');
        return { inner, held };
      });
      expect(r).toEqual({ ran: true, value: { inner: { ran: false }, held: 1 } });

      await expect(target.DB.tryLock(JOBS_LOCK, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
      const [row] = await holder.unsafe('select pg_try_advisory_lock($1::bigint) as ok', [JOBS_LOCK]);
      expect(row!.ok).toBe(true);
      await holder.unsafe('select pg_advisory_unlock($1::bigint)', [JOBS_LOCK]);
      expect(await target.DB.prepare(`select count(*) as n from pg_locks where locktype = 'advisory' and ${HERE}`).first('n')).toBe(0);
    } finally {
      await holder.end();
    }
  });

  it('tryLock: the same key is refused to a second in-process caller on the same Db (one lock session per Db)', async () => {
    let release!: () => void;
    const first = target.DB.tryLock(JOBS_LOCK, () => new Promise<string>((r) => (release = () => r('first'))));
    await new Promise((r) => setTimeout(r, 50));
    expect(await target.DB.tryLock(JOBS_LOCK, async () => 'second')).toEqual({ ran: false });
    expect(await target.DB.tryLock(JOBS_LOCK + 1, async () => 'other key')).toEqual({ ran: true, value: 'other key' });
    release();
    expect(await first).toEqual({ ran: true, value: 'first' });
    expect(await target.DB.prepare(`select count(*) as n from pg_locks where locktype = 'advisory' and ${HERE}`).first('n')).toBe(0);
  });

  it('tryLock: the lock-holder backend dying during fn does not crash the process; the pool still answers and a later tryLock works', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUncaught);
    try {
      const settled = await target.DB.tryLock(JOBS_LOCK, async () => {
        const [holder] = await admin.unsafe(
          "select l.pid from pg_locks l join pg_database d on d.oid = l.database where l.locktype = 'advisory' and l.granted and d.datname = $1",
          [names[0]!],
        );
        expect(holder).toBeDefined();
        await admin.unsafe('select pg_terminate_backend($1)', [holder!.pid]);
        await new Promise((r) => setTimeout(r, 300));
        return target.DB.prepare('select 1 as one').first('one');
      }).then((v) => ({ ok: v }), (e: unknown) => ({ err: e }));
      expect(settled).toEqual({ ok: { ran: true, value: 1 } });
      await new Promise((r) => setTimeout(r, 300));
      expect(uncaught).toEqual([]);
      expect(await target.DB.prepare('select 2 as two').first('two')).toBe(2);
      const again = await target.DB.tryLock(JOBS_LOCK, () => target.DB.prepare(`select count(*) as n from pg_locks where locktype = 'advisory' and granted and ${HERE}`).first<number>('n'));
      expect(again).toEqual({ ran: true, value: 1 });
      expect(await target.DB.prepare(`select count(*) as n from pg_locks where locktype = 'advisory' and ${HERE}`).first('n')).toBe(0);
    } finally {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUncaught);
    }
  });

  it('listen: committed notify delivered once, rolled-back never; onListen runs again after the listen connection is terminated', async () => {
    const db = open(names[0]!);
    const got: string[] = [];
    let listens = 0;
    const waitFor = async (cond: () => boolean, what: string) => {
      for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 25));
      expect(cond(), what).toBe(true);
    };
    const sub = await db.listen('jobs', (p) => got.push(p), () => listens++);
    expect(listens).toBe(1);
    const notify = (t: Db, payload: string) => t.prepare('select pg_notify(?, ?)').bind('jobs', payload).run();
    await expect(target.DB.tx(async (t) => { await notify(t, 'rolled-back'); throw new Error('stop'); })).rejects.toThrow('stop');
    await target.DB.tx(async (t) => { await notify(t, 'committed'); });
    await notify(target.DB, 'after');
    await waitFor(() => got.length >= 2, 'two notifications');
    expect(got).toEqual(['committed', 'after']);

    const pids = await admin.unsafe(
      "select pid from pg_stat_activity where datname = $1 and query ilike 'listen %' and pid <> pg_backend_pid()",
      [names[0]!],
    );
    expect(pids.length).toBeGreaterThan(0);
    for (const { pid } of pids) await admin.unsafe('select pg_terminate_backend($1)', [pid]);
    await waitFor(() => listens === 2, 'onListen after the reconnect');
    await notify(target.DB, 'reconnected');
    await waitFor(() => got.length >= 3, 'a notification after the reconnect');
    expect(got).toEqual(['committed', 'after', 'reconnected']);

    await sub.unlisten();
    await notify(target.DB, 'unlistened');
    await new Promise((r) => setTimeout(r, 200));
    expect(got).toHaveLength(3);
  });

  it('10 parallel code requests for one address: exactly one 202', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      testMailer.reset();
      const email = `burst-${round}@acme.io`;
      const res = await Promise.all(Array.from({ length: 10 }, (_, i) => post('/api/auth/code', { email, purpose: 'sign-in' }, `203.0.113.${round * 10 + i + 1}`)));
      expect(res.filter((r) => r.status === 202), `round ${round}`).toHaveLength(1);
      expect(res.filter((r) => r.status === 429)).toHaveLength(9);
      expect(testMailer.sent).toHaveLength(1);
      expect(await count('rate_events where key = ?', await hmacHex('test-pepper', `email:${email}`))).toBe(1);
    }
  });

  it('30 parallel code requests from one network: exactly 20 get through', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      testMailer.reset();
      const ip = `198.51.100.${round + 1}`;
      const res = await Promise.all(Array.from({ length: 30 }, (_, i) => post('/api/auth/code', { email: `net-${round}-${i}@acme.io`, purpose: 'sign-in' }, ip)));
      expect(res.filter((r) => r.status === 202), `round ${round}`).toHaveLength(20);
      expect(res.filter((r) => r.status === 429)).toHaveLength(10);
      expect(testMailer.sent).toHaveLength(20);
      expect(await count('rate_events where key = ?', await hmacHex('test-pepper', ip))).toBe(20);
    }
  });

  it('V10: 45 parallel anonymous scan posts from one network: exactly 30 are stored', async () => {
    const wf = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/demo-1-before.json'), 'utf8'));
    const facts = extractFeatures(wf, scanWorkflow(sanitizeWorkflow(wf)), { pricesV: PRICES_V, scannerV: SCANNER_V, sitePrices: DEFAULT_SETTINGS.prices, currency: 'USD', page: 'home', source: 'anonymous' });
    for (let round = 0; round < ROUNDS; round++) {
      await target.DB.exec('delete from scan_facts');
      const ip = `198.51.100.${100 + round}`;
      const res = await Promise.all(Array.from({ length: 45 }, () => post('/api/scans/anonymous', { facts: [facts] }, ip)));
      expect(res.filter((r) => r.status === 204), `round ${round}`).toHaveLength(30);
      expect(res.filter((r) => r.status === 429)).toHaveLength(15);
      expect(await count('scan_facts')).toBe(30);
    }
  });

  it('a refused request never removes or uses up another request\'s event', async () => {
    const full = 'full@acme.io';
    const fullKey = await hmacHex('test-pepper', `email:${full}`);
    const ip = '192.0.2.10';
    const netKey = await hmacHex('test-pepper', ip);
    const now = Date.now();
    // The address is at its hourly limit (5 events, outside the 30 s resend wait).
    for (let i = 0; i < 5; i++) await target.DB.prepare('insert into rate_events (key, at) values (?, ?)').bind(fullKey, now - 60_000 - i).run();
    const res = await Promise.all([
      ...Array.from({ length: 6 }, () => post('/api/auth/code', { email: full, purpose: 'sign-in' }, ip)),
      ...Array.from({ length: 10 }, (_, i) => post('/api/auth/code', { email: `ok-${i}@acme.io`, purpose: 'sign-in' }, ip)),
    ]);
    expect(res.slice(0, 6).every((r) => r.status === 429)).toBe(true);
    expect(res.slice(6).every((r) => r.status === 202)).toBe(true);
    expect(await count('rate_events where key = ?', fullKey)).toBe(5);
    expect(await count('rate_events where key = ?', netKey)).toBe(10);
    expect(await count('rate_events')).toBe(25);
  });

  it('5 parallel verifies with the right code: one 200; 20 parallel wrong guesses: attempts stop at 5', async () => {
    const email = 'verify@acme.io';
    await post('/api/auth/code', { email, purpose: 'sign-in' }, '192.0.2.20');
    const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
    const code = m[1]! + m[2]!;
    const ok = await Promise.all(Array.from({ length: 5 }, () => post('/api/auth/verify', { email, code }, '192.0.2.21')));
    expect(ok.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await count('sessions')).toBe(1);

    const other = 'guess@acme.io';
    await post('/api/auth/code', { email: other, purpose: 'sign-in' }, '192.0.2.22');
    const right = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
    const wrong = right[1]! + right[2]! === '000000' ? '111111' : '000000';
    await Promise.all(Array.from({ length: 20 }, () => post('/api/auth/verify', { email: other, code: wrong }, '192.0.2.23')));
    expect(await target.DB.prepare('select attempts from email_codes where email = ?').bind(other).first('attempts')).toBe(5);
  });

  it('batch and tx are all or nothing', async () => {
    const db = target.DB;
    await expect(db.batch([
      db.prepare('insert into users (id, email, created_at) values (?, ?, ?)').bind('b1', 'same@acme.io', 1),
      db.prepare('insert into users (id, email, created_at) values (?, ?, ?)').bind('b2', 'same@acme.io', 1),
    ])).rejects.toMatchObject({ code: '23505' });
    expect(await count('users')).toBe(0);
    await expect(db.tx(async (t) => {
      await t.prepare('insert into users (id, email, created_at) values (?, ?, ?)').bind('t1', 't1@acme.io', 1).run();
      throw new Error('stop');
    })).rejects.toThrow('stop');
    expect(await count('users')).toBe(0);
    const res = await db.batch([
      db.prepare('insert into users (id, email, created_at) values (?, ?, ?)').bind('b3', 'b3@acme.io', 1),
      db.prepare('update users set name = ? where id = ?').bind('B', 'b3'),
    ]);
    expect(res.map((r) => r.meta.changes)).toEqual([1, 1]);
    expect(await db.prepare('select name, created_at as c from users').first()).toEqual({ name: 'B', c: 1 });
  });

  it('every pooled connection carries the lock, statement and idle-in-transaction timeouts (AE2)', async () => {
    const rows = await Promise.all(Array.from({ length: 5 }, () => target.DB.prepare(
      "select current_setting('lock_timeout') as l, current_setting('statement_timeout') as s, current_setting('idle_in_transaction_session_timeout') as i, pg_sleep(0.05)",
    ).first<{ l: string; s: string; i: string }>()));
    for (const r of rows) expect([r!.l, r!.s, r!.i]).toEqual(['5s', '15s', '30s']);
  });

  it('a request waiting on a held lock gives up after the lock timeout instead of queueing forever', async () => {
    const db = open(names[0]!);
    const short = openPg(urlFor(names[0]!), { max: 2, lockTimeoutMs: 300 });
    opened.push(short);
    let release!: () => void;
    const held = db.tx(async (t) => {
      await t.prepare("select pg_advisory_xact_lock(hashtext('ae2'))").run();
      await new Promise<void>((r) => (release = r));
    });
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    await expect(short.tx(async (t) => { await t.prepare("select pg_advisory_xact_lock(hashtext('ae2'))").run(); })).rejects.toMatchObject({ code: '55P03' });
    expect(Date.now() - started).toBeLessThan(3000);
    release();
    await held;
  });

  it('a real pg_dump backup is written, restorable and pruned to 7', async () => {
    const dir = tempDir();
    await target.DB.prepare('insert into users (id, email, created_at) values (?, ?, ?)').bind('bk1', 'backup@acme.io', 1).run();
    const url = urlFor(names[0]!);
    const withBin = { ...process.env, PATH: `/usr/lib/postgresql/16/bin:${process.env.PATH}` };
    const oldPath = process.env.PATH;
    process.env.PATH = withBin.PATH;
    try {
      let file = '';
      for (let i = 1; i <= 8; i++) file = await runBackup({ dataDir: dir, databaseUrl: url, now: new Date(Date.UTC(2026, 11, i, 3, 47)) });
      expect(readdirSync(join(dir, 'backups')).filter((n) => n.endsWith('.dump'))).toHaveLength(7);
      expect(statSync(file).size).toBeGreaterThan(1000);
      // Restore into the second database and read the row back.
      await admin.unsafe(`drop database if exists ${names[1]}_r with (force)`);
      await admin.unsafe(`create database ${names[1]}_r`);
      names.push(`${names[1]}_r`);
      await execFileP('pg_restore', ['--no-owner', '-d', urlFor(`${names[1]}_r`), file]);
      const restored = open(`${names[1]}_r`);
      expect(await restored.prepare("select email from users where id = 'bk1'").first('email')).toBe('backup@acme.io');
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it('jsonb values are stored as objects, not as JSON strings (job payloads, event props, scan facts)', async () => {
    await target.DB.exec('delete from jobs; delete from funnel_events');
    await enqueue(target.DB, 'email', { template: 'x', n: 1 }, { runAt: Date.now() + 3_600_000 });
    await target.DB.prepare("insert into funnel_events (at, kind, props) values (1, 'k', ?::jsonb)").bind(JSON.stringify({ a: 1 })).run();
    await target.DB.prepare("insert into funnel_events (at, kind, props) values (2, 'k', ?)").bind({ b: 2 }).run();
    expect(await target.DB.prepare('select jsonb_typeof(payload) as t, payload from jobs').first()).toEqual({ t: 'object', payload: { template: 'x', n: 1 } });
    expect((await target.DB.prepare('select jsonb_typeof(props) as t, props from funnel_events order by at').all()).results)
      .toEqual([{ t: 'object', props: { a: 1 } }, { t: 'object', props: { b: 2 } }]);
    // A JSON string value is still a string.
    expect(await target.DB.prepare("select ?::jsonb as v").bind(JSON.stringify('text')).first('v')).toBe('text');
    await target.DB.exec('delete from jobs; delete from funnel_events');
  });

  /** A Db that counts the notifications its listener gets and the outcome of every tryLock. */
  const watched = (db: Db) => {
    const w = { notes: 0, tries: 0, locks: [] as boolean[], db };
    w.db = new Proxy(db, {
      get(t, k) {
        if (k === 'listen') return (ch: string, n: (p: string) => void, l: () => void) => t.listen(ch, (p) => { w.notes++; n(p); }, l);
        if (k === 'tryLock') return async (key: number, fn: () => Promise<unknown>) => { w.tries++; const r = await t.tryLock(key, fn); w.locks.push(r.ran); return r; };
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    return w;
  };
  const until = async (cond: () => boolean | Promise<boolean>, what: string) => {
    for (let i = 0; i < 400 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 25));
    expect(await cond(), what).toBe(true);
  };

  it('one runner on postgres: two runners on two pools both get the notification, each job is handled once, one tryLock wins', async () => {
    await target.DB.exec('delete from jobs');
    const handled: number[] = [];
    registerJob('email', async (_e, p) => {
      handled.push((p as { n: number }).n);
      await new Promise((r) => setTimeout(r, 150));
    });
    const a = watched(open(names[0]!));
    const b = watched(open(names[0]!));
    const ra = startJobRunner({ ...target, DB: a.db });
    const rb = startJobRunner({ ...target, DB: b.db });
    try {
      await until(() => a.locks.length > 0 && b.locks.length > 0, 'startup runs');
      await target.DB.tx(async (t) => {
        for (let n = 1; n <= 6; n++) await enqueue(t, 'email', { n });
      });
      await until(async () => (await count("jobs where status = 'done'")) === 6, 'all six done');
      expect(handled.sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6]);
      await until(() => a.notes >= 1 && b.notes >= 1, 'both runners notified');
      expect([...a.locks, ...b.locks]).toContain(false);
      expect(await count('jobs where attempts <> 1')).toBe(0);
    } finally {
      await ra.stop();
      await rb.stop();
    }
  });

  it('a due job whose row another transaction holds: the claim waits (no repeated runs) and the job runs right after the holder commits (QA11)', async () => {
    await target.DB.exec('delete from jobs');
    const handled: unknown[] = [];
    registerJob('email', async (_e, p) => void handled.push(p));
    const w = watched(open(names[0]!));
    const r = startJobRunner({ ...target, DB: w.db });
    try {
      await until(() => w.locks.length === 1, 'startup run');
      const id = (await target.DB.prepare("insert into jobs (kind, payload, run_at, created_at) values ('email', '{\"held\":1}', ?, ?) returning id").bind(Date.now(), Date.now()).first<number>('id'))!;
      let release!: () => void;
      const holder = open(names[0]!).tx(async (t) => {
        await t.prepare('select id from jobs where id = ? for update').bind(id).run();
        await new Promise<void>((res) => (release = res));
      });
      await until(() => release !== undefined, 'row held');
      r.wake();
      // Conditions, not a fixed sleep (fix round 1): the woken run has started and its claim is waiting on the row lock.
      await until(() => w.tries === 2, 'the woken run started');
      await until(async () => (await count(`pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike 'update jobs set locked_until%'`)) === 1, 'the claim waits on the held row');
      // While it waits nothing is run and no further run is tried (a claim retry or polling would add tries).
      await new Promise((res) => setTimeout(res, 500));
      expect(handled).toEqual([]);
      expect(w.tries).toBe(2);
      const t0 = Date.now();
      release();
      await holder;
      await until(() => handled.length === 1, 'job run after the holder commits');
      // Right after the commit, from the waiting claim: well under the 60 s retry a failed claim would wait for.
      expect(Date.now() - t0).toBeLessThan(5000);
      await new Promise((res) => setTimeout(res, 300));
      expect(w.tries).toBe(2);
      expect(await target.DB.prepare('select status from jobs where id = ?').bind(id).first('status')).toBe('done');
    } finally {
      await r.stop();
    }
  });

  it('a holder that outlasts lock_timeout: exactly one failed run and one 60 s retry, no polling (QA11)', async () => {
    await target.DB.exec('delete from jobs');
    const handled: unknown[] = [];
    registerJob('email', async (_e, p) => void handled.push(p));
    const short = openPg(urlFor(names[0]!), { max: 5, lockTimeoutMs: 300 });
    opened.push(short);
    const w = watched(short);
    const retries: number[] = [];
    const st = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: unknown[]) => {
      if (new Error().stack?.includes('worker/lib/jobs.ts')) retries.push(ms ?? 0);
      return st(fn, ms, ...a);
    }) as typeof setTimeout;
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = startJobRunner({ ...target, DB: w.db });
    try {
      await until(() => w.locks.length === 1, 'startup run');
      const id = (await target.DB.prepare("insert into jobs (kind, payload, run_at, created_at) values ('email', '{}', ?, ?) returning id").bind(Date.now(), Date.now()).first<number>('id'))!;
      let release!: () => void;
      const holder = open(names[0]!).tx(async (t) => {
        await t.prepare('select id from jobs where id = ? for update').bind(id).run();
        await new Promise<void>((res) => (release = res));
      });
      await until(() => release !== undefined, 'row held');
      retries.length = 0;
      r.wake();
      // Wait for the woken run to fail on the lock timeout and arm its one retry (bounded by until()), not a fixed sleep.
      await until(() => retries.length >= 1 && err.mock.calls.flat().join(' ').includes('jobs run failed'), 'the failed run armed its retry');
      expect(w.tries).toBe(2);
      expect(handled).toEqual([]);
      expect(retries).toEqual([60_000]);
      release();
      await holder;
      await new Promise((res) => setTimeout(res, 500));
      // Nothing runs until the retry (or another wake): no polling while the job waited.
      expect(w.tries).toBe(2);
      expect(handled).toEqual([]);
    } finally {
      await r.stop();
      globalThis.setTimeout = st;
      err.mockRestore();
    }
  });

  it('dedupe on postgres (P1): parallel enqueues with one key leave one queued job; a new one is accepted once it is done', async () => {
    await target.DB.exec('delete from jobs');
    const dbs = [open(names[0]!), open(names[0]!)];
    await Promise.all(Array.from({ length: 10 }, (_, i) => dbs[i % 2]!.tx((t) => enqueue(t, 'n8n-sync', { i }, { dedupeKey: 'n8n-sync:u1', runAt: Date.now() + 3_600_000 }))));
    expect(await count("jobs where dedupe_key = 'n8n-sync:u1'")).toBe(1);
    await target.DB.exec("update jobs set status = 'done'");
    await enqueue(target.DB, 'n8n-sync', { again: true }, { dedupeKey: 'n8n-sync:u1', runAt: Date.now() + 3_600_000 });
    expect(await count("jobs where dedupe_key = 'n8n-sync:u1' and status = 'queued'")).toBe(1);
    expect(await count("jobs where dedupe_key = 'n8n-sync:u1'")).toBe(2);
  });

  it('a lost LISTEN connection: the driver re-listens, onListen runs a recovery scan that picks up a job nobody announced (QA2)', async () => {
    await target.DB.exec('delete from jobs');
    const handled: unknown[] = [];
    registerJob('email', async (_e, p) => void handled.push(p));
    const name = `${names[0]}_l`;
    await admin.unsafe(`create database ${name}`);
    names.push(name);
    const own = open(name);
    await migrate(own);
    const w = watched(own);
    const r = startJobRunner({ ...target, DB: w.db });
    try {
      await until(() => w.locks.length === 1, 'startup run');
      // Written without enqueue: no notification, no in-process kick.
      await own.prepare("insert into jobs (kind, payload, run_at, created_at) values ('email', '{\"quiet\":1}', ?, ?)").bind(Date.now(), Date.now()).run();
      await new Promise((res) => setTimeout(res, 200));
      expect(handled).toEqual([]);
      const pids = await admin.unsafe("select pid from pg_stat_activity where datname = $1 and query ilike 'listen %'", [name]);
      expect(pids.length).toBeGreaterThan(0);
      for (const { pid } of pids) await admin.unsafe('select pg_terminate_backend($1)', [pid]);
      await until(() => handled.length === 1, 'job run after the re-listen');
      expect(handled).toEqual([{ quiet: 1 }]);
      expect(w.locks.length).toBeGreaterThanOrEqual(2);
    } finally {
      await r.stop();
    }
  });

  // postgres 3.4.11 bug, patched (patches/postgres+3.4.11.patch, Ruling QA9): a statement sent inside `sql.begin` after its
  // backend died scheduled a write on a connection whose socket was gone; setImmediate(nextWrite) then threw "Cannot read
  // properties of null (reading 'write')" outside any promise (an uncaughtException). Unpatched it showed in most full runs.
  it('a transaction whose backend dies rejects without crashing the process, and the pool answers afterwards', async () => {
    const db = open(names[0]!);
    const caught: unknown[] = [];
    const onUncaught = (e: unknown) => caught.push(e);
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUncaught);
    try {
      await expect(db.tx(async (t) => {
        const pid = await t.prepare('select pg_backend_pid() as p').first<number>('p');
        await admin.unsafe('select pg_terminate_backend($1)', [pid]);
        await t.prepare('select 1').run();
      })).rejects.toBeDefined();
      await new Promise((r) => setTimeout(r, 100));
      expect(await db.prepare('select 1 as ok').first('ok')).toBe(1);
      expect(caught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUncaught);
    }
  });

  // The dead-transaction scope (Ruling QA13, patches/postgres+3.4.11.patch): once a transaction's connection closes, its
  // scope rejects every later statement and its own commit/rollback, never touches that Connection again, and the pool
  // gets the connection back.
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const backendOf = (t: Db) => t.prepare('select pg_backend_pid() as p').first<number>('p');
  const kill = (pid: number | null) => admin.unsafe('select pg_terminate_backend($1)', [pid]);
  const noCrash = async (run: () => Promise<void>) => {
    const caught: unknown[] = [];
    const onUncaught = (e: unknown) => caught.push(e);
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUncaught);
    try {
      await run();
      await sleep(50);
      expect(caught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUncaught);
    }
  };
  /** A transaction whose backend is killed; 300 ms later its code runs a statement and swallows the error (recordEvent's pattern). */
  const incident = (db: Db) => {
    let fnDone!: () => void;
    const done = new Promise<void>((r) => (fnDone = r));
    const tx = db.tx(async (t) => {
      await kill(await backendOf(t));
      await sleep(300);
      // A statement with parameters, as recordEvent sends: the driver's execute() then returns false.
      await t.prepare('select ?::int as n').bind(1).run().catch(() => undefined);
      fnDone();
    }).then(() => 'committed', (e: { code?: string }) => e.code ?? 'error');
    return { tx, done };
  };

  it('pool capacity stays whole after dead transactions: max 2, three incidents, then 2 concurrent 0.3 s queries take ~0.3 s', async () => {
    await noCrash(async () => {
      const db = openPg(urlFor(names[0]!), { max: 2 });
      opened.push(db);
      for (let i = 0; i < 3; i++) {
        const { tx, done } = incident(db);
        expect(await tx).toBe('CONNECTION_CLOSED');
        await done;
        await sleep(50);
      }
      // Warm both connections first (fix round 1): a first request on a reconnected connection may still meet the
      // killed backend's stale error (the deferred 57P01 note in progress.md), and connection setup is not what is timed.
      // A lost connection still shows below: two 0.3 s queries on one connection take 0.6 s.
      for (let i = 0; i < 5; i++) {
        const warm = await Promise.allSettled([0, 1].map(() => db.prepare('select pg_sleep(0.05)').run()));
        if (warm.every((w) => w.status === 'fulfilled')) break;
      }
      const started = Date.now();
      const both = Promise.all([0, 1].map(() => db.prepare('select pg_sleep(0.3)').run()));
      const r = await Promise.race([both.then(() => 'ok'), sleep(3000).then(() => 'hung')]);
      expect(r).toBe('ok');
      expect(Date.now() - started).toBeLessThan(550);
    });
  });

  it("a dead transaction's late statement and its commit never reach another request's transaction on the reconnected connection", async () => {
    await noCrash(async () => {
      await target.DB.exec('drop table if exists xt; create table xt (v text)');
      const db = openPg(urlFor(names[0]!), { max: 1 });
      opened.push(db);
      let bStarted = false;
      let aDone = false;
      let aLate: unknown = 'not run';
      const a = db.tx(async (t) => {
        await kill(await backendOf(t));
        for (let i = 0; i < 200 && !bStarted; i++) await sleep(10);
        aLate = await t.prepare("insert into xt values ('a')").run().then(() => 'inserted', (e: { code?: string }) => e.code ?? 'error');
        aDone = true;
      }).then(() => 'committed', (e: { code?: string }) => e.code ?? 'error');
      expect(await a).toBe('CONNECTION_CLOSED');
      const b = db.tx(async (t) => {
        await t.prepare("insert into xt values ('b')").run();
        bStarted = true;
        for (let i = 0; i < 200 && !aDone; i++) await sleep(10);
        await sleep(100);
        throw new Error('roll back b');
      }).then(() => 'committed', (e: Error) => e.message);
      expect(await b).toBe('roll back b');
      expect(aLate).toBe('CONNECTION_CLOSED');
      expect(await target.DB.prepare('select count(*) as n from xt').first('n')).toBe(0);
      await target.DB.exec('drop table xt');
    });
  });

  it("an unrelated pool query issued in the same tick as a dead transaction's next statement and commit succeeds", async () => {
    await noCrash(async () => {
      const db = openPg(urlFor(names[0]!), { max: 1 });
      opened.push(db);
      for (let round = 0; round < 3; round++) {
        let unrelated!: Promise<unknown>;
        const tx = db.tx(async (t) => {
          await kill(await backendOf(t));
          await sleep(300);
          unrelated = db.prepare('select 1 as ok').first('ok');
          void t.prepare('select ?::int as n').bind(2).run().catch(() => undefined);
          // Returning now schedules the scope's commit in this same tick.
        }).then(() => 'committed', (e: { code?: string }) => e.code ?? 'error');
        expect(await tx).toBe('CONNECTION_CLOSED');
        for (let i = 0; i < 100 && !unrelated; i++) await sleep(10);
        expect(await unrelated).toBe(1);
      }
    });
  });

  it('a swallowed error (recordEvent in the transaction) after the backend died, then another statement: rejects, no crash, no hang', async () => {
    const db = open(names[0]!);
    const caught: unknown[] = [];
    const onUncaught = (e: unknown) => caught.push(e);
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUncaught);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (let round = 0; round < 3; round++) {
        let after = false;
        await expect(db.tx(async (t) => {
          const pid = await t.prepare('select pg_backend_pid() as p').first<number>('p');
          await admin.unsafe('select pg_terminate_backend($1)', [pid]);
          // recordEvent never throws: its statements fail on the dead connection and are swallowed.
          await recordEvent({ ...target, DB: db }, { kind: 'order_paid', userId: null }, t);
          after = true;
          await t.prepare('select 1').run();
        })).rejects.toBeDefined();
        expect(after).toBe(true);
      }
      await new Promise((r) => setTimeout(r, 100));
      expect(await db.prepare('select 1 as ok').first('ok')).toBe(1);
      expect(caught).toEqual([]);
    } finally {
      err.mockRestore();
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUncaught);
    }
  });

  // P21: the return page's confirm and the Stripe webhook can arrive together; one of them marks the order paid.
  it('confirm and webhook race: confirm then webhook, webhook then confirm, both in parallel -> one paid transition, one holded-invoice job, one paid event', async () => {
    const fake = createStripeFake();
    Object.assign(target, {
      STRIPE_SECRET_KEY: 'sk_test_race', STRIPE_TAX_RATE_ES: 'txr_test_es', FEATURES: { orders: true, billing: true, n8n: true },
      OUTBOUND: { ...NO_NETWORK, fetch: (input: RequestInfo | URL, init?: RequestInit) => fake.fetch(input, init) },
    });
    const wf = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/demo-1-before.json'), 'utf8'));
    let n = 0;
    const authed = (cookie: string) => (path: string, body: unknown) =>
      call(path, { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': '192.0.2.90', cookie }, body: JSON.stringify(body) });

    /** A signed-in account with a pending_payment order whose current Checkout Session is paid. */
    async function paidCheckout() {
      // Fixed for this order when it is made: the confirm and webhook closures below never read the shared counter later.
      const k = ++n;
      const eventId = `evt_race_${k}`;
      const paymentIntent = `pi_race_${k}`;
      const email = `race-${k}-${Date.now()}@acme.io`;
      const ip = `192.0.2.${100 + k}`;
      await post('/api/auth/code', { email, purpose: 'sign-in' }, ip);
      const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
      const v = await post('/api/auth/verify', { email, code: m[1]! + m[2]! }, ip);
      const cookie = v.headers.get('set-cookie')!.split(';')[0]!;
      const userId = (await target.DB.prepare('select id from users where email = ?').bind(email).first<string>('id'))!;
      await target.DB.prepare(`insert into billing (user_id, company_name, billing_email, country, address_line1, city, postcode, currency, updated_at)
        values (?, 'Acme Ltd', 'ap@acme.example', 'US', '1 Street', 'Town', '1000', 'USD', 1)`).bind(userId).run();
      const as = authed(cookie);
      const saved = await as('/api/workflows', { items: [{ fileName: 'a.json', workflow: { ...wf, id: `race-${k}` } }], source: 'upload' });
      const wfId = ((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id;
      const made = await as('/api/orders', { workflowIds: [wfId], currency: 'USD', acceptTerms: true });
      const { orderId } = (await made.json()) as { orderId: string };
      const { url } = (await (await as(`/api/orders/${orderId}/checkout`, {})).json()) as { url: string };
      const sessionId = url.split('/').at(-1)!;
      fake.pay(sessionId);
      const confirm = async () => {
        const res = await as(`/api/orders/${orderId}/confirm-payment`, { sessionId });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ status: 'paid' });
      };
      const webhook = async () => {
        const r = await markPaid(target, { orderId, sessionId, paymentIntent, via: 'webhook', stripeEvent: { id: eventId, type: 'checkout.session.completed' } });
        expect(['paid', 'already', 'duplicate_event']).toContain(r);
      };
      return { orderId, eventId, confirm, webhook };
    }

    async function expectOnce(orderId: string, label: string) {
      expect(await count("order_events where order_id = ? and to_status = 'paid'", orderId), label).toBe(1);
      expect(await count("order_events where order_id = ? and to_status = 'data_requested'", orderId), label).toBe(1);
      expect(await count("jobs where kind = 'holded-invoice' and payload->>'orderId' = ?", orderId), label).toBe(1);
      expect(await count("funnel_events where kind = 'paid' and order_id = ?", orderId), label).toBe(1);
      expect(await count("jobs where kind = 'order-timer' and dedupe_key like ?", `inputs:${orderId}:%`), label).toBe(2);
      expect(await count('paid_sessions where order_id = ?', orderId), label).toBe(1);
      expect(await target.DB.prepare('select status from orders where id = ?').bind(orderId).first<string>('status'), label).toBe('data_requested');
    }

    for (let round = 0; round < ROUNDS; round++) {
      const a = await paidCheckout();
      await a.confirm();
      await a.webhook();
      await expectOnce(a.orderId, `confirm then webhook, round ${round}`);
      expect(await count('stripe_events where id = ?', a.eventId)).toBe(1);

      const b = await paidCheckout();
      await b.webhook();
      await b.confirm();
      await expectOnce(b.orderId, `webhook then confirm, round ${round}`);
      expect(await count('stripe_events where id = ?', b.eventId)).toBe(1);

      const c = await paidCheckout();
      await Promise.all([c.confirm(), c.webhook(), c.confirm(), c.webhook()]);
      await expectOnce(c.orderId, `parallel, round ${round}`);
      expect(await count('stripe_events where id = ?', c.eventId)).toBe(1);
    }
  });
  it('QA37: account deletion racing a payment, under the order lock: either the deletion is refused (active_order) or the order is paid without a user and the admin is told to refund it', async () => {
    const fake = createStripeFake();
    Object.assign(target, {
      STRIPE_SECRET_KEY: 'sk_test_del', STRIPE_TAX_RATE_ES: 'txr_test_es', FEATURES: { orders: true, billing: true, n8n: true },
      OUTBOUND: { ...NO_NETWORK, fetch: (input: RequestInfo | URL, init?: RequestInit) => fake.fetch(input, init) },
    });
    const wf = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/demo-1-before.json'), 'utf8'));
    let k = 0;
    async function pendingPaid() {
      const i = ++k;
      const email = `delrace-${i}-${Date.now()}@acme.io`;
      const ip = `192.0.2.${200 + (i % 50)}`;
      await post('/api/auth/code', { email, purpose: 'sign-in' }, ip);
      const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
      const v = await post('/api/auth/verify', { email, code: m[1]! + m[2]! }, ip);
      const cookie = v.headers.get('set-cookie')!.split(';')[0]!;
      const userId = (await target.DB.prepare('select id from users where email = ?').bind(email).first<string>('id'))!;
      await target.DB.prepare(`insert into billing (user_id, company_name, billing_email, country, address_line1, city, postcode, currency, updated_at)
        values (?, 'Acme Ltd', 'ap@acme.example', 'US', '1 Street', 'Town', '1000', 'USD', 1)`).bind(userId).run();
      const as = (path: string, body: unknown) => call(path, { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip, cookie }, body: JSON.stringify(body) });
      const saved = await as('/api/workflows', { items: [{ fileName: 'a.json', workflow: { ...wf, id: `delrace-${i}` } }], source: 'upload' });
      const wfId = ((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id;
      const { orderId } = (await (await as('/api/orders', { workflowIds: [wfId], currency: 'USD', acceptTerms: true })).json()) as { orderId: string };
      const sessionId = ((await (await as(`/api/orders/${orderId}/checkout`, {})).json()) as { url: string }).url.split('/').at(-1)!;
      fake.pay(sessionId);
      const pay = () => markPaid(target, { orderId, sessionId, paymentIntent: `pi_del_${i}`, via: 'webhook' });
      const del = () => deleteAccount(target, userId).then(() => 'deleted' as const, (e: { code?: string }) => e.code ?? 'error');
      return { userId, orderId, pay, del };
    }
    const outcome = async (x: { userId: string; orderId: string }) => {
      const order = (await target.DB.prepare('select user_id as "userId", status from orders where id = ?').bind(x.orderId).first<{ userId: string | null; status: string }>())!;
      const user = await count('users where id = ?', x.userId);
      const alert = await count("jobs where kind = 'email' and dedupe_key = ?", `email:paid-after-deletion:${x.orderId}`);
      expect(order.status).toBe('data_requested');
      // Never a paid order left without a user and without the alert; never an account deleted under a kept user link.
      if (user === 1) {
        expect(order.userId).toBe(x.userId);
        expect(alert).toBe(0);
        return 'refused';
      }
      expect(order.userId).toBeNull();
      expect(alert).toBe(1);
      return 'deleted-then-paid';
    };

    // Payment first: the deletion sees the active order and is refused.
    const a = await pendingPaid();
    expect(await a.pay()).toBe('paid');
    expect(await a.del()).toBe('active_order');
    expect(await outcome(a)).toBe('refused');
    // Deletion first (allowed: the order is still unpaid): the payment lands on an order without a user and alerts.
    const b = await pendingPaid();
    expect(await b.del()).toBe('deleted');
    expect(await b.pay()).toBe('paid');
    expect(await outcome(b)).toBe('deleted-then-paid');
    // Both at once: one of the two above, every round.
    for (let round = 0; round < ROUNDS; round++) {
      const c = await pendingPaid();
      const [paid, deleted] = await Promise.all([c.pay(), c.del()]);
      expect(paid).toBe('paid');
      const r = await outcome(c);
      expect(deleted).toBe(r === 'refused' ? 'active_order' : 'deleted');
    }
  });

  it('refunds never pass the total (Task 11): parallel admin refunds and a cancel race under the order lock', async () => {
    const fake = createStripeFake();
    Object.assign(target, {
      STRIPE_SECRET_KEY: 'sk_test_refund', STRIPE_TAX_RATE_ES: 'txr_test_es', FEATURES: { orders: true, billing: true, n8n: true },
      OUTBOUND: { ...NO_NETWORK, fetch: (input: RequestInfo | URL, init?: RequestInit) => fake.fetch(input, init) },
    });
    const wf = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/demo-1-before.json'), 'utf8'));
    let k = 0;
    const session = async (email: string, ip: string) => {
      await post('/api/auth/code', { email, purpose: 'sign-in' }, ip);
      const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
      const v = await post('/api/auth/verify', { email, code: m[1]! + m[2]! }, ip);
      const cookie = v.headers.get('set-cookie')!.split(';')[0]!;
      return (path: string, body: unknown) =>
        call(path, { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip, cookie }, body: JSON.stringify(body) });
    };
    const admin = await session('hello@datonum.com', '192.0.2.200');
    const sum = async (orderId: string) => Number((await target.DB.prepare("select coalesce(sum(amount_minor), 0) as n from refunds where order_id = ? and steps->'failed' is null").bind(orderId).first<number>('n')) ?? 0);

    /** A paid order (data_requested) of its own account; returns the client's request function. */
    async function paid() {
      const n = ++k;
      const email = `refund-race-${n}-${Date.now()}@acme.io`;
      const as = await session(email, `192.0.2.${210 + n}`);
      const userId = (await target.DB.prepare('select id from users where email = ?').bind(email).first<string>('id'))!;
      await target.DB.prepare(`insert into billing (user_id, company_name, billing_email, country, address_line1, city, postcode, currency, updated_at)
        values (?, 'Acme Ltd', 'ap@acme.example', 'US', '1 Street', 'Town', '1000', 'USD', 1)`).bind(userId).run();
      const saved = await as('/api/workflows', { items: [{ fileName: 'a.json', workflow: { ...wf, id: `refund-race-${n}` } }], source: 'upload' });
      const wfId = ((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id;
      const { orderId } = (await (await as('/api/orders', { workflowIds: [wfId], currency: 'USD', acceptTerms: true })).json()) as { orderId: string };
      const { url } = (await (await as(`/api/orders/${orderId}/checkout`, {})).json()) as { url: string };
      const sessionId = url.split('/').at(-1)!;
      fake.pay(sessionId);
      expect(await markPaid(target, { orderId, sessionId, paymentIntent: `pi_${sessionId.slice(3)}`, via: 'webhook' })).toBe('paid');
      const total = Number((await target.DB.prepare('select total_minor as n from orders where id = ?').bind(orderId).first<number>('n'))!);
      return { orderId, total, as };
    }

    for (let round = 0; round < ROUNDS; round++) {
      // Four admins refunding the whole rest at once: one is accepted.
      const a = await paid();
      const answers = await Promise.all(Array.from({ length: 4 }, () => admin(`/api/admin/orders/${a.orderId}/refund`, { reason: 'other' })));
      expect(answers.map((r) => r.status).sort(), `round ${round}`).toEqual([200, 409, 409, 409]);
      expect(await sum(a.orderId)).toBe(a.total);

      // Two partial refunds of 60% each at once: one is accepted, the other would pass the total.
      const b = await paid();
      const part = Math.ceil(b.total * 0.6);
      const halves = await Promise.all([1, 2].map(() => admin(`/api/admin/orders/${b.orderId}/refund`, { reason: 'partial', amountMinor: part })));
      expect(halves.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await sum(b.orderId)).toBe(part);

      // The client's cancel and an admin refund of the rest at once: the total is never passed.
      const c = await paid();
      const [cancel, refund] = await Promise.all([c.as(`/api/orders/${c.orderId}/cancel`, {}), admin(`/api/admin/orders/${c.orderId}/refund`, { reason: 'other' })]);
      expect([cancel.status, refund.status]).toContain(200);
      expect(await sum(c.orderId)).toBeLessThanOrEqual(c.total);
      expect(await target.DB.prepare('select count(*) as n from refunds where order_id = ?').bind(c.orderId).first<number>('n')).toBe(1);

      // Plan 3b, Task 9 (C1): a failed refund that holds a credit note. Four retries at once: one new row.
      const failedRefund = async (orderId: string, amountMinor: number) => {
        const id = `failed-${orderId}`;
        await target.DB.prepare("insert into refunds (id, order_id, amount_minor, reason, note, steps, holded_credit_note_id, created_at) values (?, ?, ?, 'other', null, ?::jsonb, 'cn_race', ?)")
          .bind(id, orderId, amountMinor, JSON.stringify({ failed: { at: 1, why: 'stripe-failed' }, creditNote: { id: 'cn_race', number: 'R1', at: 1 } }), Date.now()).run();
        return id;
      };
      const d = await paid();
      const dFailed = await failedRefund(d.orderId, d.total);
      const retries = await Promise.all(Array.from({ length: 4 }, () => admin(`/api/admin/refunds/${dFailed}/retry`, {})));
      expect(retries.map((r) => r.status).sort(), `round ${round}`).toEqual([200, 409, 409, 409]);
      expect(await sum(d.orderId)).toBe(d.total);
      expect(await target.DB.prepare('select count(*) as n from refunds where order_id = ?').bind(d.orderId).first<number>('n')).toBe(2);

      // A retry and a new refund of the whole total (newCreditNote) at once: one is accepted, the total is never passed.
      const e = await paid();
      const eFailed = await failedRefund(e.orderId, e.total);
      const both = await Promise.all([
        admin(`/api/admin/refunds/${eFailed}/retry`, {}), admin(`/api/admin/orders/${e.orderId}/refund`, { reason: 'other', newCreditNote: true }),
      ]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await sum(e.orderId)).toBe(e.total);
    }
  });

  it('withdrawals (plan 3b, Task 6): two at once, and a withdrawal racing a cancel, leave one cancel, one refund row and one acknowledgement', async () => {
    const fake = createStripeFake();
    Object.assign(target, {
      STRIPE_SECRET_KEY: 'sk_test_withdraw', STRIPE_TAX_RATE_ES: 'txr_test_es', FEATURES: { orders: true, billing: true, n8n: true },
      OUTBOUND: { ...NO_NETWORK, fetch: (input: RequestInfo | URL, init?: RequestInit) => fake.fetch(input, init) },
    });
    const wf = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/demo-1-before.json'), 'utf8'));
    let k = 0;
    const one = (q: string, ...v: unknown[]) => target.DB.prepare(q).bind(...v).first<number>('n').then(Number);

    /** A private person's paid order (data_requested) on its own account; returns the client's request function. */
    async function paid() {
      const n = ++k;
      const email = `withdraw-race-${n}-${Date.now()}@acme.io`;
      const ip = `192.0.2.${100 + n}`;
      await post('/api/auth/code', { email, purpose: 'sign-in' }, ip);
      const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
      const cookie = (await post('/api/auth/verify', { email, code: m[1]! + m[2]! }, ip)).headers.get('set-cookie')!.split(';')[0]!;
      const as = (path: string, body: unknown) =>
        call(path, { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip, cookie }, body: JSON.stringify(body) });
      const userId = (await target.DB.prepare('select id from users where email = ?').bind(email).first<string>('id'))!;
      await target.DB.prepare(`insert into billing (user_id, kind, full_name, billing_email, country, address_line1, city, postcode, currency, updated_at)
        values (?, 'private', 'Ana López', 'ana@example.com', 'ES', '1 Calle', 'Alicante', '03001', 'EUR', 1)`).bind(userId).run();
      const saved = await as('/api/workflows', { items: [{ fileName: 'a.json', workflow: { ...wf, id: `withdraw-race-${n}` } }], source: 'upload' });
      const wfId = ((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id;
      const made = await as('/api/orders', { workflowIds: [wfId], currency: 'EUR', acceptTerms: true, withdrawalConsent: WITHDRAWAL_CONSENT.version });
      expect(made.status).toBe(201);
      const { orderId } = (await made.json()) as { orderId: string };
      const { url } = (await (await as(`/api/orders/${orderId}/checkout`, {})).json()) as { url: string };
      const sessionId = url.split('/').at(-1)!;
      fake.pay(sessionId);
      expect(await markPaid(target, { orderId, sessionId, paymentIntent: `pi_${sessionId.slice(3)}`, via: 'webhook' })).toBe('paid');
      return { orderId, as };
    }
    const acks = (orderId: string) => one('select count(*) as n from jobs where dedupe_key = ?', `email:withdrawal-ack:${orderId}`);
    const refunds = (orderId: string) => one('select count(*) as n from refunds where order_id = ?', orderId);

    for (let round = 0; round < ROUNDS; round++) {
      const a = await paid();
      const both = await Promise.all([1, 2].map(() => a.as(`/api/orders/${a.orderId}/withdraw`, {})));
      expect(both.map((r) => r.status).sort(), `round ${round}`).toEqual([200, 409]);
      expect(await refunds(a.orderId)).toBe(1);
      expect(await acks(a.orderId)).toBe(1);
      expect(await one("select count(*) as n from order_events where order_id = ? and to_status = 'cancelled'", a.orderId)).toBe(1);

      // A withdrawal and a cancel at once: one wins, one refund; the ack only if the withdrawal won.
      const b = await paid();
      const [w, c] = await Promise.all([b.as(`/api/orders/${b.orderId}/withdraw`, {}), b.as(`/api/orders/${b.orderId}/cancel`, {})]);
      expect([w.status, c.status].sort()).toEqual([200, 409]);
      expect(await refunds(b.orderId)).toBe(1);
      expect(await acks(b.orderId)).toBe(w.status === 200 ? 1 : 0);
      const withdrawn = await target.DB.prepare('select withdrawn_at as w from orders where id = ?').bind(b.orderId).first<{ w: number | null }>();
      expect(withdrawn!.w !== null).toBe(w.status === 200);
    }
  });

  it('the never-live close handler (plan 3b, Task 8) racing "It’s live" after the last day: one outcome per order, never both emails, 20 rounds', async () => {
    const fake = createStripeFake();
    Object.assign(target, {
      STRIPE_SECRET_KEY: 'sk_test_golive', STRIPE_TAX_RATE_ES: 'txr_test_es', FEATURES: { orders: true, billing: true, n8n: true },
      OUTBOUND: { ...NO_NETWORK, fetch: (input: RequestInfo | URL, init?: RequestInit) => fake.fetch(input, init) },
    });
    const wf = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/demo-1-before.json'), 'utf8'));
    const email = `golive-race-${Date.now()}@acme.io`;
    const ip = '192.0.2.240';
    await post('/api/auth/code', { email, purpose: 'sign-in' }, ip);
    const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
    const cookie = (await post('/api/auth/verify', { email, code: m[1]! + m[2]! }, ip)).headers.get('set-cookie')!.split(';')[0]!;
    const as = (path: string, body: unknown) =>
      call(path, { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip, cookie }, body: JSON.stringify(body) });
    const userId = (await target.DB.prepare('select id from users where email = ?').bind(email).first<string>('id'))!;
    await target.DB.prepare(`insert into billing (user_id, company_name, billing_email, country, address_line1, city, postcode, currency, updated_at)
      values (?, 'Acme Ltd', 'ap@acme.example', 'US', '1 Street', 'Town', '1000', 'USD', 1)`).bind(userId).run();
    const jobs = (key: string) => count('jobs where dedupe_key = ?', key).then(Number);

    let live = 0;
    let closed = 0;
    for (let round = 0; round < 20; round++) {
      // A paid order delivered 15 days ago, so its last day (QB8: the Madrid day 14 days after delivery) has ended and the
      // close is due, as onTransition leaves it.
      const saved = await as('/api/workflows', { items: [{ fileName: 'a.json', workflow: { ...wf, id: `golive-race-${round}-${Date.now()}` } }], source: 'upload' });
      const wfId = ((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id;
      const { orderId } = (await (await as('/api/orders', { workflowIds: [wfId], currency: 'USD', acceptTerms: true })).json()) as { orderId: string };
      const { url } = (await (await as(`/api/orders/${orderId}/checkout`, {})).json()) as { url: string };
      const sessionId = url.split('/').at(-1)!;
      fake.pay(sessionId);
      expect(await markPaid(target, { orderId, sessionId, paymentIntent: `pi_${sessionId.slice(3)}`, via: 'webhook' })).toBe('paid');
      await target.DB.tx((db) => transition(db, orderId, 'in_progress', 'system'));
      await target.DB.tx((db) => transition(db, orderId, 'delivered', 'system'));
      await target.DB.prepare('update orders set delivered_at = ? where id = ?').bind(Date.now() - 15 * 86_400_000, orderId).run();

      // The test calls the `never-live-close` handler (runOrderTimer) directly, not through the job runner. It starts 0 to 9 ms
      // after the request (the request's session and ownership reads come before its lock), so both orders of arrival at the
      // order lock happen across the rounds.
      const delay = round % 10;
      const [res] = await Promise.all([
        as(`/api/orders/${orderId}/live`, {}),
        new Promise((r) => setTimeout(r, delay)).then(() => runOrderTimer(target, { action: 'never-live-close', orderId })),
      ]);
      const order = await target.DB.prepare('select status, guarantee_void as "guaranteeVoid" from orders where id = ?').bind(orderId).first<{ status: string; guaranteeVoid: string | null }>();
      const liveMail = await jobs(`email:order-live:${orderId}`);
      const closeMail = await jobs(`email:never-live-closed:${orderId}`);
      if (res.status === 200) {
        live++;
        expect(order, `round ${round}`).toEqual({ status: 'measuring', guaranteeVoid: 'late_go_live' });
        expect([liveMail, closeMail], `round ${round}`).toEqual([1, 0]);
      } else {
        closed++;
        expect(res.status, `round ${round}`).toBe(409);
        expect(order, `round ${round}`).toEqual({ status: 'done', guaranteeVoid: 'never_live' });
        expect([liveMail, closeMail], `round ${round}`).toEqual([0, 1]);
      }
      expect(await count("order_events where order_id = ? and to_status in ('measuring', 'done')", orderId), `round ${round}`).toBe(1);
    }
    expect(live + closed).toBe(20);
    // Both outcomes came up (the delays above spread the order of arrival), so both sides of the lock were exercised.
    expect(live).toBeGreaterThan(0);
    expect(closed).toBeGreaterThan(0);
  });

  it('custom quotes (Task 13): two accepts at once leave exactly one order and one 409 quote_accepted, round after round', async () => {
    Object.assign(target, { STRIPE_SECRET_KEY: 'sk_test_quote', FEATURES: { orders: true, billing: true, n8n: true }, OUTBOUND: NO_NETWORK });
    let k = 0;
    const session = async (email: string, ip: string) => {
      await post('/api/auth/code', { email, purpose: 'sign-in' }, ip);
      const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
      const v = await post('/api/auth/verify', { email, code: m[1]! + m[2]! }, ip);
      const cookie = v.headers.get('set-cookie')!.split(';')[0]!;
      return (path: string, body: unknown) =>
        call(path, { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip, cookie }, body: JSON.stringify(body) });
    };
    const admin = await session('hello@datonum.com', '192.0.2.230');
    for (let round = 0; round < ROUNDS; round++) {
      const n = ++k;
      const email = `quote-race-${n}-${Date.now()}@acme.io`;
      const as = await session(email, `192.0.2.${231 + n}`);
      const userId = (await target.DB.prepare('select id from users where email = ?').bind(email).first<string>('id'))!;
      await target.DB.prepare(`insert into billing (user_id, company_name, billing_email, country, address_line1, city, postcode, currency, updated_at)
        values (?, 'Acme Ltd', 'ap@acme.example', 'ES', '1 Street', 'Town', '1000', 'EUR', 1)`).bind(userId).run();
      const validUntil = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
      const made = await admin('/api/admin/quotes', { email, title: 'Race', workflows: 3, aiNodes: 9, amountMinor: 123456, currency: 'EUR', deliveryDays: 10, validUntil });
      expect(made.status).toBe(201);
      const { quoteId } = (await made.json()) as { quoteId: string };
      const res = await Promise.all([as(`/api/quotes/${quoteId}/accept`, { acceptTerms: true }), as(`/api/quotes/${quoteId}/accept`, { acceptTerms: true })]);
      expect(res.map((r) => r.status).sort(), `round ${round}`).toEqual([201, 409]);
      expect(await count('orders where quote_id = ?', quoteId), `round ${round}`).toBe(1);
      expect(await count("funnel_events where kind = 'custom_quote_accepted' and props->>'quoteId' = ?", quoteId)).toBe(1);
      expect(await count("jobs where kind = 'order-timer' and payload->>'action' = 'remove-unpaid' and payload->>'orderId' = (select id from orders where quote_id = ?)", quoteId)).toBe(1);
      expect(await target.DB.prepare('select (select id from orders where quote_id = ?) = accepted_order_id as same from quotes where id = ?').bind(quoteId, quoteId).first<boolean>('same')).toBe(true);
    }
  });
  it('T14: two Saves at once from the same settings version leave one new version and one 409 settings_changed, round after round', async () => {
    Object.assign(target, { FEATURES: { orders: false, billing: false, n8n: false }, OUTBOUND: NO_NETWORK, GITHUB_DEPLOY_TOKEN: '' });
    const ip = '192.0.2.250';
    await post('/api/auth/code', { email: 'hello@datonum.com', purpose: 'sign-in' }, ip);
    const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
    const cookie = (await post('/api/auth/verify', { email: 'hello@datonum.com', code: m[1]! + m[2]! }, ip)).headers.get('set-cookie')!.split(';')[0]!;
    const put = (body: unknown) => call('/api/admin/settings', { method: 'PUT', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip, cookie }, body: JSON.stringify(body) });
    const { version: _v, savedAt: _s, termsVersion: _t, termsUpdatedAt: _u, ...input } = structuredClone(DEFAULT_SETTINGS);
    for (let round = 0; round < ROUNDS; round++) {
      const base = Number(await target.DB.prepare('select coalesce(max(version), 0) as v from settings_versions').first<number>('v'));
      const a = structuredClone(input);
      a.prices.S.USD = 200 + round;
      const b = structuredClone(input);
      b.marketing.senderName = `Datonum ${round}`;
      const res = await Promise.all([put({ ...a, baseVersion: base }), put({ ...b, baseVersion: base })]);
      expect(res.map((r) => r.status).sort(), `round ${round}`).toEqual([200, 409]);
      expect(await count('settings_versions where version > ?', base), `round ${round}`).toBe(1);
      const lost = res.find((r) => r.status === 409)!;
      expect(await lost.json()).toEqual({ error: 'settings_changed' });
    }
    resetSettingsCache();
  });
});
