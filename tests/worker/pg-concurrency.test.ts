// Real-Postgres tests (V4, V5): what PGlite cannot prove, because it runs one connection and serialises everything.
// Run with `npm run test:pg` and TEST_DATABASE_URL pointing at a server where the user may create databases; each run
// works in a database of its own and drops it at the end. Without TEST_DATABASE_URL the suite is skipped.
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { hmacHex } from '../../worker/lib/codes';
import { testMailer } from '../../worker/lib/mailer';
import { migrate } from '../../worker/platform/migrate';
import { openPg, type Db } from '../../worker/platform/pg';
import { callWith, createEnv, ORIGIN } from './env';

const BASE = process.env.TEST_DATABASE_URL;
if (!BASE) console.warn('pg-concurrency: TEST_DATABASE_URL is not set, so the real-Postgres tests are skipped (see npm run test:pg).');

const ROUNDS = 5;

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
    expect(await count('schema_migrations')).toBe(1);
    const [a, b] = [open(names[1]!), open(names[1]!)];
    const results = await Promise.all([migrate(a), migrate(b)]);
    expect(results.flat()).toEqual(['0001_init.sql']);
    expect(await a.prepare('select count(*) as n from schema_migrations').first('n')).toBe(1);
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
});
