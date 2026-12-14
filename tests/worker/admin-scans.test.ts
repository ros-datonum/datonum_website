// Plan 4, Task 10: GET /api/admin/scans, the scans and leads list. Account rows (workflows grouped by account) and anonymous
// rows (one scan_facts row each), newest first, paged by a cursor; the marketing state is marketingState() on the account.
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import { sanitizeWorkflow } from '../../src/lib/scanner/parse';
import { SCANNER_V, scanWorkflow } from '../../src/lib/scanner/scan';
import { PRICES_V } from '../../src/lib/scanner/prices';
import { extractFeatures } from '../../src/lib/scanner/features';
import { marketingEligible, marketingState, optOut, setConsent } from '../../worker/lib/marketing';
import { env } from './env';
import { call, signIn } from './helpers';
import { admin, userIdOf, useFakes, withOrder } from './orderSetup';
import demo1 from '../fixtures/demo-1-before.json';
import threeAgents from '../fixtures/three-agents-l.json';

type Body = Record<string, any>;
useFakes();
beforeEach(() => {
  env.FEATURES = { orders: true, billing: true, n8n: false };
});

const facts = () => extractFeatures(demo1 as never, scanWorkflow(sanitizeWorkflow(demo1 as never)), {
  pricesV: PRICES_V, scannerV: SCANNER_V, sitePrices: DEFAULT_SETTINGS.prices, currency: 'USD', page: 'home', source: 'anonymous',
});
const list = async (before?: string) => {
  const a = await admin();
  const res = await call('GET', `/api/admin/scans${before ? `?before=${before}` : ''}`, undefined, a.cookie);
  expect(res.status).toBe(200);
  return (await res.json()) as { rows: Body[]; next: string | null };
};
const allRows = async () => {
  const rows: Body[] = [];
  let before: string | undefined;
  do {
    const page = await list(before);
    rows.push(...page.rows);
    before = page.next ?? undefined;
  } while (before);
  return rows;
};
const save = (cookie: string, fixture: unknown, name: string) => {
  const workflow = JSON.parse(JSON.stringify(fixture));
  workflow.id = `wf-${Math.random().toString(36).slice(2)}`;
  return call('POST', '/api/workflows', { items: [{ fileName: name, workflow }], source: 'upload' }, cookie);
};
const rowOf = async (email: string) => (await allRows()).find((r) => r.email === email)!;

describe('GET /api/admin/scans', () => {
  it('404 for a non-admin and for a signed-out caller', async () => {
    const u = await signIn();
    expect((await call('GET', '/api/admin/scans', undefined, u.cookie)).status).toBe(404);
    expect((await call('GET', '/api/admin/scans')).status).toBe(404);
  });

  it('rejects a malformed cursor', async () => {
    const a = await admin();
    expect((await call('GET', '/api/admin/scans?before=nope', undefined, a.cookie)).status).toBe(400);
  });

  it('an account with two workflows and an order: summed hotspots, both sizes, the order number, days since the first scan', async () => {
    const o = await withOrder('US', 1);
    await env.DB.prepare('update orders set paid_at = ?, status = ? where id = ?').bind(Date.now(), 'paid', o.orderId).run();
    expect((await save(o.cookie, threeAgents, 'big.json')).status).toBe(200);
    const mine = await env.DB.prepare('select size, hotspots from workflows where user_id = ? order by created_at, id').bind(o.userId).all<{ size: string; hotspots: number }>();
    const number = (await env.DB.prepare('select number from orders where id = ?').bind(o.orderId).first<{ number: number }>())!.number;
    const day = 86_400_000;
    await env.DB.prepare('update workflows set created_at = ? where user_id = ?').bind(Date.now() - 3 * day - 1000, o.userId).run();
    const row = await rowOf(o.email);
    expect(row).toMatchObject({
      kind: 'account', userId: o.userId, email: o.email, workflows: 2, hotspots: mine.results.reduce((n, w) => n + w.hotspots, 0),
      orderNumbers: [Number(number)], daysSinceFirstScan: 3, reportOpened: false, marketing: 'client', canEmail: true, lastEmailedAt: null,
    });
    expect([...row.sizes].sort()).toEqual(mine.results.map((w) => w.size).sort());
    expect(row.sizes).toHaveLength(2);
  });

  it('a pending_payment order does not count as ordered; a paid one that was refunded still does', async () => {
    const o = await withOrder('US', 1);
    expect(await rowOf(o.email)).toMatchObject({ orderNumbers: [], daysSinceFirstScan: 0 });
    const number = Number((await env.DB.prepare('select number from orders where id = ?').bind(o.orderId).first<{ number: number }>())!.number);
    await env.DB.prepare("update orders set paid_at = ?, status = 'refunded' where id = ?").bind(Date.now(), o.orderId).run();
    expect((await rowOf(o.email)).orderNumbers).toEqual([number]);
  });

  it('reportOpened follows the report_opened event; an account that objected to analytics shows null', async () => {
    const u = await signIn();
    const saved = (await (await save(u.cookie, demo1, 'a.json')).json()) as Body;
    expect((await rowOf(u.email)).reportOpened).toBe(false);
    expect((await call('POST', '/api/events', { kind: 'report_opened', workflowId: saved.saved[0].id }, u.cookie)).status).toBe(204);
    expect((await rowOf(u.email)).reportOpened).toBe(true);
    await env.DB.prepare('update users set analytics_objected = true where email = ?').bind(u.email).run();
    expect((await rowOf(u.email)).reportOpened).toBeNull();
  });

  it('anonymous rows: one per fact row, hotspots and size from the facts, no user data', async () => {
    const before = (await allRows()).filter((r) => r.kind === 'anonymous').length;
    const f = facts();
    expect((await call('POST', '/api/scans/anonymous', { facts: [f, f] })).status).toBe(204);
    const anon = (await allRows()).filter((r) => r.kind === 'anonymous');
    expect(anon).toHaveLength(before + 2);
    const newest = anon[0]!;
    expect(Object.keys(newest).sort()).toEqual(['at', 'country', 'hotspots', 'id', 'kind', 'size', 'workflows']);
    expect(newest).toMatchObject({ kind: 'anonymous', workflows: 1, hotspots: f.outcome.hotspots.length, size: f.workflow.size });
    expect(anon[0]!.id).not.toBe(anon[1]!.id);
  });

  it('cursor paging over equal timestamps has no duplicates and no gaps across the page boundary', async () => {
    const t = 4_000_000_000_000;
    try {
      await env.DB.prepare(
        `insert into scan_facts (created_at, source, features_v, scanner_v, prices_v, facts)
         select ?, 'anonymous', 1, 'x', 'x', '{"outcome":{"hotspots":[]},"workflow":{"size":"S"}}'::jsonb from generate_series(1, 120)`,
      ).bind(t).run();
      const u = await signIn();
      expect((await save(u.cookie, demo1, 'tie.json')).status).toBe(200);
      await env.DB.prepare('update workflows set created_at = ? where user_id = (select id from users where email = ?)').bind(t, u.email).run();
      const first = await list();
      expect(first.rows).toHaveLength(50);
      expect(first.next).toMatch(/^4000000000000,/);
      const rows = await allRows();
      const keys = rows.map((r) => (r.kind === 'account' ? r.userId : r.id));
      expect(new Set(keys).size).toBe(keys.length);
      const total = Number((await env.DB.prepare("select count(*) as n from scan_facts where source = 'anonymous'").first<{ n: number }>())!.n)
        + Number((await env.DB.prepare('select count(distinct user_id) as n from workflows').first<{ n: number }>())!.n);
      expect(rows).toHaveLength(total);
      const times = rows.map((r) => (r.kind === 'account' ? r.firstScanAt : r.at));
      expect(times).toEqual([...times].sort((a, b) => b - a));
    } finally {
      await env.DB.prepare("delete from scan_facts where created_at = ? and source = 'anonymous'").bind(t).run();
    }
  });
});

describe('marketing state on the row', () => {
  it('agrees with marketingState over the truth table: none, consented, client, opted_out, re-consented', async () => {
    const now = Date.now();
    const none = await signIn();
    await save(none.cookie, demo1, 'n.json');
    expect(await rowOf(none.email)).toMatchObject({ marketing: 'none', canEmail: false });

    const consented = await signIn();
    await save(consented.cookie, demo1, 'c.json');
    await setConsent(env.DB, await userIdOf(consented.email), 'v', now);
    expect(await rowOf(consented.email)).toMatchObject({ marketing: 'consented', canEmail: true });

    const paid = await withOrder('US', 1);
    await env.DB.prepare('update orders set paid_at = ?, status = ? where id = ?').bind(now, 'paid', paid.orderId).run();
    expect(await rowOf(paid.email)).toMatchObject({ marketing: 'client', canEmail: true });

    expect(await optOut(env.DB, await userIdOf(consented.email), now + 10)).toBe(true);
    expect(await rowOf(consented.email)).toMatchObject({ marketing: 'opted_out', canEmail: false });
    await optOut(env.DB, paid.userId, now + 10);
    expect(await rowOf(paid.email)).toMatchObject({ marketing: 'opted_out', canEmail: false });

    await setConsent(env.DB, await userIdOf(consented.email), 'v2', now + 20);
    expect(await rowOf(consented.email)).toMatchObject({ marketing: 'consented', canEmail: true });

    // lastEmailedAt is the account's marketing_last_sent_at
    await env.DB.prepare('update users set marketing_last_sent_at = ? where email = ?').bind(now + 30, consented.email).run();
    expect((await rowOf(consented.email)).lastEmailedAt).toBe(now + 30);

    // The same function the route uses, on the row's inputs, for every combination.
    for (const consentAt of [null, 5]) for (const optedOutAt of [null, 3, 5, 7]) for (const paidOrder of [false, true]) {
      const s = marketingState({ consentAt, optedOutAt }, paidOrder);
      expect(marketingEligible(s)).toBe(s === 'consented' || s === 'client');
    }
  });
});
