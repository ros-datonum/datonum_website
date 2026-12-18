// Schema 0002 (plan 3: orders, payment, delivery) on PGlite: it applies on top of 0001 with data in place, and its
// constraints do what the later tasks rely on (set-null links for class-B rows, one live job per dedupe key, one open
// claim per order, money as JS numbers). The same file on a real Postgres: tests/worker/pg-concurrency.test.ts.
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACTIVE_STATUSES, ORDER_STATUSES, type OrderStatus } from '../../worker/lib/orderStatus';
import { MIGRATIONS_DIR, migrate } from '../../worker/platform/migrate';
import { isUniqueViolation, openPg, type Db } from '../../worker/platform/pg';
import { tempDir } from './env';

const FIX_CODES = ['memory-window', 'tool-description-trim', 'model-downgrade', 'prompt-caching', 'batching', 'trigger-debounce', 'dedupe', 'output-cap', 'routing', 'other'];

const count = (db: Db, sql: string, ...v: unknown[]) => db.prepare(`select count(*) as n from ${sql}`).bind(...v).first<number>('n');
const fails = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as { code?: string });

/** A minimal valid order row; `over` replaces columns. */
async function insertOrder(db: Db, id: string, userId: string | null, over: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {
    id, user_id: userId, status: 'pending_payment', currency: 'USD', subtotal_minor: 69_000, net_minor: 69_000,
    tax_kind: 'not-subject', tax_rate_pct: 0, tax_minor: 0, total_minor: 69_000, billing_snapshot: { companyName: 'Acme', country: 'US' }, created_at: 1,
    ...over,
  };
  const cols = Object.keys(row);
  await db.prepare(`insert into orders (${cols.join(', ')}) values (${cols.map(() => '?').join(', ')})`).bind(...cols.map((c) => row[c])).run();
}

async function insertUser(db: Db, id: string) {
  await db.prepare('insert into users (id, email, created_at) values (?, ?, 1)').bind(id, `${id}@acme.io`).run();
}

describe('0002 on top of 0001', () => {
  it('applies after 0001 on a database that already holds data, and a second migrate() applies nothing', async () => {
    const db = openPg(new PGlite());
    // The database as the previous image left it: 0001 only, with rows in it.
    const only1 = tempDir();
    copyFileSync(join(MIGRATIONS_DIR, '0001_init.sql'), join(only1, '0001_init.sql'));
    expect(await migrate(db, only1)).toEqual(['0001_init.sql']);
    await insertUser(db, 'old');
    await db.prepare("insert into workflows (id, user_id, key, name, created_at) values ('w-old', 'old', 'k', 'n', 1)").run();
    await db.prepare("insert into funnel_events (at, user_id, workflow_id, kind) values (1, 'old', 'w-old', 'scan_done')").run();

    expect(await migrate(db)).toEqual(['0002_orders.sql', '0003_backoffice.sql', '0004_email_activity.sql']);
    expect(await migrate(db)).toEqual([]);
    expect((await db.prepare('select name from schema_migrations order by name').all<{ name: string }>()).results.map((r) => r.name)).toEqual(['0001_init.sql', '0002_orders.sql', '0003_backoffice.sql', '0004_email_activity.sql']);
    expect(await db.prepare("select name, n8n_id, n8n_changed_at, n8n_runs_per_month from workflows where id = 'w-old'").first()).toEqual({ name: 'n', n8n_id: null, n8n_changed_at: null, n8n_runs_per_month: null });
    expect(await count(db, "funnel_events where kind = 'scan_done' and order_id is null")).toBe(1);
  });

  it('creates every plan-3 table', async () => {
    const db = openPg(new PGlite());
    expect(await migrate(db)).toEqual(['0001_init.sql', '0002_orders.sql', '0003_backoffice.sql', '0004_email_activity.sql']);
    const tables = (await db.prepare("select table_name as t from information_schema.tables where table_schema = 'public' order by 1").all<{ t: string }>()).results.map((r) => r.t);
    for (const t of ['billing', 'orders', 'order_lines', 'order_events', 'order_files', 'measurements', 'claims', 'refunds', 'quotes', 'jobs', 'stripe_events', 'paid_sessions', 'n8n_connections', 'order_outcomes', 'fix_outcomes', 'housekeeping_cursors']) {
      expect(tables, t).toContain(t);
    }
  });

  it('section F tables have exactly the catalogue columns', async () => {
    const db = openPg(new PGlite());
    await migrate(db);
    const cols = async (t: string) => (await db.prepare('select column_name as c from information_schema.columns where table_name = ? order by ordinal_position').bind(t).all<{ c: string }>()).results.map((r) => r.c);
    expect(await cols('order_outcomes')).toEqual([
      'id', 'order_id', 'at', 'size_s', 'size_m', 'size_l', 'currency', 'net_minor', 'hours_spent', 'inputs_tested', 'inputs_equal', 'week_before_minor',
      'runs_before', 'weeks_after', 'saved_minor', 'guarantee_offered', 'claimed', 'refunded', 'spend_band', 'spend_provider', 'country',
    ]);
    expect(await cols('fix_outcomes')).toEqual(['id', 'order_id', 'at', 'rule_id', 'fix_code', 'applied']);
  });

  it('orders and order_lines keep list price and net amounts and have no percent column', async () => {
    const db = openPg(new PGlite());
    await migrate(db);
    const cols = async (t: string) => (await db.prepare('select column_name as c from information_schema.columns where table_name = ?').bind(t).all<{ c: string }>()).results.map((r) => r.c);
    for (const t of ['orders', 'order_lines']) expect((await cols(t)).filter((c) => c.endsWith('_pct'))).toEqual(t === 'orders' ? ['tax_rate_pct'] : []);
    expect(await cols('orders')).toEqual(expect.arrayContaining(['subtotal_minor', 'net_minor']));
    expect(await cols('order_lines')).toEqual(expect.arrayContaining(['unit_minor', 'amount_minor']));
  });
});

describe('0002 constraints', () => {
  let db: Db;
  beforeAll(async () => {
    db = openPg(new PGlite());
    await migrate(db);
  });
  beforeEach(async () => {
    await db.exec('delete from jobs; delete from order_outcomes; delete from fix_outcomes; delete from funnel_events; delete from orders; delete from quotes; delete from users');
  });

  it('order statuses: the type lists the nine in order, the active five, and the table accepts exactly those', async () => {
    expect(ORDER_STATUSES).toEqual(['pending_payment', 'paid', 'data_requested', 'in_progress', 'delivered', 'measuring', 'done', 'refunded', 'cancelled']);
    expect(ACTIVE_STATUSES).toEqual(['paid', 'data_requested', 'in_progress', 'delivered', 'measuring']);
    const active: OrderStatus[] = [...ACTIVE_STATUSES];
    expect(active.every((s) => ORDER_STATUSES.includes(s))).toBe(true);
    for (const [i, s] of ORDER_STATUSES.entries()) await insertOrder(db, `st${i}`, null, { status: s });
    expect(await count(db, 'orders')).toBe(9);
    expect((await fails(insertOrder(db, 'bad', null, { status: 'shipped' })))?.code).toBe('23514');
  });

  it('order numbers are generated from 1001 and cannot be set by hand', async () => {
    await insertOrder(db, 'n1', null);
    await insertOrder(db, 'n2', null);
    const nums = (await db.prepare("select number from orders where id in ('n1', 'n2') order by number").all<{ number: number }>()).results.map((r) => r.number);
    expect(nums[1]! - nums[0]!).toBe(1);
    expect(nums[0]!).toBeGreaterThanOrEqual(1001);
    expect(typeof nums[0]).toBe('number');
    expect(await fails(insertOrder(db, 'n3', null, { number: 5 }))).not.toBeNull();
  });

  it('orders.user_id goes to null when the user row goes; the order stays', async () => {
    await insertUser(db, 'u1');
    await insertOrder(db, 'o1', 'u1');
    await db.prepare("delete from users where id = 'u1'").run();
    expect(await db.prepare("select user_id from orders where id = 'o1'").first()).toEqual({ user_id: null });
  });

  it('order_outcomes.order_id goes to null when the order goes, and one order has at most one outcome row', async () => {
    await insertOrder(db, 'o2', null);
    await db.prepare("insert into order_outcomes (order_id, at, currency, net_minor) values ('o2', 1, 'USD', 69000)").run();
    const dup = await fails(db.prepare("insert into order_outcomes (order_id, at) values ('o2', 2)").run());
    expect(isUniqueViolation(dup)).toBe(true);
    await db.prepare("insert into fix_outcomes (order_id, at, rule_id, fix_code, applied) values ('o2', 1, 'R1', 'memory-window', true)").run();
    await db.prepare("delete from orders where id = 'o2'").run();
    expect(await db.prepare('select order_id, net_minor from order_outcomes').first()).toEqual({ order_id: null, net_minor: 69000 });
    expect(await db.prepare('select order_id, fix_code from fix_outcomes').first()).toEqual({ order_id: null, fix_code: 'memory-window' });
    // Unlinked rows do not collide with each other.
    await db.prepare('insert into order_outcomes (order_id, at) values (null, 3)').run();
    expect(await count(db, 'order_outcomes where order_id is null')).toBe(2);
  });

  it('fix codes and spend enums are the catalogue lists', async () => {
    await insertOrder(db, 'o3', null);
    for (const code of FIX_CODES) await db.prepare("insert into fix_outcomes (order_id, at, fix_code, applied) values ('o3', 1, ?, false)").bind(code).run();
    expect((await fails(db.prepare("insert into fix_outcomes (order_id, at, fix_code, applied) values ('o3', 1, 'magic', true)").run()))?.code).toBe('23514');
    for (const band of ['under_300', '300_999', '1000_2999', '3000_plus']) await db.prepare('insert into order_outcomes (at, spend_band) values (1, ?)').bind(band).run();
    expect((await fails(db.prepare("insert into order_outcomes (at, spend_band) values (1, '300')").run()))?.code).toBe('23514');
    expect((await fails(db.prepare("insert into order_outcomes (at, spend_provider) values (1, 'mistral')").run()))?.code).toBe('23514');
  });

  it('funnel_events.order_id references orders and goes to null when the order goes', async () => {
    await insertOrder(db, 'o4', null);
    await db.prepare("insert into funnel_events (at, order_id, kind, props) values (1, 'o4', 'paid', '{\"via\":\"webhook\"}')").run();
    expect((await fails(db.prepare("insert into funnel_events (at, order_id, kind) values (1, 'no-such-order', 'paid')").run()))?.code).toBe('23503');
    await db.prepare("delete from orders where id = 'o4'").run();
    expect(await db.prepare("select order_id, kind from funnel_events where kind = 'paid'").first()).toEqual({ order_id: null, kind: 'paid' });
  });

  it('money in bigint columns comes back as a JS number', async () => {
    await insertOrder(db, 'o5', null, { subtotal_minor: 429_900_000, net_minor: 429_900_000, total_minor: 429_900_000 });
    await db.prepare(
      "insert into order_lines (order_id, kind, name, size, unit_minor, amount_minor, tax_minor, guarantee_offered) values ('o5', 'custom', 'Big', 'custom', ?, ?, 0, false)",
    ).bind(429_900_000, 429_900_000).run();
    expect(await db.prepare("select amount_minor, unit_minor from order_lines where order_id = 'o5'").first()).toEqual({ amount_minor: 429_900_000, unit_minor: 429_900_000 });
    expect(await db.prepare("select total_minor from orders where id = 'o5'").first('total_minor')).toBe(429_900_000);
  });

  it('jobs: a second queued job with the same dedupe key is refused; a done one does not block it (P1)', async () => {
    const enqueue = (key: string | null, status = 'queued') =>
      db.prepare("insert into jobs (kind, payload, dedupe_key, status, run_at, created_at) values ('n8n-sync', '{}', ?, ?, 1, 1)").bind(key, status).run();
    await enqueue('n8n-sync:u1');
    expect(isUniqueViolation(await fails(enqueue('n8n-sync:u1')))).toBe(true);
    // The live dedupe index is the conflict target enqueue uses.
    const skipped = await db.prepare(
      "insert into jobs (kind, payload, dedupe_key, status, run_at, created_at) values ('n8n-sync', '{}', ?, 'queued', 1, 1) on conflict (dedupe_key) where status = 'queued' do nothing",
    ).bind('n8n-sync:u1').run();
    expect(skipped.meta.changes).toBe(0);
    await db.prepare("update jobs set status = 'done', done_at = 2 where dedupe_key = 'n8n-sync:u1'").run();
    await enqueue('n8n-sync:u1');
    await enqueue('n8n-sync:u1', 'done');
    await enqueue(null);
    await enqueue(null);
    expect(await count(db, "jobs where dedupe_key = 'n8n-sync:u1'")).toBe(3);
    expect(await db.prepare("select attempts from jobs where status = 'queued' and dedupe_key is not null").first('attempts')).toBe(0);
    expect((await fails(enqueue('x', 'running')))?.code).toBe('23514');
  });

  it('claims: a second open claim for an order is refused; closed ones do not count (P29)', async () => {
    await insertOrder(db, 'o6', null, { status: 'done' });
    const claim = (id: string, status: string) => db.prepare("insert into claims (id, order_id, at, message, status) values (?, 'o6', 1, 'm', ?)").bind(id, status).run();
    await claim('c1', 'rejected');
    await claim('c2', 'open');
    expect(isUniqueViolation(await fails(claim('c3', 'open')))).toBe(true);
    await db.prepare("update claims set status = 'refunded' where id = 'c2'").run();
    await claim('c4', 'open');
    expect(await count(db, "claims where order_id = 'o6'")).toBe(3);
  });

  it('quotes keep valid_until as a YYYY-MM-DD text and lose the user with it (QA37: deleteAccount deletes the ones never accepted)', async () => {
    await insertUser(db, 'u7');
    await db.prepare("insert into quotes (id, user_id, title, workflows, ai_nodes, amount_minor, currency, delivery_days, valid_until, created_at) values ('q1', 'u7', 'Custom', 3, 9, 250000, 'EUR', 10, '2027-01-15', 1)").run();
    expect(await db.prepare("select valid_until, amount_minor from quotes where id = 'q1'").first()).toEqual({ valid_until: '2027-01-15', amount_minor: 250000 });
    await db.prepare("delete from users where id = 'u7'").run();
    expect(await db.prepare("select user_id from quotes where id = 'q1'").first()).toEqual({ user_id: null });
    await db.prepare("delete from quotes where id = 'q1'").run();
  });

  it('billing and n8n connections go with the user; their checks hold', async () => {
    await insertUser(db, 'u8');
    const bill = (currency: string) => db.prepare("insert into billing (user_id, company_name, billing_email, country, currency, updated_at) values ('u8', 'Acme', 'ap@acme.io', 'ES', ?, 1)").bind(currency).run();
    expect((await fails(bill('JPY')))?.code).toBe('23514');
    await bill('EUR');
    await db.prepare("insert into n8n_connections (user_id, base_url, key_sealed, connected_at, last_sync) values ('u8', 'https://n8n.acme.io', 'sealed', 1, ?)").bind({ at: 1, added: 2, changed: 0, noAi: 1, failed: 0 }).run();
    expect(await db.prepare("select last_sync from n8n_connections where user_id = 'u8'").first('last_sync')).toEqual({ at: 1, added: 2, changed: 0, noAi: 1, failed: 0 });
    await db.prepare("delete from users where id = 'u8'").run();
    expect(await count(db, 'billing')).toBe(0);
    expect(await count(db, 'n8n_connections')).toBe(0);
  });

  it('billing: a business row needs a company; a private row a full name and no company or VAT fields (plan 3b)', async () => {
    await insertUser(db, 'u9');
    const bill = (cols: Record<string, unknown>) => {
      const row: Record<string, unknown> = { user_id: 'u9', billing_email: 'ana@example.com', country: 'ES', ...cols };
      const keys = Object.keys(row);
      return db.prepare(`insert into billing (${keys.join(', ')}) values (${keys.map(() => '?').join(', ')})`).bind(...keys.map((k) => row[k])).run();
    };
    const refused = async (cols: Record<string, unknown>) => expect((await fails(bill(cols)))?.code, JSON.stringify(cols)).toBe('23514');
    // A row without a kind is a business, and needs its company name.
    await refused({ company_name: null });
    await refused({ kind: 'person', company_name: 'Acme' });
    await refused({ kind: 'private', full_name: 'Ana López', company_name: 'Acme' });
    await refused({ kind: 'private', full_name: null });
    await refused({ kind: 'private', full_name: 'Ana López', vat_id: 'ESB12345678' });
    await refused({ kind: 'private', full_name: 'Ana López', vies_valid: true });
    await refused({ kind: 'private', full_name: 'Ana López', vies_request_id: 'WAPIAAAAW1234567' });
    await refused({ kind: 'private', full_name: 'Ana López', vies_checked_at: 1 });
    expect(await count(db, 'billing')).toBe(0);
    await bill({ kind: 'private', full_name: 'Ana López' });
    expect(await db.prepare("select kind, full_name, company_name, vies_request_id from billing where user_id = 'u9'").first())
      .toEqual({ kind: 'private', full_name: 'Ana López', company_name: null, vies_request_id: null });
    await db.prepare("delete from billing where user_id = 'u9'").run();
    await bill({ company_name: 'Acme', vat_id: 'ESB12345678', vies_request_id: 'WAPIAAAAW1234567' });
    expect(await db.prepare("select kind from billing where user_id = 'u9'").first('kind')).toBe('business');
    await db.prepare("delete from users where id = 'u9'").run();
  });

  it('orders carry the withdrawal columns, empty by default (plan 3b)', async () => {
    const cols = (await db.prepare("select column_name as c, data_type as t, is_nullable as n from information_schema.columns where table_name = 'orders' and column_name like 'withdra%' order by 1").all()).results;
    expect(cols).toEqual([
      { c: 'withdrawal_consent_at', t: 'bigint', n: 'YES' },
      { c: 'withdrawal_consent_version', t: 'text', n: 'YES' },
      { c: 'withdrawn_at', t: 'bigint', n: 'YES' },
    ]);
    await insertOrder(db, 'w1', null);
    expect(await db.prepare("select withdrawal_consent_at as a, withdrawal_consent_version as v, withdrawn_at as w from orders where id = 'w1'").first()).toEqual({ a: null, v: null, w: null });
  });

  it('one workflow row per n8n workflow per instance per account; rows without an n8n id do not conflict (QA3, QA41)', async () => {
    await insertUser(db, 'u10');
    await insertUser(db, 'u11');
    const A = 'https://n8n.acme.io';
    const wf = (id: string, user: string, key: string, n8nId: string | null, origin: string | null = n8nId ? A : null) =>
      db.prepare('insert into workflows (id, user_id, key, name, created_at, n8n_id, n8n_origin) values (?, ?, ?, ?, 1, ?, ?)').bind(id, user, key, 'n', n8nId, origin).run();
    await wf('w10a', 'u10', 'k1', 'n8n-1');
    expect(isUniqueViolation(await fails(wf('w10b', 'u10', 'k2', 'n8n-1')))).toBe(true);
    // The same id on another instance is another workflow.
    await wf('w10e', 'u10', 'k5', 'n8n-1', 'https://n8n.other.io');
    await wf('w11a', 'u11', 'k1', 'n8n-1');
    await wf('w10c', 'u10', 'k3', null);
    await wf('w10d', 'u10', 'k4', null);
    expect(await count(db, "workflows where user_id = 'u10'")).toBe(4);
  });

  it('an n8n execution is stored once per order (QA41)', async () => {
    await insertUser(db, 'u12');
    await insertOrder(db, 'o12', 'u12', { status: 'data_requested' });
    const file = (id: string, exec: string | null) =>
      db.prepare("insert into order_files (id, order_id, kind, name, file_key, size, created_at, n8n_execution_id) values (?, 'o12', 'input', 'f', 'k', 1, 1, ?)").bind(id, exec).run();
    await file('f1', '48211');
    expect(isUniqueViolation(await fails(file('f2', '48211')))).toBe(true);
    await file('f3', null);
    await file('f4', null);
    expect(await count(db, "order_files where order_id = 'o12'")).toBe(3);
  });

  it('order children cascade with the order; a deleted workflow leaves its order line', async () => {
    await insertUser(db, 'u9');
    await db.prepare("insert into workflows (id, user_id, key, name, created_at) values ('w9', 'u9', 'k9', 'n', 1)").run();
    await insertOrder(db, 'o9', 'u9', { status: 'paid' });
    await db.prepare("insert into order_lines (order_id, workflow_id, kind, name, size, unit_minor, amount_minor, tax_minor, guarantee_offered, spend_basis) values ('o9', 'w9', 'fix', 'n', 'M', 69000, 69000, 0, true, 'estimate')").run();
    await db.prepare("insert into order_events (order_id, at, actor, from_status, to_status) values ('o9', 1, 'stripe', 'pending_payment', 'paid')").run();
    await db.prepare("insert into order_files (id, order_id, kind, name, file_key, size, items, created_at) values ('f9', 'o9', 'input', 'in.json', 'u/u9/orders/o9/in.json', 10, 3, 1)").run();
    await db.prepare("insert into measurements (order_id, week_before_minor, runs_before, weeks, entered_at) values ('o9', 1000, 50, '[]', 1)").run();
    await db.prepare("insert into refunds (id, order_id, amount_minor, reason, created_at) values ('r9', 'o9', 69000, 'guarantee', 1)").run();
    expect(await db.prepare("select steps from refunds where id = 'r9'").first('steps')).toEqual({});
    await db.prepare("delete from workflows where id = 'w9'").run();
    expect(await db.prepare("select workflow_id from order_lines where order_id = 'o9'").first()).toEqual({ workflow_id: null });
    expect((await fails(db.prepare("insert into order_events (order_id, at, actor, to_status) values ('o9', 1, 'robot', 'paid')").run()))?.code).toBe('23514');
    await db.prepare("delete from orders where id = 'o9'").run();
    for (const t of ['order_lines', 'order_events', 'order_files', 'measurements', 'refunds']) expect(await count(db, t), t).toBe(0);
  });

  it('stripe_events and paid_sessions are keyed by the Stripe id', async () => {
    await db.prepare("insert into stripe_events (id, type, received_at, order_id) values ('evt_1', 'checkout.session.completed', 1, null)").run();
    expect(isUniqueViolation(await fails(db.prepare("insert into stripe_events (id, type, received_at) values ('evt_1', 'x', 2)").run()))).toBe(true);
    await db.prepare("insert into paid_sessions (session_id, order_id, via, at) values ('cs_1', 'o', 'return', 1)").run();
    expect(isUniqueViolation(await fails(db.prepare("insert into paid_sessions (session_id, order_id, via, at) values ('cs_1', 'o', 'webhook', 2)").run()))).toBe(true);
    expect((await fails(db.prepare("insert into paid_sessions (session_id, order_id, via, at) values ('cs_2', 'o', 'email', 2)").run()))?.code).toBe('23514');
    await db.exec('delete from stripe_events; delete from paid_sessions');
  });
});
