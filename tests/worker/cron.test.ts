import { env } from './env';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { jobs } from '../../worker/index';
import { runDueJobs } from '../../worker/lib/jobs';
import { utimesSync } from 'node:fs';
import { join } from 'node:path';
import {
  deleteDormantAccounts, pruneCodes, pruneEmailCodes, pruneIdentities, pruneJobs, pruneOrderRecords, prunePaidSessions, pruneRateEvents, pruneStripeEvents,
  monthsBefore, pruneSessions, runRetention, sweepOrderFiles,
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
  for (const t of ['housekeeping_cursors', 'jobs', 'stripe_events', 'paid_sessions', 'quotes', 'n8n_connections', 'billing', 'order_outcomes', 'fix_outcomes', 'orders', 'workflows', 'sessions', 'email_codes', 'rate_events', 'identities', 'pending_identities', 'scan_facts', 'funnel_events', 'users']) await env.DB.prepare(`delete from ${t}`).run();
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

describe('pending identities, rate events', () => {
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
    const racing = { ...E, DB: { batch: (s: Stmt[]) => env.DB.batch(s), tx: <T>(fn: (db: Env['DB']) => Promise<T>) => env.DB.tx(fn), prepare: (sql: string) => {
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
    // The database fails for one account (its deletion transaction); the other goes through.
    const failingDb = { ...env.DB, prepare: (q: string) => env.DB.prepare(q), batch: (st: Stmt[]) => env.DB.batch(st),
      tx: <T>(fn: (db: Env['DB']) => Promise<T>) => env.DB.tx(async (db) => {
        const r = await fn(db);
        if (await db.prepare("select 1 as x from users where id = 'bad-account'").first()) return r;
        throw new Error('db down bad-account');
      }) };
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a) => { logs.push(a.map(String).join(' ')); });
    const n = await deleteDormantAccounts({ ...E, DB: failingDb } as unknown as Env, NOW);
    spy.mockRestore();
    expect(n).toBe(1);
    expect(await count("users where id = 'bad-account'")).toBe(1);
    expect((await env.FILES.list({ prefix: 'u/bad-account/' })).objects).toHaveLength(1);
    expect(await count("users where id = 'good-account'")).toBe(0);
    expect(logs.join('\n')).toMatch(/deleted=1 failed=1/);
    expect(logs.join('\n')).not.toMatch(/bad-account|db down/);
  });

  it('a file store that fails after the rows are gone: the account still counts as deleted, and the account-files job removes the prefix later (QA38)', async () => {
    await seed('slow-disk', monthsAgo(14));
    const files = Object.assign(Object.create(env.FILES) as typeof env.FILES, {
      list: async () => { throw new Error('disk gone'); },
      removePrefix: async () => { throw new Error('disk gone'); },
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await deleteDormantAccounts({ ...E, FILES: files } as unknown as Env, NOW)).toBe(1);
    spy.mockRestore();
    expect(await count("users where id = 'slow-disk'")).toBe(0);
    expect((await env.FILES.list({ prefix: 'u/slow-disk/' })).objects).toHaveLength(1);
    expect(await count("jobs where kind = 'account-files' and dedupe_key = 'account-files:slow-disk' and status = 'queued'")).toBe(1);
    await runDueJobs(E);
    expect((await env.FILES.list({ prefix: 'u/slow-disk/' })).objects).toHaveLength(0);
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
    const failing = { ...E, DB: { prepare: (sql: string) => { if (sql.includes('delete from sessions where expires_at')) throw new Error('boom dormant-secret@acme.io'); return realPrepare(sql); }, batch: (s: Stmt[]) => env.DB.batch(s), tx: <T>(fn: (db: Env['DB']) => Promise<T>) => env.DB.tx(fn) } } as unknown as Env;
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

  it('the exported retention job runs the jobs', async () => {
    const t = Date.now();
    await user('old-user', monthsAgo(13, t));
    await code('old', 'a@acme.io', 'sign-in', t - 2 * DAY, t - 2 * DAY);
    await jobs.runRetention(E, t);
    expect(await count('users')).toBe(0);
    expect(await count('email_codes')).toBe(0);
  });
});

/* ---------- plan 3, Task 12: orders in the 03:17 run ---------- */

let orderSeq = 0;
/** A bare order row (the columns the schema requires), with any *_at columns given. */
async function order(userId: string | null, status: string, at: Record<string, number | null> = {}): Promise<string> {
  const id = `ord${++orderSeq}`;
  await env.DB.prepare(
    `insert into orders (id, user_id, status, currency, subtotal_minor, net_minor, tax_kind, tax_rate_pct, tax_minor, total_minor, billing_snapshot, created_at)
     values (?, ?, ?, 'USD', 100, 100, 'not-subject', 0, 0, 100, '{"companyName":"Acme"}'::jsonb, ?)`,
  ).bind(id, userId, status, at.created_at ?? NOW).run();
  for (const [col, v] of Object.entries(at)) if (col !== 'created_at') await env.DB.prepare(`update orders set ${col} = ? where id = ?`).bind(v, id).run();
  return id;
}

describe('dormant accounts with orders (P33)', () => {
  it('50 dormant accounts holding active orders do not fill the batch: the one without is deleted', async () => {
    for (let i = 0; i < 50; i++) {
      await user(`busy${i}`, monthsAgo(20));
      await order(`busy${i}`, ['paid', 'data_requested', 'in_progress', 'delivered', 'measuring'][i % 5]!, { paid_at: monthsAgo(20), live_at: monthsAgo(19) });
    }
    await user('quiet', monthsAgo(14));
    expect(await deleteDormantAccounts(E, NOW)).toBe(1);
    expect(await count("users where id = 'quiet'")).toBe(0);
    expect(await count("users where id like 'busy%'")).toBe(50);
  });

  it('a done order inside the 120-day claim window spares the account; one past it does not, and the order stays with user_id null', async () => {
    await user('in-window', monthsAgo(13));
    const kept = await order('in-window', 'done', { paid_at: monthsAgo(14), live_at: NOW - 100 * DAY });
    await user('past-window', monthsAgo(13));
    const old = await order('past-window', 'done', { paid_at: monthsAgo(14), live_at: NOW - 121 * DAY });
    await user('unpaid-only', monthsAgo(13));
    const unpaid = await order('unpaid-only', 'pending_payment');
    expect(await deleteDormantAccounts(E, NOW)).toBe(2);
    expect(await count("users where id = 'in-window'")).toBe(1);
    expect((await env.DB.prepare('select user_id from orders where id = ?').bind(kept).first<{ user_id: string }>())!.user_id).toBe('in-window');
    for (const id of [old, unpaid]) expect((await env.DB.prepare('select user_id from orders where id = ?').bind(id).first<{ user_id: string | null }>())!.user_id).toBeNull();
  });

  it('plan 4: the claim window is per order: a 120-day order live 130 days ago spares the account, a 90-day one does not', async () => {
    await user('long', monthsAgo(13));
    await order('long', 'done', { paid_at: monthsAgo(14), live_at: NOW - 130 * DAY, guarantee_days: 120 });
    await user('ninety', monthsAgo(13));
    await order('ninety', 'done', { paid_at: monthsAgo(14), live_at: NOW - 130 * DAY });
    expect(await deleteDormantAccounts(E, NOW)).toBe(1);
    expect(await count("users where id = 'long'")).toBe(1);
    expect(await count("users where id = 'ninety'")).toBe(0);
  });

  it('an open claim spares the account even past day 120 (QA38)', async () => {
    await user('claiming', monthsAgo(13));
    const o = await order('claiming', 'done', { paid_at: monthsAgo(14), live_at: NOW - 200 * DAY });
    await env.DB.prepare("insert into claims (id, order_id, at, status) values ('cl-open', ?, ?, 'open')").bind(o, NOW - 90 * DAY).run();
    expect(await deleteDormantAccounts(E, NOW)).toBe(0);
    expect(await count("users where id = 'claiming'")).toBe(1);
  });
});

describe('pruneOrderRecords (6 years)', () => {
  const SIX = monthsBefore(NOW, 72);

  it('removes orders paid more than 6 years ago with every row that hangs on them; F rows stay, unlinked; younger and unpaid orders stay', async () => {
    await user('client', NOW);
    const old = await order('client', 'done', { paid_at: SIX - 1, created_at: SIX - DAY });
    const young = await order('client', 'done', { paid_at: SIX + DAY });
    const unpaid = await order(null, 'pending_payment', { created_at: SIX - 400 * DAY });
    const lateRefund = await order('client', 'refunded', { paid_at: SIX - 10 * DAY, refunded_at: NOW - 700 * DAY });
    await env.DB.prepare("insert into refunds (id, order_id, amount_minor, reason, created_at, finished_at) values ('rf-late', ?, 100, 'other', ?, ?)").bind(lateRefund, NOW - 700 * DAY, NOW - 700 * DAY).run();

    const key = `u/client/orders/${old}/delivery/fixed-f1.json`;
    await env.FILES.put(key, '{}');
    await env.DB.prepare("insert into order_lines (order_id, kind, name, size, unit_minor, amount_minor, tax_minor, guarantee_offered) values (?, 'fix', 'f', 'M', 100, 100, 0, false)").bind(old).run();
    await env.DB.prepare("insert into order_events (order_id, at, actor, to_status) values (?, ?, 'system', 'done')").bind(old, SIX - 1).run();
    await env.DB.prepare("insert into order_files (id, order_id, kind, name, file_key, size, created_at) values ('f1', ?, 'fixed', 'f', ?, 2, ?)").bind(old, key, SIX).run();
    await env.DB.prepare("insert into measurements (order_id, weeks) values (?, '[]'::jsonb)").bind(old).run();
    await env.DB.prepare("insert into claims (id, order_id, at, status) values ('cl1', ?, ?, 'rejected')").bind(old, SIX).run();
    await env.DB.prepare("insert into refunds (id, order_id, amount_minor, reason, created_at) values ('rf1', ?, 10, 'partial', ?)").bind(old, SIX - 1).run();
    await env.DB.prepare("insert into funnel_events (kind, at, order_id, props) values ('paid', ?, ?, '{}')").bind(SIX - 1, old).run();
    await env.DB.prepare('insert into order_outcomes (order_id, at) values (?, ?)').bind(old, SIX).run();
    await env.DB.prepare("insert into fix_outcomes (order_id, at, fix_code, applied) values (?, ?, 'dedupe', true)").bind(old, SIX).run();
    await env.DB.prepare("insert into quotes (id, user_id, title, amount_minor, currency, valid_until, created_at, accepted_order_id) values ('q1', 'client', 't', 100, 'USD', '2020-01-01', ?, ?)").bind(SIX - 9 * DAY, old).run();
    await env.DB.prepare("insert into stripe_events (id, type, received_at, order_id) values ('evt_old', 'checkout.session.completed', ?, ?)").bind(NOW - DAY, old).run();
    await env.DB.prepare("insert into jobs (kind, payload, dedupe_key, run_at, created_at) values ('order-timer', ?::jsonb, 'old-timer', ?, ?)").bind(JSON.stringify({ action: 'delete-inputs', orderId: old }), NOW + DAY, NOW).run();

    const result = await runRetention(E, NOW);
    expect(result.pruneOrderRecords).toBe(1);
    expect(await count(`orders where id = '${old}'`)).toBe(0);
    for (const t of ['order_lines', 'order_events', 'order_files', 'measurements', 'claims', 'refunds']) expect(await count(`${t} where order_id = '${old}'`)).toBe(0);
    expect(await env.FILES.get(key)).toBeNull();
    expect(await count("funnel_events where kind = 'paid' and order_id is null")).toBe(1);
    expect(await count('order_outcomes where order_id is null')).toBe(1);
    expect(await count('fix_outcomes where order_id is null')).toBe(1);
    // The accepted quote is part of the order record and goes with it (QA38).
    expect(await count("quotes where id = 'q1'")).toBe(0);
    expect(await count("stripe_events where id = 'evt_old'")).toBe(0);
    expect(await count("jobs where dedupe_key = 'old-timer' and status = 'cancelled'")).toBe(1);
    // Younger than 6 years, a credit note younger than 6 years, or never paid: kept.
    for (const id of [young, unpaid, lateRefund]) expect(await count(`orders where id = '${id}'`)).toBe(1);
    expect(await count("refunds where id = 'rf-late'")).toBe(1);
    expect(await pruneOrderRecords(E, NOW)).toBe(0);
  });
});

describe('id tables and jobs', () => {
  it('stripe events and paid sessions go after 90 days; done and cancelled jobs after 30; queued and failed jobs stay', async () => {
    const ins = (id: string, at: number) => env.DB.prepare("insert into stripe_events (id, type, received_at) values (?, 't', ?)").bind(id, at).run();
    await ins('old', NOW - 90 * DAY - 1);
    await ins('new', NOW - 89 * DAY);
    const ps = (id: string, at: number) => env.DB.prepare("insert into paid_sessions (session_id, order_id, via, at) values (?, 'o', 'webhook', ?)").bind(id, at).run();
    await ps('cs_old', NOW - 91 * DAY);
    await ps('cs_new', NOW - DAY);
    expect(await pruneStripeEvents(E, NOW)).toBe(1);
    expect(await prunePaidSessions(E, NOW)).toBe(1);
    expect(await count("stripe_events where id = 'new'")).toBe(1);
    expect(await count("paid_sessions where session_id = 'cs_new'")).toBe(1);

    const job = (key: string, status: string, created: number, done: number | null) =>
      env.DB.prepare("insert into jobs (kind, payload, dedupe_key, status, run_at, created_at, done_at) values ('email', '{}'::jsonb, ?, ?, ?, ?, ?)").bind(key, status, created, created, done).run();
    await job('done-old', 'done', NOW - 40 * DAY, NOW - 31 * DAY);
    await job('done-new', 'done', NOW - 40 * DAY, NOW - 29 * DAY);
    await job('cancelled-old', 'cancelled', NOW - 31 * DAY, null);
    await job('failed-old', 'failed', NOW - 90 * DAY, null);
    await job('queued-old', 'queued', NOW - 90 * DAY, null);
    expect(await pruneJobs(E, NOW)).toBe(2);
    expect((await env.DB.prepare('select dedupe_key from jobs order by dedupe_key').all<{ dedupe_key: string }>()).results.map((r) => r.dedupe_key)).toEqual(['done-new', 'failed-old', 'queued-old']);
  });
});

describe('sweepOrderFiles (carry-over from Task 8: files written before a transaction that never committed)', () => {
  it('deletes input and spend-proof files over a day old with no live order_files row; keeps the rest', async () => {
    const root = (env.FILES as unknown as { root: string }).root;
    const age = (key: string, t: number) => utimesSync(join(root, ...key.split('/')), new Date(t), new Date(t));
    const orphan = 'u/a/orders/o1/inputs/orphan.json';
    const orphanProof = 'u/a/orders/o1/spend-proof/orphan.pdf';
    const removedRow = 'u/a/orders/o1/inputs/removed.json';
    const kept = 'u/a/orders/o1/inputs/kept.json';
    const fresh = 'u/a/orders/o1/inputs/fresh.json';
    const delivery = 'u/a/orders/o1/delivery/fixed-x.json';
    const workflow = 'u/a/workflows/w.json';
    for (const k of [orphan, orphanProof, removedRow, kept, fresh, delivery, workflow]) {
      await env.FILES.put(k, 'x');
      age(k, k === fresh ? NOW - DAY + 60_000 : NOW - 2 * DAY);
    }
    await user('a', NOW);
    const o = await order('a', 'data_requested');
    await env.DB.prepare("insert into order_files (id, order_id, kind, name, file_key, size, created_at) values ('k1', ?, 'input', 'k', ?, 1, ?)").bind(o, kept, NOW).run();
    await env.DB.prepare("insert into order_files (id, order_id, kind, name, file_key, size, created_at, deleted_at) values ('k2', ?, 'input', 'r', ?, 1, ?, ?)").bind(o, removedRow, NOW, NOW).run();
    // A prefix with no account belongs to the account-files job, not to this sweep.
    const noAccount = 'u/gone/orders/o9/inputs/x.json';
    await env.FILES.put(noAccount, 'x');
    age(noAccount, NOW - 2 * DAY);
    const list = vi.spyOn(env.FILES, 'list');
    expect(await sweepOrderFiles(E, NOW)).toBe(3);
    expect(list.mock.calls.map((c) => c[0]!.prefix)).toEqual(['u/a/orders/']);
    list.mockRestore();
    const left = (await env.FILES.list({ prefix: 'u/a/' })).objects.map((x) => x.key).sort();
    expect(left).toEqual([delivery, fresh, kept, workflow].sort());
    expect(await env.FILES.get(noAccount)).not.toBeNull();
  });

  it('final fix 9 (Task 12): lists only accounts with orders, and a run cut short resumes at the next account (a cursor kept between runs)', async () => {
    const root = (env.FILES as unknown as { root: string }).root;
    for (const id of ['a', 'b', 'c', 'n']) {
      await user(id, NOW);
      const key = `u/${id}/orders/o-${id}/inputs/stray.json`;
      await env.FILES.put(key, 'x');
      utimesSync(join(root, ...key.split('/')), new Date(NOW - 2 * DAY), new Date(NOW - 2 * DAY));
    }
    // `n` has no order: never listed (its files, if any, are not order files this sweep owns).
    for (const id of ['a', 'b', 'c']) await order(id, 'data_requested');
    const list = vi.spyOn(env.FILES, 'list');
    const run = async () => {
      list.mockClear();
      const n = await sweepOrderFiles(E, NOW, 1);
      return { n, prefixes: list.mock.calls.map((c) => c[0]!.prefix) };
    };
    // One listing page per run: each run takes the next account, then the walk wraps around.
    expect(await run()).toEqual({ n: 1, prefixes: ['u/a/orders/'] });
    expect(await run()).toEqual({ n: 1, prefixes: ['u/b/orders/'] });
    expect(await run()).toEqual({ n: 1, prefixes: ['u/c/orders/'] });
    expect(await run()).toEqual({ n: 0, prefixes: ['u/a/orders/'] });
    // A whole pass in one run starts again from the first account next time.
    expect((await run()).prefixes).toEqual(['u/b/orders/']);
    list.mockClear();
    await sweepOrderFiles(E, NOW);
    expect(list.mock.calls.map((c) => c[0]!.prefix)).toEqual(['u/c/orders/', 'u/a/orders/', 'u/b/orders/']);
    list.mockClear();
    await sweepOrderFiles(E, NOW);
    expect(list.mock.calls.map((c) => c[0]!.prefix)).toEqual(['u/a/orders/', 'u/b/orders/', 'u/c/orders/']);
    list.mockRestore();
    expect(await env.FILES.get('u/n/orders/o-n/inputs/stray.json')).not.toBeNull();
  });

  it('runs in the 03:17 run with the other new jobs', async () => {
    const result = await runRetention(E, NOW);
    for (const k of ['pruneOrderRecords', 'pruneStripeEvents', 'prunePaidSessions', 'pruneJobs', 'sweepOrderFiles']) expect(result).toHaveProperty(k, 0);
  });
});
