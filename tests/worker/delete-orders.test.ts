// Plan 3, Task 12: deleting an account that has orders (R17, P2, P34) and the analytics objection with orders (launch.md).
// Order rows and their billing snapshot stay 6 years with user_id null (tax records); files go with the user prefix and
// their rows are marked removed; section F rows lose the order link; the order's queued timers stop.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call as raw, env } from './env';
import { call, createViesStub, signIn } from './helpers';
import { admin, paidOrder, startCheckout, stripe, useFakes, withOrder, type Body } from './orderSetup';
import { openBus } from '../../worker/lib/bus';
import { testMailer } from '../../worker/lib/mailer';
import type { Env } from '../../worker/env';
import { accountDeletionStatements, claimWindowOpen, deleteAccount, hasOpenOrder } from '../../worker/lib/accounts';
import { enqueue, runDueJobs } from '../../worker/lib/jobs';
import { markPaid, transition, type OrderStatus } from '../../worker/lib/orders';
import { replaceFixes, upsertOutcome } from '../../worker/lib/outcomes';
import type { Stmt } from '../../worker/platform/pg';

const DAY = 86_400_000;

beforeEach(() => {
  useFakes();
  openBus();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const sql = <T = Body>(q: string, ...a: unknown[]) => env.DB.prepare(q).bind(...a).all<T>().then((r) => r.results);
const one = <T = Body>(q: string, ...a: unknown[]) => env.DB.prepare(q).bind(...a).first<T>();
const n = async (q: string, ...a: unknown[]) => Number((await one<{ n: number }>(`select count(*) as n from ${q}`, ...a))!.n);

async function requested() {
  const o = await paidOrder();
  expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: 'pi_1', via: 'webhook' })).toBe('paid');
  await runDueJobs(env);
  return o;
}
const move = (id: string, to: OrderStatus) => env.DB.tx((db) => transition(db, id, to, 'system'));

/** A done order that went live `liveDaysAgo` days ago, through every status (so every timer and event is there). */
async function doneOrder(liveDaysAgo: number) {
  const o = await requested();
  await move(o.orderId, 'in_progress');
  await move(o.orderId, 'delivered');
  await move(o.orderId, 'measuring');
  await move(o.orderId, 'done');
  const live = Date.now() - liveDaysAgo * DAY;
  await env.DB.prepare('update orders set delivered_at = ?, live_at = ?, done_at = ? where id = ?').bind(live - DAY, live, live + 7 * DAY, o.orderId).run();
  return o;
}

let seq = 0;
async function seedFile(o: { userId: string; orderId: string }, kind: 'input' | 'fixed' | 'report' | 'spend_proof') {
  const id = `df${++seq}x${Math.random().toString(36).slice(2, 8)}`;
  const dir = kind === 'input' ? 'inputs' : kind === 'spend_proof' ? 'spend-proof' : 'delivery';
  const key = `u/${o.userId}/orders/${o.orderId}/${dir}/${id}.${kind === 'input' || kind === 'fixed' ? 'json' : 'pdf'}`;
  await env.FILES.put(key, 'x');
  await env.DB.prepare('insert into order_files (id, order_id, kind, name, file_key, size, created_at) values (?, ?, ?, ?, ?, 1, ?)').bind(id, o.orderId, kind, `${kind}.x`, key, Date.now()).run();
  return { id, key };
}

const del = (cookie: string, body?: unknown) =>
  raw('/api/me', { method: 'DELETE', headers: { Origin: 'https://datonum.com', cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('deletion keeps tax records', () => {
  it('a done order 120+ days after live: the order stays with user_id null and its snapshot; files and their rows go; F rows lose the order (row by row); its timers stop', async () => {
    const o = await doneOrder(121);
    const files = [await seedFile(o, 'input'), await seedFile(o, 'fixed'), await seedFile(o, 'report'), await seedFile(o, 'spend_proof')];
    await upsertOutcome(env, o.orderId, { hoursSpent: 3 });
    await replaceFixes(env, o.orderId, [{ ruleId: 'reprocess', fixCode: 'dedupe', applied: true }, { ruleId: 'long-memory', fixCode: 'memory-window', applied: false }]);
    await env.DB.prepare("insert into funnel_events (kind, at, user_id, order_id, props) values ('done', ?, ?, ?, ?::jsonb)")
      .bind(Date.now(), o.userId, o.orderId, JSON.stringify({ orderId: o.orderId, quoteId: 'q-1', lines: 1 })).run();
    const before = (await one('select * from orders where id = ?', o.orderId))!;
    const funnel = (await sql<{ id: number }>('select id from funnel_events where order_id = ? order by id', o.orderId)).map((r) => r.id);
    const outcome = (await sql<{ id: number }>('select id from order_outcomes where order_id = ?', o.orderId)).map((r) => r.id);
    const fixes = (await sql<{ id: number }>('select id from fix_outcomes where order_id = ? order by id', o.orderId)).map((r) => r.id);
    expect(funnel.length).toBeGreaterThanOrEqual(2);
    expect(outcome).toHaveLength(1);
    expect(fixes).toHaveLength(2);
    const queued = await sql<{ id: number }>("select id from jobs where kind = 'order-timer' and status = 'queued' and payload->>'orderId' = ?", o.orderId);
    expect(queued.length).toBeGreaterThanOrEqual(2);
    await env.DB.prepare("insert into refunds (id, order_id, amount_minor, reason, holded_credit_note_id, created_at, finished_at) values (?, ?, 100, 'partial', 'cn_1', ?, ?)")
      .bind(`ref-${o.orderId}`, o.orderId, Date.now(), Date.now()).run();
    await env.DB.prepare("insert into claims (id, order_id, at, status) values (?, ?, ?, 'rejected')").bind(`cl-${o.orderId}`, o.orderId, Date.now()).run();

    expect((await del(o.cookie)).status).toBe(204);

    expect(await n('users where id = ?', o.userId)).toBe(0);
    const after = (await one('select * from orders where id = ?', o.orderId))!;
    expect(after.user_id).toBeNull();
    expect(after.billing_snapshot).toEqual(before.billing_snapshot);
    expect({ ...after, user_id: before.user_id }).toEqual(before);
    expect(await n('order_lines where order_id = ?', o.orderId)).toBe(1);
    expect(await n('order_events where order_id = ?', o.orderId)).toBeGreaterThan(0);
    expect(await n('refunds where order_id = ?', o.orderId)).toBe(1);
    expect(await n('claims where order_id = ?', o.orderId)).toBe(1);
    for (const f of files) {
      expect(await env.FILES.get(f.key)).toBeNull();
      expect((await one('select deleted_at from order_files where id = ?', f.id))!.deleted_at).toEqual(expect.any(Number));
    }
    expect((await env.FILES.list({ prefix: `u/${o.userId}/` })).objects).toHaveLength(0);
    for (const id of funnel) expect(await one('select user_id, order_id from funnel_events where id = ?', id)).toEqual({ user_id: null, order_id: null });
    // The order row stays (tax records), so no event keeps an id that leads to it (Task 16: the privacy page says the link goes).
    for (const id of funnel) {
      const props = (await one('select props from funnel_events where id = ?', id))!.props as Record<string, unknown>;
      expect(props).not.toHaveProperty('orderId');
      expect(props).not.toHaveProperty('quoteId');
    }
    expect((await one("select props from funnel_events where id = ? ", funnel.at(-1)))!.props).toEqual({ lines: 1 });
    for (const id of outcome) expect(await one('select order_id, hours_spent from order_outcomes where id = ?', id)).toEqual({ order_id: null, hours_spent: 3 });
    for (const id of fixes) expect((await one('select order_id from fix_outcomes where id = ?', id))!.order_id).toBeNull();
    for (const { id } of queued) expect((await one('select status from jobs where id = ?', id))!.status).toBe('cancelled');
    expect(await n('billing where user_id = ?', o.userId)).toBe(0);
  });

  it('runs the statements in the P2 order: everything that finds the user\'s orders before orders lose user_id, users last', async () => {
    const texts = accountDeletionStatements(env.DB, 'u-x', 'x@acme.io', 1).map((s) => (s as Stmt & { text: string }).text.replace(/\s+/g, ' '));
    const at = (re: RegExp) => {
      const i = texts.findIndex((t) => re.test(t));
      expect(i, String(re)).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [
      at(/^update order_outcomes set order_id = null where order_id in \(select id from orders where user_id = \$1\)/),
      at(/^update fix_outcomes set order_id = null where order_id in \(select id from orders where user_id = \$1\)/),
      at(/^update jobs set status = 'cancelled' where status = 'queued' and kind = 'order-timer' and payload->>'orderId' in \(select id from orders where user_id = \$1\)/),
      at(/^update order_files set deleted_at = \$1 where order_id in \(select id from orders where user_id = \$2\) and deleted_at is null/),
      at(/^update orders set user_id = null where user_id = \$1/),
      at(/^delete from n8n_connections/),
      at(/^delete from billing/),
      // Ruling QB1: the account's VIES re-checks, after the billing row (whose lock a re-check holds to queue the next).
      at(/^delete from jobs where kind = 'vies-check' and dedupe_key like \$1 escape/),
      at(/^delete from quotes where .*accepted_order_id is null/),
      at(/^update quotes set user_id = null where .*accepted_order_id is not null/),
      at(/^update scan_facts/),
      at(/^update funnel_events/),
      at(/^delete from sessions/),
      at(/^delete from users/),
    ];
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, texts.length - 1]);
    // Only the statements before `update orders` may look the orders up by user.
    for (const t of texts.slice(5)) expect(t).not.toMatch(/from orders where user_id/);

    // deleteAccount runs exactly these, in one transaction.
    const o = await doneOrder(130);
    const batch = vi.spyOn(env.DB, 'batch');
    expect(await deleteAccount(env, o.userId)).toBe(true);
    expect(batch).not.toHaveBeenCalled();
    expect(await n('users where id = ?', o.userId)).toBe(0);
  });

  it('QA37: an accepted quote stays with the kept order, without the user; quotes never accepted go', async () => {
    const o = await doneOrder(150);
    const q = (id: string, accepted: string | null) =>
      env.DB.prepare("insert into quotes (id, user_id, title, amount_minor, currency, valid_until, created_at, accepted_order_id) values (?, ?, 'Custom', 250000, 'USD', '2027-01-15', ?, ?)")
        .bind(id, o.userId, Date.now(), accepted).run();
    await q(`qa-${o.orderId}`, o.orderId);
    await q(`qn-${o.orderId}`, null);
    await env.DB.prepare('update orders set quote_id = ? where id = ?').bind(`qa-${o.orderId}`, o.orderId).run();
    expect((await del(o.cookie)).status).toBe(204);
    expect(await one('select user_id, accepted_order_id, amount_minor from quotes where id = ?', `qa-${o.orderId}`)).toEqual({ user_id: null, accepted_order_id: o.orderId, amount_minor: 250000 });
    expect(await n('quotes where id = ?', `qn-${o.orderId}`)).toBe(0);
    expect((await one('select quote_id from orders where id = ?', o.orderId))!.quote_id).toBe(`qa-${o.orderId}`);
  });

  it('a pending_payment order does not block deletion; its unpaid timer keeps running so the unpaid order still goes at day 30', async () => {
    const o = await withOrder();
    expect((await del(o.cookie)).status).toBe(204);
    expect((await one('select user_id, status from orders where id = ?', o.orderId))).toEqual({ user_id: null, status: 'pending_payment' });
    expect((await one('select status from jobs where dedupe_key = ?', `unpaid:${o.orderId}`))!.status).toBe('queued');
  });
});

describe('R17: deletion refused while an order is active; the claim window needs forfeitClaim', () => {
  it('an account with an active order → 409 active_order and nothing deleted', async () => {
    const o = await requested();
    const file = await seedFile(o, 'input');
    for (const st of ['data_requested', 'in_progress', 'delivered', 'measuring', 'paid'] as const) {
      await env.DB.prepare('update orders set status = ? where id = ?').bind(st, o.orderId).run();
      expect(await hasOpenOrder(env, o.userId)).toBe(true);
      const res = await del(o.cookie, { forfeitClaim: true });
      expect(res.status, st).toBe(409);
      expect(((await res.json()) as Body).error).toBe('active_order');
    }
    expect(await n('users where id = ?', o.userId)).toBe(1);
    expect((await one('select user_id from orders where id = ?', o.orderId))!.user_id).toBe(o.userId);
    expect(await env.FILES.get(file.key)).not.toBeNull();
    expect((await call('GET', '/api/me', undefined, o.cookie)).status).toBe(200);
  });

  it('a done order inside the claim window → 409 claim_window_open without forfeitClaim; deleted with it', async () => {
    const o = await doneOrder(100);
    expect(await hasOpenOrder(env, o.userId)).toBe(false);
    expect(await claimWindowOpen(env, o.userId, Date.now())).toBe(true);
    for (const body of [undefined, {}, { forfeitClaim: false }, { forfeitClaim: 'yes' }]) {
      const res = await del(o.cookie, body);
      expect(res.status).toBe(409);
      expect(((await res.json()) as Body).error).toBe('claim_window_open');
    }
    expect(await n('users where id = ?', o.userId)).toBe(1);
    expect((await del(o.cookie, { forfeitClaim: true })).status).toBe(204);
    expect(await n('users where id = ?', o.userId)).toBe(0);
    expect((await one('select user_id from orders where id = ?', o.orderId))!.user_id).toBeNull();
  });

  it('the claim window is 120 days after going live; refunded, cancelled and unpaid orders never block', async () => {
    const o = await doneOrder(119);
    expect(await claimWindowOpen(env, o.userId, Date.now())).toBe(true);
    expect(await claimWindowOpen(env, o.userId, Date.now() + 2 * DAY)).toBe(false);
    await move(o.orderId, 'refunded');
    expect(await hasOpenOrder(env, o.userId)).toBe(false);
    expect(await claimWindowOpen(env, o.userId, Date.now())).toBe(false);
    const c = await requested();
    await move(c.orderId, 'cancelled');
    expect(await hasOpenOrder(env, c.userId)).toBe(false);
    const p = await withOrder();
    expect(await hasOpenOrder(env, p.userId)).toBe(false);
    expect(await claimWindowOpen(env, p.userId, Date.now())).toBe(false);
  });
});

describe('plan 4: the claim window is each order\'s own period + 30 days', () => {
  it('a 120-day order live 130 days ago still blocks; a 90-day order live 130 days ago does not', async () => {
    const ninety = await doneOrder(130);
    const long = await doneOrder(130);
    await env.DB.prepare('update orders set guarantee_days = 120 where id = ?').bind(long.orderId).run();
    expect(await claimWindowOpen(env, ninety.userId, Date.now())).toBe(false);
    expect(await claimWindowOpen(env, long.userId, Date.now())).toBe(true);
    // ...until day 150.
    expect(await claimWindowOpen(env, long.userId, Date.now() + 20 * DAY - 60_000)).toBe(true);
    expect(await claimWindowOpen(env, long.userId, Date.now() + 21 * DAY)).toBe(false);
  });
});

describe('QA37: the deletion race with a payment', () => {
  it('the R17 checks run again under the order lock: an order that became active after the first check stops the deletion', async () => {
    const o = await requested();
    // Every kind of file the account holds, all of which a refused deletion must keep (QA38).
    const workflowKey = `u/${o.userId}/workflows/w-keep.json`;
    await env.FILES.put(workflowKey, '{}');
    const kept = [await seedFile(o, 'input'), await seedFile(o, 'fixed'), await seedFile(o, 'spend_proof')];
    // The first check sees no active order, as if the payment had not committed yet; the check inside the transaction sees it.
    let first = true;
    const racing = { ...env, DB: {
      prepare: (q: string) => {
        if (first && q.includes('status in (')) {
          first = false;
          return { bind: () => ({ first: async () => null }) };
        }
        return env.DB.prepare(q);
      },
      tx: <T>(fn: (db: typeof env.DB) => Promise<T>) => env.DB.tx(fn),
    } } as unknown as Env;
    await expect(deleteAccount(racing, o.userId)).rejects.toMatchObject({ status: 409, code: 'active_order' });
    expect(first).toBe(false);
    expect(await n('users where id = ?', o.userId)).toBe(1);
    expect((await one('select user_id from orders where id = ?', o.orderId))!.user_id).toBe(o.userId);
    expect(await n('sessions where user_id = ?', o.userId)).toBeGreaterThan(0);
    expect(await env.FILES.get(workflowKey)).not.toBeNull();
    for (const f of kept) {
      expect(await env.FILES.get(f.key)).not.toBeNull();
      expect((await one('select deleted_at from order_files where id = ?', f.id))!.deleted_at).toBeNull();
    }
    expect(await n("jobs where kind = 'account-files' and payload->>'userId' = ?", o.userId)).toBe(0);
    // Called directly, without the route, the same checks hold.
    await expect(deleteAccount(env, o.userId)).rejects.toMatchObject({ code: 'active_order' });
    const d = await doneOrder(60);
    await expect(deleteAccount(env, d.userId)).rejects.toMatchObject({ code: 'claim_window_open' });
    expect(await deleteAccount(env, d.userId, { forfeitClaim: true })).toBe(true);
  });

  it('a payment that lands after the account was deleted still marks the order paid and tells the admin to refund it; the client gets nothing', async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    stripe.pay(sid);
    expect((await del(o.cookie)).status).toBe(204);
    expect((await one('select user_id, status from orders where id = ?', o.orderId))).toEqual({ user_id: null, status: 'pending_payment' });
    testMailer.reset();
    expect(await markPaid(env, { orderId: o.orderId, sessionId: sid, paymentIntent: 'pi_late', via: 'webhook' })).toBe('paid');
    expect((await one('select user_id, status, paid_at from orders where id = ?', o.orderId))).toMatchObject({ user_id: null, status: 'data_requested', paid_at: expect.any(Number) });
    expect(await n("jobs where kind = 'email' and dedupe_key = ?", `email:paid-after-deletion:${o.orderId}`)).toBe(1);
    await runDueJobs(env);
    const num = Number((await one<{ number: number }>('select number from orders where id = ?', o.orderId))!.number);
    const alert = testMailer.sent.filter((m) => m.to === 'hello@datonum.com' && m.subject === `Refund order #${num}: account deleted before payment`);
    expect(alert).toHaveLength(1);
    expect(alert[0]!.text).toContain(`Account deleted before the payment landed: refund order #${num}.`);
    expect(testMailer.sent.filter((m) => m.to === o.email)).toHaveLength(0);
    expect(testMailer.sent.filter((m) => m.to === 'ap@acme.example')).toHaveLength(0);
    // QA38: no funnel row links to the orphaned order, by column or by props.
    expect(await n('funnel_events where order_id = ?', o.orderId)).toBe(0);
    // (Events from before the deletion keep their de-identified props, as for any deleted account; the new one has none.)
    expect(await n("funnel_events where kind = 'paid' and props->>'orderId' = ?", o.orderId)).toBe(0);
    const paid = await sql<{ props: Body }>("select props from funnel_events where kind = 'paid' and user_id is null and order_id is null and props->>'via' = 'webhook' order by id desc limit 1");
    expect(paid[0]!.props).toMatchObject({ lines: 1, currency: 'USD', via: 'webhook' });
    expect(paid[0]!.props).not.toHaveProperty('orderId');
  });

  it('a normal payment queues no such alert', async () => {
    const o = await requested();
    expect(await n("jobs where dedupe_key = ?", `email:paid-after-deletion:${o.orderId}`)).toBe(0);
  });
});

describe('QA38: account files go after commit, through the account-files job', () => {
  it('a successful deletion whose first file removal fails still removes the prefix through the job', async () => {
    const o = await doneOrder(200);
    const files = [await seedFile(o, 'input'), await seedFile(o, 'fixed'), await seedFile(o, 'spend_proof')];
    await env.FILES.put(`u/${o.userId}/workflows/w.json`, '{}');
    const before = (await env.FILES.list({ prefix: `u/${o.userId}/` })).objects.length;
    expect(before).toBeGreaterThanOrEqual(4);
    const broken = Object.assign(Object.create(env.FILES) as typeof env.FILES, { list: async () => { throw new Error('disk gone'); } });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await deleteAccount({ ...env, FILES: broken }, o.userId)).toBe(true);
    quiet.mockRestore();
    expect(await n('users where id = ?', o.userId)).toBe(0);
    for (const f of files) expect((await one('select deleted_at from order_files where id = ?', f.id))!.deleted_at).toEqual(expect.any(Number));
    expect((await env.FILES.list({ prefix: `u/${o.userId}/` })).objects.length).toBe(before);
    expect(await one("select status, payload from jobs where kind = 'account-files' and dedupe_key = ?", `account-files:${o.userId}`)).toEqual({ status: 'queued', payload: { userId: o.userId } });
    await runDueJobs(env);
    expect((await env.FILES.list({ prefix: `u/${o.userId}/` })).objects).toHaveLength(0);
    expect((await one("select status from jobs where dedupe_key = ?", `account-files:${o.userId}`))!.status).toBe('done');
  });

  it('the job does nothing while the user exists', async () => {
    const o = await doneOrder(200);
    const f = await seedFile(o, 'fixed');
    await env.DB.tx((db) => enqueue(db, 'account-files', { userId: o.userId }, { dedupeKey: `account-files:${o.userId}` }));
    await runDueJobs(env);
    expect(await env.FILES.get(f.key)).not.toBeNull();
    expect((await one("select status from jobs where dedupe_key = ?", `account-files:${o.userId}`))!.status).toBe('done');
  });
});

describe('QA38: an open claim keeps the claim window open', () => {
  it('past day 120, an open claim still needs forfeitClaim', async () => {
    const o = await doneOrder(200);
    expect(await claimWindowOpen(env, o.userId, Date.now())).toBe(false);
    await env.DB.prepare("insert into claims (id, order_id, at, status) values (?, ?, ?, 'open')").bind(`cl-open-${o.orderId}`, o.orderId, Date.now() - 90 * DAY).run();
    expect(await claimWindowOpen(env, o.userId, Date.now())).toBe(true);
    const res = await del(o.cookie);
    expect(res.status).toBe(409);
    expect(((await res.json()) as Body).error).toBe('claim_window_open');
    expect((await del(o.cookie, { forfeitClaim: true })).status).toBe(204);
  });
});

describe('objection unlinks outcomes (docs/launch.md "Analytics objection")', () => {
  const launch = readFileSync(join(__dirname, '..', '..', 'docs', 'launch.md'), 'utf8');
  const section = launch.slice(launch.indexOf('## Analytics objection'));
  const block = /```sql\n([\s\S]*?)```/.exec(section.slice(0, section.indexOf('\n## ', 5)))![1]!;

  it('the SQL names no use_case', () => {
    expect(block).not.toMatch(/use_case/i);
    expect(block).toMatch(/order_outcomes/);
    expect(block).toMatch(/fix_outcomes/);
  });

  it('run on a test database it nulls order_id on funnel_events, order_outcomes and fix_outcomes for that account\'s orders only; later admin entries write no outcome row', async () => {
    const o = await requested();
    const other = await requested();
    for (const x of [o, other]) {
      await upsertOutcome(env, x.orderId, { hoursSpent: 2 });
      await replaceFixes(env, x.orderId, [{ ruleId: 'reprocess', fixCode: 'dedupe', applied: true }]);
    }
    // An event linked to the order only (no user on it) goes too.
    await env.DB.prepare("insert into funnel_events (kind, at, order_id, props) values ('done', ?, ?, '{}')").bind(Date.now(), o.orderId).run();
    // The ids in props lead to the order (and its billing snapshot) too: they go with the links.
    const quoteEvent = (await env.DB.prepare("insert into funnel_events (kind, at, user_id, order_id, props) values ('custom_quote_accepted', ?, ?, ?, ?::jsonb) returning id")
      .bind(Date.now(), o.userId, o.orderId, JSON.stringify({ quoteId: 'q-1', orderId: o.orderId, netMinor: 900 })).first<{ id: number }>())!;
    expect(await n('funnel_events where order_id = ?', o.orderId)).toBeGreaterThanOrEqual(2);

    await env.DB.exec(block.replaceAll('person@example.com', o.email));

    expect(await n('funnel_events where order_id = ?', o.orderId)).toBe(0);
    expect(await n("funnel_events where props->>'orderId' = ?", o.orderId)).toBe(0);
    expect((await one('select props from funnel_events where id = ?', quoteEvent.id))!.props).toEqual({ netMinor: 900 });
    expect(await n('order_outcomes where order_id = ?', o.orderId)).toBe(0);
    expect(await n('fix_outcomes where order_id = ?', o.orderId)).toBe(0);
    expect(await n('order_outcomes where order_id is null and hours_spent = 2')).toBeGreaterThanOrEqual(1);
    expect(await n('funnel_events where order_id = ?', other.orderId)).toBeGreaterThan(0);
    expect(await n('order_outcomes where order_id = ?', other.orderId)).toBe(1);
    expect(await n('fix_outcomes where order_id = ?', other.orderId)).toBe(1);
    expect((await one('select analytics_objected from users where id = ?', o.userId))!.analytics_objected).toBe(true);
    // Service data is untouched.
    expect((await one('select user_id, status from orders where id = ?', o.orderId))).toEqual({ user_id: o.userId, status: 'data_requested' });

    const a = await admin();
    expect((await call('POST', `/api/admin/orders/${o.orderId}/hours`, { hours: 5 }, a.cookie)).status).toBe(200);
    expect((await call('POST', `/api/admin/orders/${o.orderId}/fixes`, { fixes: [{ ruleId: 'reprocess', fixCode: 'dedupe', applied: true }] }, a.cookie)).status).toBe(200);
    expect(await n('order_outcomes where order_id = ?', o.orderId)).toBe(0);
    expect(await n('fix_outcomes where order_id = ?', o.orderId)).toBe(0);
  });
});

describe('cancelled timers do not come back', () => {
  it('a timer enqueued for a deleted account\'s order is cancelled with the account and never runs', async () => {
    const o = await doneOrder(200);
    await env.DB.tx((db) => enqueue(db, 'order-timer', { action: 'delete-inputs', orderId: o.orderId }, { runAt: Date.now() + DAY, dedupeKey: `test:${o.orderId}` }));
    expect((await del(o.cookie)).status).toBe(204);
    expect((await one('select status from jobs where dedupe_key = ?', `test:${o.orderId}`))!.status).toBe('cancelled');
  });
});

describe('Ruling QB1: VIES re-check jobs go with the account', () => {
  it('deletion removes the account\'s vies-check jobs, queued or ended, and no other account\'s', async () => {
    const vies = createViesStub();
    vies.answer = 'down';
    env.OUTBOUND = vies.outbound;
    const billing = { companyName: 'Acme GmbH', vatId: 'DE123456789', billingEmail: 'ap@acme.example', country: 'DE', addressLine1: 'Hauptstr. 1', city: 'Berlin', postcode: '10115' };
    const a = await signIn();
    const b = await signIn();
    expect((await call('PUT', '/api/billing', billing, a.cookie)).status).toBe(200);
    expect((await call('PUT', '/api/billing', { ...billing, city: 'Hamburg' }, a.cookie)).status).toBe(200);
    expect((await call('PUT', '/api/billing', billing, b.cookie)).status).toBe(200);
    const idOf = async (email: string) => (await one<{ id: string }>('select id from users where email = ?', email))!.id;
    const [ua, ub] = [await idOf(a.email), await idOf(b.email)];
    // One queued and one cancelled job for a, one queued for b.
    expect(await n("jobs where kind = 'vies-check' and dedupe_key like ?", `vies:${ua}:%`)).toBe(2);
    expect((await del(a.cookie)).status).toBe(204);
    expect(await n("jobs where kind = 'vies-check' and dedupe_key like ?", `vies:${ua}:%`)).toBe(0);
    expect(await n("jobs where kind = 'vies-check' and dedupe_key like ?", `vies:${ub}:%`)).toBe(1);
  });
});
