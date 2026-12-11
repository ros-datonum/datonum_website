import { env } from './env';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index';
import {
  deleteDormantAccounts, pruneAnonScans, pruneCodes, pruneEmailCodes, pruneIdentities, pruneRateEvents, monthsBefore, pruneSessions, runRetention,
} from '../../worker/cron';
import type { Env } from '../../worker/env';
import type { ListOptions } from '../../worker/platform/files';
import type { Stmt } from '../../worker/platform/pg';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 10, 3, 17); // 2026-12-10 03:17 UTC
const monthsAgo = (n: number, from = NOW) => { const d = new Date(from); d.setUTCMonth(d.getUTCMonth() - n); return d.getTime(); };
const E = env as unknown as Env;
const count = async (sql: string) => (await env.DB.prepare(`select count(*) as n from ${sql}`).first<{ n: number }>())!.n;

async function user(id: string, lastSeen: number | null, created = lastSeen ?? NOW) {
  await env.DB.prepare('insert into users (id, email, created_at, last_seen_at) values (?, ?, ?, ?)').bind(id, `${id}@acme.io`, created, lastSeen).run();
}
async function code(id: string, email: string, purpose: string, createdAt: number, expiresAt: number) {
  await env.DB.prepare('insert into email_codes (id, email, purpose, code_hash, expires_at, created_at) values (?, ?, ?, ?, ?, ?)').bind(id, email, purpose, 'h', expiresAt, createdAt).run();
}

beforeEach(async () => {
  let cursor: string | undefined;
  do {
    const objs = await env.FILES.list({ cursor });
    if (objs.objects.length) await env.FILES.delete(objs.objects.map((o) => o.key));
    cursor = objs.truncated ? objs.cursor : undefined;
  } while (cursor);
  for (const t of ['workflows', 'sessions', 'email_codes', 'rate_events', 'identities', 'pending_identities', 'anon_scans', 'users']) await env.DB.prepare(`delete from ${t}`).run();
});

describe('month arithmetic', () => {
  it('clamps to the last day of the target month', () => {
    expect(monthsBefore(Date.UTC(2028, 1, 29, 5), 12)).toBe(Date.UTC(2027, 1, 28, 5));
    expect(monthsBefore(Date.UTC(2027, 2, 31), 1)).toBe(Date.UTC(2027, 1, 28));
    expect(monthsBefore(Date.UTC(2028, 2, 31), 1)).toBe(Date.UTC(2028, 1, 29));
    expect(monthsBefore(Date.UTC(2026, 11, 10, 3, 17), 24)).toBe(Date.UTC(2024, 11, 10, 3, 17));
  });
});

describe('codes', () => {
  it('removes codes older than a day and expired codes of any purpose, keeps live ones', async () => {
    await code('old', 'a@acme.io', 'sign-in', NOW - 2 * DAY, NOW - 2 * DAY + 600_000);
    await code('expired', 'a@acme.io', 'sign-in', NOW - 3_600_000, NOW - 60_000);
    await code('change', 'a@acme.io', 'change-email:u_123', NOW - 3_600_000, NOW - 1);
    await code('live', 'a@acme.io', 'sign-in', NOW - 60_000, NOW + 540_000);
    await code('live-change', 'a@acme.io', 'change-email:u_123', NOW - 60_000, NOW + 540_000);
    expect(await pruneCodes(E, NOW)).toBe(3);
    const left = (await env.DB.prepare('select id from email_codes order by id').all<{ id: string }>()).results.map((r) => r.id);
    expect(left).toEqual(['live', 'live-change']);
  });

  it('pruneEmailCodes is the same job', () => expect(pruneEmailCodes).toBe(pruneCodes));
});

describe('sessions', () => {
  it('removes expired sessions only', async () => {
    await user('u1', NOW);
    const ins = (h: string, exp: number) => env.DB.prepare('insert into sessions (id_hash, user_id, created_at, expires_at) values (?, ?, ?, ?)').bind(h, 'u1', NOW - DAY, exp).run();
    await ins('gone', NOW - 1);
    await ins('edge', NOW);
    await ins('live', NOW + DAY);
    expect(await pruneSessions(E, NOW)).toBe(1);
    expect((await env.DB.prepare('select id_hash from sessions order by id_hash').all<{ id_hash: string }>()).results.map((r) => r.id_hash)).toEqual(['edge', 'live']);
  });
});

describe('pending identities, rate events, anonymous scans', () => {
  it('removes expired pending identity links', async () => {
    const ins = (s: string, exp: number) => env.DB.prepare('insert into pending_identities (provider, subject, email, token_hash, expires_at) values (?, ?, ?, ?, ?)').bind('google', s, 'x@acme.io', 't', exp).run();
    await ins('old', NOW - 1);
    await ins('live', NOW + 60_000);
    expect(await pruneIdentities(E, NOW)).toBe(1);
    expect(await count('pending_identities')).toBe(1);
  });

  it('removes rate events older than 24 hours', async () => {
    const ins = (k: string, at: number) => env.DB.prepare('insert into rate_events (key, at) values (?, ?)').bind(k, at).run();
    await ins('old', NOW - DAY - 1);
    await ins('edge', NOW - DAY);
    await ins('new', NOW - 1000);
    expect(await pruneRateEvents(E, NOW)).toBe(1);
    expect(await count('rate_events')).toBe(2);
  });

  it('removes anonymous scan rows older than 24 months, keeps newer ones', async () => {
    const ins = (id: string, at: number) => env.DB.prepare('insert into anon_scans (id, at, workflows, hotspots) values (?, ?, 1, 1)').bind(id, at).run();
    await ins('old', monthsAgo(24) - 1);
    await ins('edge', monthsAgo(24));
    await ins('recent', monthsAgo(23));
    expect(await pruneAnonScans(E, NOW)).toBe(1);
    expect((await env.DB.prepare('select id from anon_scans order by id').all<{ id: string }>()).results.map((r) => r.id)).toEqual(['edge', 'recent']);
  });
});

describe('dormant accounts', () => {
  async function seed(id: string, lastSeen: number | null, created?: number, live = false) {
    await user(id, lastSeen, created);
    await env.DB.prepare('insert into sessions (id_hash, user_id, created_at, expires_at) values (?, ?, ?, ?)').bind(`s-${id}`, id, NOW - 2 * DAY, live ? NOW + DAY : NOW - 1).run();
    await env.DB.prepare('insert into identities (provider, subject, user_id, email) values (?, ?, ?, ?)').bind('google', `g-${id}`, id, `${id}@acme.io`).run();
    await env.DB.prepare('insert into workflows (id, user_id, key, name, created_at) values (?, ?, ?, ?, ?)').bind(`w-${id}`, id, 'k', 'n', NOW).run();
    await env.FILES.put(`u/${id}/w-${id}.json`, '{}');
  }

  it('deletes an account unseen for over 12 months the same way as account deletion, keeps one seen 11 months ago', async () => {
    await seed('dormant', monthsAgo(12) - 1);
    await seed('active', monthsAgo(11));
    await seed('fresh', NOW);
    expect(await deleteDormantAccounts(E, NOW)).toBe(1);
    expect(await count("users where id = 'dormant'")).toBe(0);
    for (const t of ['sessions', 'identities', 'workflows']) expect(await count(`${t} where user_id = 'dormant'`)).toBe(0);
    expect((await env.FILES.list({ prefix: 'u/dormant/' })).objects).toHaveLength(0);
    expect(await count('users')).toBe(2);
    expect((await env.FILES.list({ prefix: 'u/active/' })).objects).toHaveLength(1);
    expect(await count("workflows where user_id = 'active'")).toBe(1);
  });

  it('never deletes an account that has a live session, even with an old last_seen_at', async () => {
    await seed('renewing', monthsAgo(20), undefined, true);
    expect(await deleteDormantAccounts(E, NOW)).toBe(0);
    expect(await count('users')).toBe(1);
    expect(await count("sessions where user_id = 'renewing'")).toBe(1);
  });

  it('re-checks each account right before deleting it: a sign-in in between spares it', async () => {
    await seed('late-return', monthsAgo(14));
    await seed('still-dormant', monthsAgo(14));
    const realPrepare = env.DB.prepare.bind(env.DB);
    const racing = { ...E, DB: { batch: (s: Stmt[]) => env.DB.batch(s), prepare: (sql: string) => {
      const st = realPrepare(sql);
      if (!sql.includes('limit ?')) return st;
      return { bind: (...a: unknown[]) => { const b = st.bind(...a); return { all: async () => { const r = await b.all(); await env.DB.prepare("update users set last_seen_at = ? where id = 'late-return'").bind(NOW).run(); return r; } }; } };
    } } } as unknown as Env;
    expect(await deleteDormantAccounts(racing, NOW)).toBe(1);
    expect(await count("users where id = 'late-return'")).toBe(1);
    expect(await count("users where id = 'still-dormant'")).toBe(0);
  });

  it('a failing account does not lose the count of the ones deleted, and logs counts only', async () => {
    await seed('bad-account', monthsAgo(14));
    await seed('good-account', monthsAgo(15));
    const realList = env.FILES.list.bind(env.FILES);
    const files = { list: (o: ListOptions) => { if (o.prefix?.includes('bad-account')) throw new Error('r2 down'); return realList(o); }, delete: (k: string | string[]) => env.FILES.delete(k) };
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a) => { logs.push(a.map(String).join(' ')); });
    const n = await deleteDormantAccounts({ ...E, FILES: files } as unknown as Env, NOW);
    spy.mockRestore();
    expect(n).toBe(1);
    expect(await count("users where id = 'bad-account'")).toBe(1);
    expect(logs.join('\n')).toMatch(/deleted=1 failed=1/);
    expect(logs.join('\n')).not.toMatch(/bad-account|r2 down/);
  });

  it('keeps an account seen exactly 12 months ago', async () => {
    await seed('edge', monthsAgo(12));
    expect(await deleteDormantAccounts(E, NOW)).toBe(0);
    expect(await count('users')).toBe(1);
  });

  it('falls back to created_at when the account has never been seen', async () => {
    await seed('never-old', null, monthsAgo(13));
    await seed('never-new', null, monthsAgo(2));
    expect(await deleteDormantAccounts(E, NOW)).toBe(1);
    expect(await count("users where id = 'never-new'")).toBe(1);
  });

  it('works through at most 50 accounts per run', async () => {
    for (let i = 0; i < 52; i++) await user(`d${i}`, monthsAgo(14));
    expect(await deleteDormantAccounts(E, NOW)).toBe(50);
    expect(await count('users')).toBe(2);
    expect(await deleteDormantAccounts(E, NOW)).toBe(2);
    expect(await count('users')).toBe(0);
  });
});

describe('scheduled run', () => {
  it('one failing job is logged by name only and does not stop the others', async () => {
    await code('old', 'a@acme.io', 'sign-in', NOW - 2 * DAY, NOW - 2 * DAY);
    await user('dormant-secret@acme.io', monthsAgo(14));
    const realPrepare = env.DB.prepare.bind(env.DB);
    const failing = { ...E, DB: { prepare: (sql: string) => { if (sql.includes('delete from sessions where expires_at')) throw new Error('boom dormant-secret@acme.io'); return realPrepare(sql); }, batch: (s: Stmt[]) => env.DB.batch(s) } } as unknown as Env;
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a) => { logs.push(a.map(String).join(' ')); });
    const result = await runRetention(failing, NOW);
    spy.mockRestore();
    expect(result.pruneSessions).toBeNull();
    expect(result.pruneCodes).toBe(1);
    expect(result.deleteDormantAccounts).toBe(1);
    expect(await count('email_codes')).toBe(0);
    expect(logs.join('\n')).toMatch(/pruneSessions/);
    expect(logs.join('\n')).not.toMatch(/dormant-secret|boom/);
  });

  it('the default export has a scheduled handler that runs the jobs', async () => {
    const t = Date.now();
    await user('old-user', monthsAgo(13, t));
    await code('old', 'a@acme.io', 'sign-in', t - 2 * DAY, t - 2 * DAY);
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    await worker.scheduled!({ scheduledTime: t }, E, ctx);
    await Promise.all(pending);
    expect(await count('users')).toBe(0);
    expect(await count('email_codes')).toBe(0);
  });
});
