import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { testMailer } from '../../worker/lib/mailer';
import { openFiles, FileKeyError } from '../../worker/platform/files';
import { migrate } from '../../worker/platform/migrate';
import { isUniqueViolation, JOBS_LOCK, openPg, toPg, type Db } from '../../worker/platform/pg';
import demo1 from '../fixtures/demo-1-before.json';
import { callWith, createEnv, env, ORIGIN, tempDir } from './env';

const n = (db: Db, sql: string) => db.prepare(sql).first<number>('n');

describe('placeholders', () => {
  it('maps ? in order and ?n by number', () => {
    expect(toPg('select * from t where a = ? and b = ?')).toBe('select * from t where a = $1 and b = $2');
    expect(toPg('select ?2, ?1, ?2')).toBe('select $2, $1, $2');
  });

  it('leaves strings, quoted names, comments and dollar-quoted bodies alone', () => {
    expect(toPg("select '?', 'it''s ?', \"a?\", ? -- what?\n, ? /* ? /* ? */ */")).toBe("select '?', 'it''s ?', \"a?\", $1 -- what?\n, $2 /* ? /* ? */ */");
    expect(toPg('select $$ ? $$, $fn$ ? $fn$, ?')).toBe('select $$ ? $$, $fn$ ? $fn$, $1');
    expect(toPg("select E'\\' ?', ?")).toBe("select E'\\' ?', $1");
  });

  it('refuses a statement that mixes ? and ?n', () => {
    expect(() => toPg('select ?, ?1')).toThrow(/mix/);
  });
});

describe('adapter (PGlite)', () => {
  let db: Db;
  beforeEach(async () => {
    db = openPg(new PGlite());
    await db.exec('create table t (id text primary key, v text unique, n bigint, b boolean not null default false)');
  });

  it('first() is the first row or null, first(col) one value; all() lists rows', async () => {
    await db.prepare('insert into t (id, v, n) values (?, ?, ?), (?, ?, ?)').bind('a', 'x', 1, 'b', 'y', 2).run();
    expect(await db.prepare('select id, v from t where id = ?').bind('a').first()).toEqual({ id: 'a', v: 'x' });
    expect(await db.prepare('select id from t where id = ?').bind('zz').first()).toBeNull();
    expect(await db.prepare('select v from t where id = ?').bind('b').first('v')).toBe('y');
    expect(await db.prepare('select v from t where id = ?').bind('zz').first('v')).toBeNull();
    expect((await db.prepare('select id from t order by id').all<{ id: string }>()).results).toEqual([{ id: 'a' }, { id: 'b' }]);
  });

  it('run() reports the rows changed', async () => {
    expect((await db.prepare('insert into t (id, v) values (?, ?)').bind('a', 'x').run()).meta.changes).toBe(1);
    expect((await db.prepare('insert into t (id, v) values (?, ?) on conflict do nothing').bind('a', 'x').run()).meta.changes).toBe(0);
    expect((await db.prepare('update t set v = ? where id = ?').bind('z', 'nope').run()).meta.changes).toBe(0);
    expect((await db.prepare('delete from t').run()).meta.changes).toBe(1);
  });

  it('bigint and count(*) come back as numbers, booleans as booleans', async () => {
    await db.prepare('insert into t (id, n, b) values (?, ?, ?)').bind('a', Date.UTC(2026, 11, 10), true).run();
    const row = await db.prepare('select n, b, n - 1000 as m, count(*) over () as c, sum(n) over () as s from t').first<Record<string, unknown>>();
    expect(row).toEqual({ n: Date.UTC(2026, 11, 10), b: true, m: Date.UTC(2026, 11, 10) - 1000, c: 1, s: Date.UTC(2026, 11, 10) });
  });

  it('refuses undefined and a wrong number of values', async () => {
    expect(() => db.prepare('select ? as x').bind(undefined)).toThrow(/undefined/);
    await expect(db.prepare('select ?::int as x, ?::int as y').bind(1).first()).rejects.toThrow(/expects 2/);
  });

  it('batch is all or nothing and returns one result per statement', async () => {
    const res = await db.batch([db.prepare('insert into t (id, v) values (?, ?)').bind('a', 'x'), db.prepare('update t set v = ? where id = ?').bind('y', 'a')]);
    expect(res.map((r) => r.meta.changes)).toEqual([1, 1]);
    await expect(db.batch([db.prepare('insert into t (id, v) values (?, ?)').bind('b', 'q'), db.prepare('insert into t (id, v) values (?, ?)').bind('c', 'y')])).rejects.toThrow();
    expect(await n(db, 'select count(*) as n from t')).toBe(1);
  });

  it('tx commits, rolls back on a throw, and nests into the outer transaction', async () => {
    expect(await db.tx(async (t) => { await t.prepare('insert into t (id) values (?)').bind('a').run(); return 7; })).toBe(7);
    await expect(db.tx(async (t) => {
      await t.prepare('insert into t (id) values (?)').bind('b').run();
      await t.tx(async (inner) => inner.prepare('insert into t (id) values (?)').bind('c').run());
      throw new Error('stop');
    })).rejects.toThrow('stop');
    expect((await db.prepare('select id from t').all<{ id: string }>()).results).toEqual([{ id: 'a' }]);
  });

  it('a unique violation is recognised by SQLSTATE 23505, other errors are not', async () => {
    await db.prepare('insert into t (id, v) values (?, ?)').bind('a', 'x').run();
    const dup = await db.prepare('insert into t (id, v) values (?, ?)').bind('b', 'x').run().catch((e: unknown) => e);
    expect(isUniqueViolation(dup)).toBe(true);
    const other = await db.prepare('select * from missing_table').all().catch((e: unknown) => e);
    expect(isUniqueViolation(other)).toBe(false);
    expect(isUniqueViolation(new Error('UNIQUE constraint failed'))).toBe(false);
  });
});

describe('tryLock (PGlite: an in-process set of held keys, P27)', () => {
  it('runs fn and returns its value; the same key held in-process is refused, another key is not', async () => {
    const db = openPg(new PGlite());
    const calls: string[] = [];
    const out = await db.tryLock(JOBS_LOCK, async () => {
      calls.push('outer');
      const inner = await db.tryLock(JOBS_LOCK, async () => { calls.push('inner'); return 1; });
      const other = await db.tryLock(JOBS_LOCK + 1, async () => 'other');
      // A transaction's Db shares the same held keys.
      const inTx = await db.tx((t) => t.tryLock(JOBS_LOCK, async () => 'tx'));
      return { inner, other, inTx };
    });
    expect(out).toEqual({ ran: true, value: { inner: { ran: false }, other: { ran: true, value: 'other' }, inTx: { ran: false } } });
    expect(calls).toEqual(['outer']);
    expect(await db.tryLock(JOBS_LOCK, async () => 'again')).toEqual({ ran: true, value: 'again' });
  });

  it('releases the key after fn throws, and passes the error on', async () => {
    const db = openPg(new PGlite());
    await expect(db.tryLock(JOBS_LOCK, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await db.tryLock(JOBS_LOCK, async () => 2)).toEqual({ ran: true, value: 2 });
  });

  it('two in-process runs wait for nothing: the second is refused while the first is still running', async () => {
    const db = openPg(new PGlite());
    let release!: () => void;
    const first = db.tryLock(JOBS_LOCK, () => new Promise<string>((r) => (release = () => r('first'))));
    expect(await db.tryLock(JOBS_LOCK, async () => 'second')).toEqual({ ran: false });
    release();
    expect(await first).toEqual({ ran: true, value: 'first' });
  });

  it('keys are held per database, not per process', async () => {
    const a = openPg(new PGlite());
    const b = openPg(new PGlite());
    const r = await a.tryLock(JOBS_LOCK, () => b.tryLock(JOBS_LOCK, async () => 'b'));
    expect(r).toEqual({ ran: true, value: { ran: true, value: 'b' } });
  });

  it('JOBS_LOCK is the plan-3 constant', () => {
    expect(JOBS_LOCK).toBe(4_720_261_211);
  });
});

describe('listen (PGlite)', () => {
  /** Resolves when `payloads` holds `n` entries. */
  const until = async (payloads: string[], n: number) => {
    for (let i = 0; i < 200 && payloads.length < n; i++) await new Promise((r) => setTimeout(r, 5));
  };

  it('calls onListen once; delivers a notify from a committed transaction once and one from a rolled-back transaction never', async () => {
    const db = openPg(new PGlite());
    const got: string[] = [];
    let listens = 0;
    const sub = await db.listen('jobs', (p) => got.push(p), () => listens++);
    expect(listens).toBe(1);
    await expect(db.tx(async (t) => {
      await t.prepare('select pg_notify(?, ?)').bind('jobs', 'rolled-back').run();
      throw new Error('stop');
    })).rejects.toThrow('stop');
    await db.tx(async (t) => { await t.prepare('select pg_notify(?, ?)').bind('jobs', 'committed').run(); });
    await db.prepare('select pg_notify(?, ?)').bind('other', 'elsewhere').run();
    await db.prepare('select pg_notify(?, ?)').bind('jobs', 'after').run();
    await until(got, 2);
    expect(got).toEqual(['committed', 'after']);
    expect(listens).toBe(1);
    await sub.unlisten();
  });

  it('unlisten stops delivery', async () => {
    const db = openPg(new PGlite());
    const got: string[] = [];
    const seen: string[] = [];
    const sub = await db.listen('jobs', (p) => got.push(p), () => {});
    const witness = await db.listen('jobs', (p) => seen.push(p), () => {});
    await sub.unlisten();
    await sub.unlisten();
    await db.prepare('select pg_notify(?, ?)').bind('jobs', 'late').run();
    await until(seen, 1);
    expect(seen).toEqual(['late']);
    expect(got).toEqual([]);
    await witness.unlisten();
  });
});

describe('migrations', () => {
  it('apply once on a fresh database and are recorded', async () => {
    const db = openPg(new PGlite());
    expect(await migrate(db)).toEqual(['0001_init.sql', '0002_orders.sql', '0003_backoffice.sql', '0004_email_activity.sql']);
    expect(await migrate(db)).toEqual([]);
    const names = (await db.prepare('select name from schema_migrations order by name').all<{ name: string }>()).results.map((r) => r.name);
    expect(names).toEqual(['0001_init.sql', '0002_orders.sql', '0003_backoffice.sql', '0004_email_activity.sql']);
    const tables = (await db.prepare("select table_name as t from information_schema.tables where table_schema = 'public' order by 1").all<{ t: string }>()).results.map((r) => r.t);
    expect(tables).toEqual([
      'billing', 'claims', 'email_codes', 'fix_outcomes', 'funnel_events', 'housekeeping_cursors', 'identities', 'jobs', 'measurements', 'n8n_connections', 'order_events', 'order_files',
      'order_lines', 'order_outcomes', 'orders', 'paid_sessions', 'pending_identities', 'quotes', 'rate_events', 'refunds', 'scan_facts', 'schema_migrations',
      'sessions', 'settings_versions', 'stripe_events', 'users', 'workflows',
    ]);
  });

  it('deleting a user cascades to its rows and unlinks its facts', async () => {
    const db = env.DB;
    await db.prepare('insert into users (id, email, created_at) values (?, ?, ?)').bind('mu', 'mu@acme.io', 1).run();
    await db.prepare('insert into sessions (id_hash, user_id, created_at, expires_at) values (?, ?, 1, 2)').bind('ms', 'mu').run();
    await db.prepare('insert into workflows (id, user_id, key, name, created_at) values (?, ?, ?, ?, 1)').bind('mw', 'mu', 'k', 'n').run();
    await db.prepare("insert into scan_facts (created_at, source, features_v, scanner_v, prices_v, user_id, workflow_id, facts) values (1, 'upload', 1, 's', 'p', ?, ?, '{}')").bind('mu', 'mw').run();
    await db.prepare("insert into funnel_events (at, user_id, workflow_id, kind) values (1, ?, ?, 'scan_done')").bind('mu', 'mw').run();
    await db.prepare('delete from users where id = ?').bind('mu').run();
    expect(await n(db, "select count(*) as n from sessions where user_id = 'mu'")).toBe(0);
    expect(await n(db, "select count(*) as n from workflows where user_id = 'mu'")).toBe(0);
    expect(await db.prepare('select user_id as u, workflow_id as w from scan_facts').first()).toEqual({ u: null, w: null });
    expect(await db.prepare('select user_id as u, workflow_id as w from funnel_events').first()).toEqual({ u: null, w: null });
    await db.exec('delete from scan_facts; delete from funnel_events');
  });
});

describe('files', () => {
  it('stream: the size and the bytes in chunks, never the whole file at once; null when missing', async () => {
    const files = openFiles(tempDir());
    const data = new Uint8Array(1024 * 1024).fill(7);
    await files.put('u/a/big.bin', data);
    const s = await files.stream('u/a/big.bin');
    expect(s!.size).toBe(data.byteLength);
    const reader = s!.body.getReader();
    const first = await reader.read();
    expect(first.value!.byteLength).toBeLessThan(data.byteLength);
    let total = first.value!.byteLength;
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      total += r.value.byteLength;
    }
    expect(total).toBe(data.byteLength);
    expect(await files.stream('u/a/nope.bin')).toBeNull();
    await expect(files.stream('../x')).rejects.toBeInstanceOf(FileKeyError);
  });

  it('put, get, overwrite, delete; no temp files left behind', async () => {
    const root = tempDir();
    const files = openFiles(root);
    await files.put('u/a/workflows/x.json', '{"a":1}', { httpMetadata: { contentType: 'application/json' } });
    expect(await (await files.get('u/a/workflows/x.json'))!.json()).toEqual({ a: 1 });
    await files.put('u/a/workflows/x.json', '{"a":2}');
    expect(await (await files.get('u/a/workflows/x.json'))!.text()).toBe('{"a":2}');
    expect(readdirSync(join(root, 'u/a/workflows'))).toEqual(['x.json']);
    expect(await files.get('u/a/nope.json')).toBeNull();
    await files.delete('u/a/workflows/x.json');
    await files.delete(['u/a/workflows/x.json', 'u/b/never.json']);
    expect(await files.get('u/a/workflows/x.json')).toBeNull();
    expect(existsSync(join(root, 'u/a'))).toBe(false);
  });

  it('lists by prefix in key order, 1000 per page by default, with a cursor', async () => {
    const files = openFiles(tempDir());
    for (let i = 0; i < 1003; i++) await files.put(`u/p/${String(i).padStart(4, '0')}.txt`, 'x');
    await files.put('u/q/other.txt', 'y');
    await files.put('u/pp.txt', 'z');
    const first = await files.list({ prefix: 'u/p/' });
    expect(first.objects).toHaveLength(1000);
    expect(first.truncated).toBe(true);
    expect(first.objects[0]!.key).toBe('u/p/0000.txt');
    const second = await files.list({ prefix: 'u/p/', cursor: first.cursor });
    expect(second.objects.map((o) => o.key)).toEqual(['u/p/1000.txt', 'u/p/1001.txt', 'u/p/1002.txt']);
    expect(second.truncated).toBe(false);
    expect((await files.list({ prefix: 'u/p' })).objects.length).toBe(1000);
    expect((await files.list({ prefix: 'u/q/' })).objects.map((o) => o.key)).toEqual(['u/q/other.txt']);
    const small = await files.list({ prefix: 'u/', limit: 2 });
    expect(small.objects.map((o) => o.key)).toEqual(['u/p/0000.txt', 'u/p/0001.txt']);
    expect((await files.list()).objects.at(0)!.key).toBe('u/p/0000.txt');
    expect((await files.list({ prefix: 'nothing/' })).objects).toEqual([]);
  });

  it('refuses keys that could leave the root or hide a separator', async () => {
    const root = tempDir();
    const files = openFiles(join(root, 'files'));
    const bad = ['', '../x', 'u/../../x', 'u/./x', '/etc/passwd', 'u//x', 'u/x/', 'u\\x', 'u/x%2f..', 'u/%2e%2e/x', 'u%5cx', 'u/x\0y', 'u/.tmp-1', 'u/x y', 'C:x'];
    for (const key of bad) {
      await expect(files.put(key, 'x'), JSON.stringify(key)).rejects.toBeInstanceOf(FileKeyError);
      await expect(files.get(key), JSON.stringify(key)).rejects.toBeInstanceOf(FileKeyError);
      await expect(files.delete(key), JSON.stringify(key)).rejects.toBeInstanceOf(FileKeyError);
    }
    await expect(files.list({ prefix: '../' })).rejects.toBeInstanceOf(FileKeyError);
    await expect(files.list({ prefix: 'u/%2f' })).rejects.toBeInstanceOf(FileKeyError);
    expect(readdirSync(root)).toEqual([]);
  });
});

describe('V13: a replacement that raced another change', () => {
  const sign = async (target: Env, ip: string) => {
    const c = callWith(target);
    const email = `v13-${ip}@acme.io`;
    const h = { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip };
    await c('/api/auth/code', { method: 'POST', headers: h, body: JSON.stringify({ email, purpose: 'sign-in' }) });
    const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
    const res = await c('/api/auth/verify', { method: 'POST', headers: h, body: JSON.stringify({ email, code: m[1]! + m[2]! }) });
    return res.headers.get('set-cookie')!.split(';')[0]!;
  };
  const save = (target: Env, cookie: string, name: string) =>
    callWith(target)('/api/workflows', { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', cookie }, body: JSON.stringify({ source: 'upload', items: [{ fileName: name, workflow: demo1 }] }) });

  /** An Env whose DB runs `before` right before the workflow row update of a replacement. */
  const racing = (base: Env, before: (db: Db) => Promise<void>): Env => {
    const db = base.DB;
    const wrapped: Db = Object.create(db);
    wrapped.prepare = (sql: string) => {
      const st = db.prepare(sql);
      if (!sql.startsWith('update workflows set name')) return st;
      return { ...st, bind: (...v: unknown[]) => { const b = st.bind(...v); return { ...b, run: async () => { await before(db); return b.run(); } }; } } as never;
    };
    return { ...base, DB: wrapped };
  };

  it('the row was deleted in between: 409 conflict, the new file is removed', async () => {
    const target = await createEnv();
    const cookie = await sign(target, '198.51.100.31');
    expect((await save(target, cookie, 'a.json')).status).toBe(200);
    const res = await save(racing(target, async (db) => {
      const row = (await db.prepare('select r2_key as k from workflows').first<{ k: string }>())!;
      await target.FILES.delete(row.k);
      await db.prepare('delete from workflows').run();
    }), cookie, 'b.json');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'conflict' });
    expect((await target.FILES.list({ prefix: 'u/' })).objects).toEqual([]);
    expect(await n(target.DB, 'select count(*) as n from workflows')).toBe(0);
  });

  it('another save replaced the file in between: 409 conflict, its file stays, ours is removed', async () => {
    const target = await createEnv();
    const cookie = await sign(target, '198.51.100.32');
    expect((await save(target, cookie, 'a.json')).status).toBe(200);
    const res = await save(racing(target, async (db) => {
      await target.FILES.put('u/other/workflows/theirs.json', '{}');
      await db.prepare("update workflows set r2_key = 'u/other/workflows/theirs.json', file_name = 'theirs.json'").run();
    }), cookie, 'b.json');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'conflict' });
    const keys = (await target.FILES.list({ prefix: 'u/' })).objects.map((o) => o.key);
    expect(keys).toHaveLength(2);
    expect(keys).toContain('u/other/workflows/theirs.json');
    expect(await target.DB.prepare('select file_name as f from workflows').first('f')).toBe('theirs.json');
  });
});
