// Plan 3, Task 15: the n8n API connection (worker/routes/n8n.ts, worker/lib/n8n.ts). Every outbound call goes through
// guardedGet (Task 14); here guardedGet is replaced by a fake n8n that still runs the real URL parse first, so a URL the
// guard refuses never reaches the fake. The guarded client itself is covered by n8n-guard.test.ts (P36).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  type Wf = Record<string, unknown>;
  type Exec = { id: string; startedAt: string; data?: unknown };
  const state = {
    key: 'n8n_api_test_key_0123456789',
    workflows: new Map<string, Wf>(),
    executions: new Map<string, Exec[]>(),
    calls: [] as { base: string; path: string }[],
    /** Throws this guard reason for a path matching `failOn` (a failure halfway through a sync). */
    failOn: null as null | { match: RegExp; reason: string; status?: number },
    privateHosts: new Set(['private.acme.io']),
    /** A second n8n instance (host n8n.other.io), for workflow ids that collide across instances (QA41). */
    other: { workflows: new Map<string, Wf>(), executions: new Map<string, Exec[]>() },
    /** Runs after a call is recorded and before it is answered (a disconnect or a reconnect in the middle of a sync). */
    onCall: null as null | ((path: string) => Promise<void>),
    /** Each answer waits this long (the from-n8n time bound). */
    delayMs: 0,
    reset() {
      this.workflows.clear();
      this.executions.clear();
      this.other.workflows.clear();
      this.other.executions.clear();
      this.calls.length = 0;
      this.failOn = null;
      this.onCall = null;
      this.delayMs = 0;
    },
  };
  return state;
});

vi.mock('../../worker/lib/n8nGuard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../worker/lib/n8nGuard')>();
  const page = <T,>(all: T[], url: URL, max: number) => {
    const limit = Math.min(Number(url.searchParams.get('limit') ?? '100'), max);
    const at = Number(url.searchParams.get('cursor') ?? '0');
    const data = all.slice(at, at + limit);
    return { data, nextCursor: at + limit < all.length ? String(at + limit) : null };
  };
  const guardedGet = vi.fn(async (_env: unknown, baseUrl: string, path: string, apiKey: string) => {
    const u = actual.parseN8nUrl(baseUrl);
    if (!u.ok) throw new actual.N8nGuardError(u.reason);
    if (fake.privateHosts.has(u.host)) throw new actual.N8nGuardError('private-address');
    fake.calls.push({ base: baseUrl, path });
    const st = u.host === 'n8n.other.io' ? fake.other : fake;
    if (fake.onCall) await fake.onCall(path);
    if (fake.delayMs) await new Promise((r) => setTimeout(r, fake.delayMs));
    if (apiKey !== fake.key) throw new actual.N8nGuardError('bad-response', { status: 401 });
    if (fake.failOn && fake.failOn.match.test(path)) throw new actual.N8nGuardError(fake.failOn.reason as never, fake.failOn.status ? { status: fake.failOn.status } : {});
    const url = new URL(`https://x${path}`);
    let m: RegExpExecArray | null;
    if (url.pathname === '/api/v1/workflows') {
      const all = [...st.workflows.values()];
      return page(all, url, 250);
    }
    if ((m = /^\/api\/v1\/workflows\/([^/]+)$/.exec(url.pathname))) {
      const wf = st.workflows.get(decodeURIComponent(m[1]!));
      if (!wf) throw new actual.N8nGuardError('bad-response', { status: 404 });
      return wf;
    }
    if (url.pathname === '/api/v1/executions') {
      const wid = url.searchParams.get('workflowId')!;
      const list = (st.executions.get(wid) ?? []).map((e) => ({ id: e.id, workflowId: wid, startedAt: e.startedAt, finished: true, mode: 'trigger', status: 'success' }));
      return page(list, url, 250);
    }
    if ((m = /^\/api\/v1\/executions\/([^/]+)$/.exec(url.pathname))) {
      const id = decodeURIComponent(m[1]!);
      for (const [wid, list] of st.executions) {
        const e = list.find((x) => x.id === id);
        if (e) return { id: e.id, workflowId: wid, startedAt: e.startedAt, finished: true, mode: 'trigger', status: 'success', data: e.data ?? null };
      }
      throw new actual.N8nGuardError('bad-response', { status: 404 });
    }
    throw new actual.N8nGuardError('bad-response', { status: 404 });
  });
  return { ...actual, guardedGet };
});

import { call as raw, callWith, env, ORIGIN } from './env';
import { call, signIn } from './helpers';
import { account, startCheckout, stripe, useFakes, userIdOf, withOrder, type Body } from './orderSetup';
import { guardedGet } from '../../worker/lib/n8nGuard';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { runDueJobs } from '../../worker/lib/jobs';
import { markPaid, transition } from '../../worker/lib/orders';
import { hmacHex, reserveKeySlot } from '../../worker/lib/codes';
import { PICK_DEADLINE_MS } from '../../worker/routes/n8n';
import { MAX_RUNS_COUNTED, openKey, sealKey } from '../../worker/lib/n8n';
import { GUARD_COPY, KEY_REFUSED, n8nErrorText } from '../../src/lib/n8nView';

const SECRET = 'c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LTMyYg==';
const URL_OK = 'https://n8n.acme.io';
const DAY = 86_400_000;
const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', `${name}.json`), 'utf8')) as Record<string, any>;

/** Puts a workflow on the fake n8n under `id` (the n8n id). */
function n8nWorkflow(id: string, fixtureName: string, name = `wf ${id}`) {
  const wf = { ...fixture(fixtureName), id, name, active: true, settings: {}, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' };
  fake.workflows.set(id, wf);
  return wf;
}
/** `n` executions of n8n workflow `wid`, newest first, all within the last 30 days (plus `old` ones older than that). */
function executions(wid: string, n: number, old = 0, data?: (i: number) => unknown) {
  const now = Date.now();
  const list = [];
  for (let i = 0; i < n; i++) list.push({ id: `${wid}-${100000 + n + old - i}`, startedAt: new Date(now - 60_000 - Math.floor((i * 29 * DAY) / Math.max(n, 1))).toISOString(), data: data?.(i) });
  for (let i = 0; i < old; i++) list.push({ id: `${wid}-${100000 + old - i}`, startedAt: new Date(now - 31 * DAY - i * 60_000).toISOString() });
  fake.executions.set(wid, list);
  return list;
}

const connect = (cookie: string, body: Record<string, unknown> = { url: URL_OK, apiKey: fake.key }) => call('PUT', '/api/n8n', body, cookie);
const state = async (cookie: string) => (await (await call('GET', '/api/n8n', undefined, cookie)).json()) as Body;
const conn = (userId: string) => env.DB.prepare('select * from n8n_connections where user_id = ?').bind(userId).first<Body>();
const wfRows = (userId: string) => env.DB.prepare("select * from workflows where user_id = ? order by created_at, id").bind(userId).all<Body>().then((r) => r.results);

/** Captures the user's stream events. */
function listen(userId: string): { events: LiveEvent[]; stop: () => void } {
  const events: LiveEvent[] = [];
  const stop = subscribe({ userId, sessionHash: 'test', isAdmin: false }, (e) => events.push(e));
  return { events, stop };
}

async function connected(fixtures: [string, string][] = [['wf-a', 'demo-1-before'], ['wf-b', 'demo-2-before'], ['wf-c', 'sub-workflow']]) {
  const s = await signIn();
  const userId = await userIdOf(s.email);
  for (const [id, f] of fixtures) n8nWorkflow(id, f);
  const res = await connect(s.cookie);
  expect(res.status).toBe(200);
  return { ...s, userId };
}

beforeEach(() => {
  useFakes();
  openBus();
  fake.reset();
  env.N8N_KEY_SECRET = SECRET;
  vi.mocked(guardedGet).mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  // Nothing queued by one test runs in the next.
  await env.DB.prepare("update jobs set status = 'cancelled' where status = 'queued'").run();
});

describe('sealing the key', () => {
  it('seals with AES-256-GCM, a fresh IV per write, never the plaintext; opens back', () => {
    const a = sealKey(SECRET, 'n8n_plain_key');
    const b = sealKey(SECRET, 'n8n_plain_key');
    expect(a).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('n8n_plain_key');
    expect(a.split('.')[1]).not.toBe(b.split('.')[1]);
    expect(openKey(SECRET, a)).toBe('n8n_plain_key');
    expect(openKey(SECRET, b)).toBe('n8n_plain_key');
  });

  it('fails closed with another secret or a changed value', () => {
    const a = sealKey(SECRET, 'n8n_plain_key');
    expect(() => openKey('another-secret', a)).toThrow();
    const parts = a.split('.');
    parts[2] = parts[2]!.slice(0, -2) + (parts[2]!.endsWith('A') ? 'BA' : 'AA');
    expect(() => openKey(SECRET, parts.join('.'))).toThrow();
    expect(() => openKey(SECRET, 'v2.x.y.z')).toThrow();
  });
});

describe('PUT /api/n8n (connect)', () => {
  it('tests the key once, stores it sealed, never returns it, and queues the first sync', async () => {
    const errors = vi.spyOn(console, 'error');
    const logs = vi.spyOn(console, 'log');
    const s = await connected();
    expect(fake.calls[0]).toEqual({ base: URL_OK, path: '/api/v1/workflows?limit=1' });
    const row = (await conn(s.userId))!;
    expect(row.base_url).toBe(URL_OK);
    expect(row.key_sealed).not.toContain(fake.key);
    expect(openKey(SECRET, row.key_sealed)).toBe(fake.key);
    const got = await state(s.cookie);
    expect(got).toMatchObject({ connected: true, url: URL_OK, syncing: true, pendingDisconnect: false, lastSync: null });
    expect(JSON.stringify(got)).not.toContain(fake.key);
    expect(JSON.stringify(got)).not.toContain(row.key_sealed);
    const jobs = (await env.DB.prepare("select payload, dedupe_key as k from jobs where kind = 'n8n-sync' and status = 'queued'").all<Body>()).results;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.k).toMatch(new RegExp(`^n8n-sync:${s.userId}:\\d+$`));
    expect(JSON.stringify(jobs[0]!.payload)).not.toContain(fake.key);
    await runDueJobs(env);
    for (const c of [...errors.mock.calls, ...logs.mock.calls]) expect(JSON.stringify(c)).not.toContain(fake.key);
  });

  it('a wrong API key → 400 n8n_key, "We couldn’t read your workflows with this key", nothing stored', async () => {
    const s = await signIn();
    const res = await connect(s.cookie, { url: URL_OK, apiKey: 'wrong-key' });
    expect(res.status).toBe(400);
    const b = (await res.json()) as Body;
    expect(b.error).toBe('n8n_key');
    expect(n8nErrorText(b.error, b.reason)).toBe(KEY_REFUSED);
    expect(KEY_REFUSED).toBe('We couldn’t read your workflows with this key.');
    expect(await conn(await userIdOf(s.email))).toBeNull();
  });

  it.each([
    ['http://n8n.acme.io', 'not-https'],
    ['https://n8n.acme.io:8443', 'port'],
    ['https://user:pw@n8n.acme.io', 'userinfo'],
    ['https://10.0.0.5', 'ip-literal'],
    ['https://[::1]', 'ip-literal'],
    ['https://localhost', 'private-host'],
    ['https://foo.internal', 'private-host'],
    ['https://lab.datonum.com', 'private-host'],
    ['not a url', 'bad-url'],
  ])('a URL the guard refuses (%s) → 400 %s, mapped to the page copy, no outbound call', async (url, reason) => {
    const s = await signIn();
    const res = await connect(s.cookie, { url, apiKey: fake.key });
    expect(res.status).toBe(400);
    const b = (await res.json()) as Body;
    expect(b).toEqual({ error: 'bad_n8n_url', reason });
    expect(n8nErrorText(b.error, b.reason)).toBe(GUARD_COPY[reason]);
    expect(guardedGet).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(0);
  });

  it('a host that resolves to a private address → 400 private-address, nothing stored', async () => {
    const s = await signIn();
    const res = await connect(s.cookie, { url: 'https://private.acme.io', apiKey: fake.key });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'bad_n8n_url', reason: 'private-address' });
    expect(fake.calls).toHaveLength(0);
    expect(await conn(await userIdOf(s.email))).toBeNull();
  });

  it('n8n not answering as expected → 502 n8n_unreachable with the reason', async () => {
    const s = await signIn();
    fake.failOn = { match: /workflows/, reason: 'timeout' };
    const res = await connect(s.cookie);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'n8n_unreachable', reason: 'timeout' });
  });

  it('bad bodies → 400', async () => {
    const s = await signIn();
    for (const body of [{}, { url: URL_OK }, { url: URL_OK, apiKey: '' }, { url: 5, apiKey: 'x' }, { url: URL_OK, apiKey: 'x'.repeat(5000) }]) {
      expect((await connect(s.cookie, body)).status).toBe(400);
    }
  });

  it('the 11th connect in an hour → 429; connect and sync share the limit', async () => {
    const s = await signIn();
    for (const [id, f] of [['wf-a', 'demo-1-before']] as const) n8nWorkflow(id, f);
    for (let i = 0; i < 9; i++) expect((await connect(s.cookie)).status).toBe(200);
    await runDueJobs(env);
    expect((await call('POST', '/api/n8n/sync', {}, s.cookie)).status).toBe(202);
    const res = await connect(s.cookie);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBeTruthy();
    expect((await res.json()) as Body).toMatchObject({ error: 'too_many' });
    await runDueJobs(env);
    expect((await call('POST', '/api/n8n/sync', {}, s.cookie)).status).toBe(429);
  });

  it('signed out → 401; with n8n off → 404', async () => {
    expect((await call('GET', '/api/n8n')).status).toBe(401);
    const s = await signIn();
    env.FEATURES = { orders: true, billing: true, n8n: false };
    for (const [m, p] of [['GET', '/api/n8n'], ['PUT', '/api/n8n'], ['POST', '/api/n8n/sync'], ['DELETE', '/api/n8n'], ['GET', '/api/n8n/executions?workflowId=x'], ['POST', '/api/orders/x/inputs/from-n8n'], ['POST', '/api/orders/x/inputs/from-n8n/check']] as const) {
      expect((await call(m, p, m === 'PUT' || m === 'POST' ? {} : undefined, s.cookie)).status, `${m} ${p}`).toBe(404);
    }
  });
});

describe('N8N_KEY_SECRET', () => {
  it('missing: the n8n routes answer 503 unavailable and the server keeps running', async () => {
    const s = await signIn();
    env.N8N_KEY_SECRET = '';
    for (const [m, p] of [['GET', '/api/n8n'], ['PUT', '/api/n8n'], ['POST', '/api/n8n/sync'], ['GET', '/api/n8n/executions?workflowId=x'], ['POST', '/api/orders/x/inputs/from-n8n'], ['POST', '/api/orders/x/inputs/from-n8n/check']] as const) {
      const res = await call(m, p, m === 'PUT' ? { url: URL_OK, apiKey: fake.key } : m === 'POST' ? {} : undefined, s.cookie);
      expect(res.status, `${m} ${p}`).toBe(503);
      expect(await res.json()).toEqual({ error: 'unavailable' });
    }
    expect(fake.calls).toHaveLength(0);
    expect((await raw('/api/health')).status).toBe(200);
  });

  it('wrong: opening the key fails closed (503, key kept); the queued sync records `unavailable` and keeps the key', async () => {
    const s = await connected();
    const before = (await conn(s.userId))!.key_sealed;
    env.N8N_KEY_SECRET = 'a-different-secret-entirely';
    const sync = await call('POST', '/api/n8n/sync', {}, s.cookie);
    expect(sync.status).toBe(503);
    expect(await sync.json()).toEqual({ error: 'unavailable' });
    const live = listen(s.userId);
    fake.calls.length = 0;
    await runDueJobs(env);
    live.stop();
    expect(fake.calls).toHaveLength(0);
    const row = (await conn(s.userId))!;
    expect(row.key_sealed).toBe(before);
    expect(row.last_sync).toMatchObject({ failed: true, reason: 'unavailable' });
    expect(live.events).toContainEqual({ type: 'n8n', phase: 'failed', reason: 'unavailable' });
  });
});

describe('the n8n-sync job', () => {
  it('upserts AI workflows by n8n id with scan facts (source n8n), counts no-AI ones without storing them, stores last_sync', async () => {
    const s = await connected();
    const live = listen(s.userId);
    await runDueJobs(env);
    live.stop();
    const rows = await wfRows(s.userId);
    expect(rows.map((r) => [r.n8n_id, r.source, r.size])).toEqual([['wf-a', 'n8n', 'M'], ['wf-b', 'n8n', 'M']]);
    for (const r of rows) {
      expect(r.r2_key).toMatch(new RegExp(`^u/${s.userId}/workflows/[A-Za-z0-9_-]+\\.json$`));
      const stored = await (await env.FILES.get(r.r2_key))!.json<Body>();
      // The sanitized copy only: no credentials, settings or pinned data.
      expect(stored.settings).toBeUndefined();
      expect(stored.pinData).toBeUndefined();
      expect(JSON.stringify(stored)).not.toContain('"credentials"');
      expect(r.runs_per_month).toBeNull();
    }
    const facts = (await env.DB.prepare('select source, workflow_id as w from scan_facts where user_id = ? order by id').bind(s.userId).all<Body>()).results;
    expect(facts).toEqual(rows.map((r) => ({ source: 'n8n', w: r.id })));
    const row = (await conn(s.userId))!;
    expect(row.last_sync).toMatchObject({ total: 3, added: 2, changed: 0, noAi: 1, failed: false });
    expect(row.last_sync_at).toBe(row.last_sync.at);
    expect(live.events).toEqual([
      { type: 'n8n', phase: 'started' },
      { type: 'n8n', phase: 'done', total: 3, added: 2, changed: 0, noAi: 1 },
      { type: 'workflows', change: 'saved', count: 2 },
    ]);
    // No names in events: ids, phases and counts only.
    for (const name of ['wf wf-a', 'wf wf-b', 'wf wf-c']) expect(JSON.stringify(live.events)).not.toContain(name);
    const got = await state(s.cookie);
    expect(got).toMatchObject({ syncing: false, lastSync: { total: 3, added: 2, noAi: 1, failed: false } });
    // The Workflows page lists them as synced from n8n.
    const list = (await (await call('GET', '/api/workflows', undefined, s.cookie)).json()) as Body[];
    expect(list.map((w) => [w.source, w.n8nChanged])).toEqual([['n8n', false], ['n8n', false]]);
  });

  it('a workflow changed in n8n is only marked: its stored file and scan stay; Scan again fetches, stores, rescans and clears the mark together (QA40)', async () => {
    const s = await connected();
    await runDueJobs(env);
    const [a] = await wfRows(s.userId);
    const fileBefore = await (await env.FILES.get(a!.r2_key))!.text();
    const wf = fake.workflows.get('wf-a')!;
    wf.nodes = [...(wf.nodes as unknown[]), { name: 'Extra step', type: 'n8n-nodes-base.noOp', parameters: {} }];
    expect((await call('POST', '/api/n8n/sync', {}, s.cookie)).status).toBe(202);
    await runDueJobs(env);
    const rows = await wfRows(s.userId);
    expect(rows).toHaveLength(2);
    const after = rows.find((r) => r.n8n_id === 'wf-a')!;
    expect(after.id).toBe(a!.id);
    expect(after.n8n_changed_at).toBeGreaterThan(0);
    // The stored copy and its scan are exactly as before the sync: they always match.
    expect(after.r2_key).toBe(a!.r2_key);
    expect(await (await env.FILES.get(after.r2_key))!.text()).toBe(fileBefore);
    for (const col of ['key', 'nodes', 'result_json', 'scanned_at', 'size', 'hotspots']) expect(after[col], col).toEqual(a![col]);
    expect(rows.find((r) => r.n8n_id === 'wf-b')!.n8n_changed_at).toBeNull();
    expect((await conn(s.userId))!.last_sync).toMatchObject({ added: 0, changed: 1, noAi: 1, failed: false });
    // A second sync of the same change counts it once only.
    expect((await call('POST', '/api/n8n/sync', {}, s.cookie)).status).toBe(202);
    await runDueJobs(env);
    expect((await conn(s.userId))!.last_sync).toMatchObject({ changed: 0 });
    const list = (await (await call('GET', '/api/workflows', undefined, s.cookie)).json()) as Body[];
    expect(list.find((w) => w.id === a!.id)!.n8nChanged).toBe(true);
    fake.calls.length = 0;
    const live = listen(s.userId);
    expect((await call('POST', `/api/workflows/${a!.id}/rescan`, {}, s.cookie)).status).toBe(200);
    live.stop();
    expect(fake.calls.map((x) => x.path)).toEqual(['/api/v1/workflows/wf-a']);
    const re = (await env.DB.prepare('select * from workflows where id = ?').bind(a!.id).first<Body>())!;
    expect(re.n8n_changed_at).toBeNull();
    expect(re.nodes).toBe((wf.nodes as unknown[]).length);
    expect(re.r2_key).not.toBe(a!.r2_key);
    expect(re.scanned_at).toBeGreaterThan(a!.scanned_at);
    const stored = await (await env.FILES.get(re.r2_key))!.json<Body>();
    expect(stored.nodes).toHaveLength((wf.nodes as unknown[]).length);
    expect(await env.FILES.get(a!.r2_key)).toBeNull();
    expect(JSON.parse(re.result_json).aiRootNodes).toBeGreaterThan(0);
    const last = await env.DB.prepare('select source from scan_facts where workflow_id = ? order by id desc limit 1').bind(a!.id).first<Body>();
    expect(last!.source).toBe('n8n');
    expect(live.events).toEqual([{ type: 'workflows', change: 'rescanned', count: 2 }]);
    // The next sync sees the same content: no mark.
    expect((await call('POST', '/api/n8n/sync', {}, s.cookie)).status).toBe(202);
    await runDueJobs(env);
    expect((await env.DB.prepare('select n8n_changed_at as c from workflows where id = ?').bind(a!.id).first<Body>())!.c).toBeNull();
  });

  it('Scan again on a changed n8n workflow without a connection → 409 not_connected, nothing changes', async () => {
    const s = await connected();
    await runDueJobs(env);
    const [a] = await wfRows(s.userId);
    await env.DB.prepare('update workflows set n8n_changed_at = 1 where id = ?').bind(a!.id).run();
    expect((await call('DELETE', '/api/n8n', undefined, s.cookie)).status).toBe(200);
    const res = await call('POST', `/api/workflows/${a!.id}/rescan`, {}, s.cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_connected' });
    const re = (await env.DB.prepare('select r2_key as k, n8n_changed_at as c from workflows where id = ?').bind(a!.id).first<Body>())!;
    expect(re).toEqual({ k: a!.r2_key, c: 1 });
  });

  it('publishes progress at most once per 10 workflows, counts only', async () => {
    const fixtures: [string, string][] = Array.from({ length: 25 }, (_, i) => [`p-${i}`, i % 5 === 0 ? 'sub-workflow' : 'demo-1-before']);
    const s = await connected(fixtures);
    const live = listen(s.userId);
    await runDueJobs(env);
    live.stop();
    const n8n = live.events.filter((e) => e.type === 'n8n');
    expect(n8n).toEqual([
      { type: 'n8n', phase: 'started' },
      { type: 'n8n', phase: 'progress', done: 10, total: 25 },
      { type: 'n8n', phase: 'progress', done: 20, total: 25 },
      { type: 'n8n', phase: 'done', total: 25, added: 20, changed: 0, noAi: 5 },
    ]);
  });

  it('runs per month = executions in the last 30 days, in n8n_runs_per_month; runs_per_month stays the client’s', async () => {
    const s = await connected([['wf-a', 'demo-1-before'], ['wf-b', 'demo-2-before']]);
    executions('wf-a', 37, 5);
    await runDueJobs(env);
    const [a, b] = await wfRows(s.userId);
    expect(a!.n8n_runs_per_month).toBe(37);
    expect(a!.n8n_runs_at).toBeGreaterThan(0);
    expect(b!.n8n_runs_per_month).toBe(0);
    expect(a!.runs_per_month).toBeNull();
    expect((await call('PATCH', `/api/workflows/${a!.id}`, { runsPerMonth: 123 }, s.cookie)).status).toBe(200);
    executions('wf-a', 640);
    expect((await call('POST', '/api/n8n/sync', {}, s.cookie)).status).toBe(202);
    await runDueJobs(env);
    const again = (await wfRows(s.userId))[0]!;
    expect(again.n8n_runs_per_month).toBe(640);
    expect(again.runs_per_month).toBe(123);
    const detail = (await (await call('GET', `/api/workflows/${a!.id}`, undefined, s.cookie)).json()) as Body;
    expect(detail).toMatchObject({ runsPerMonth: 123, n8nRunsPerMonth: 640 });
    expect(detail.n8nRunsAt).toBeGreaterThan(0);
  });

  it(`a workflow with more executions than the cap stores the cap (${'MAX_RUNS_COUNTED'}) and flags it; the n8n figure unlocks the guarantee`, async () => {
    const s = await account();
    for (const [id, f] of [['wf-big', 'demo-2-before']] as const) n8nWorkflow(id, f);
    expect((await connect(s.cookie)).status).toBe(200);
    executions('wf-big', MAX_RUNS_COUNTED + 300);
    await runDueJobs(env);
    const [row] = await wfRows(s.userId);
    expect(row!.n8n_runs_per_month).toBe(MAX_RUNS_COUNTED);
    expect((await conn(s.userId))!.last_sync).toMatchObject({ failed: false, runsCapped: 1 });
    // The model the client names in the dollar view, with the runs read from n8n: the estimate passes the M threshold.
    expect((await call('PATCH', `/api/workflows/${row!.id}`, { agentModel: 'gpt-6-astra' }, s.cookie)).status).toBe(200);
    const q = (await (await call('POST', '/api/orders/quote', { workflowIds: [row!.id], currency: 'USD' }, s.cookie)).json()) as Body;
    expect(q.lines[0].guarantee).toMatchObject({ basis: 'n8n', offered: true });
    expect(row!.runs_per_month).toBeNull();
  }, 60_000);

  it('a second POST /sync while one is queued is a no-op; one after the first finished runs a new sync', async () => {
    const s = await connected();
    const first = (await (await call('POST', '/api/n8n/sync', {}, s.cookie)).json()) as Body;
    const second = await call('POST', '/api/n8n/sync', {}, s.cookie);
    expect(second.status).toBe(202);
    expect(((await second.json()) as Body).syncId).toBe(first.syncId);
    expect(await env.DB.prepare("select count(*)::int as n from jobs where kind = 'n8n-sync' and status = 'queued'").first('n')).toBe(1);
    await runDueJobs(env);
    const third = (await (await call('POST', '/api/n8n/sync', {}, s.cookie)).json()) as Body;
    expect(third.syncId).not.toBe(first.syncId);
    expect(await env.DB.prepare("select count(*)::int as n from jobs where kind = 'n8n-sync' and status = 'queued'").first('n')).toBe(1);
    const live = listen(s.userId);
    await runDueJobs(env);
    live.stop();
    expect(live.events[0]).toEqual({ type: 'n8n', phase: 'started' });
    expect((await conn(s.userId))!.last_sync).toMatchObject({ syncId: third.syncId, failed: false });
  });

  it('a 250-workflow account stops at 200 with too_many_workflows', async () => {
    const fixtures: [string, string][] = Array.from({ length: 250 }, (_, i) => [`m-${String(i).padStart(3, '0')}`, 'gemini-classifier']);
    const s = await connected(fixtures);
    const live = listen(s.userId);
    await runDueJobs(env);
    live.stop();
    expect(await env.DB.prepare('select count(*)::int as n from workflows where user_id = ?').bind(s.userId).first('n')).toBe(200);
    expect((await conn(s.userId))!.last_sync).toMatchObject({ failed: true, reason: 'too_many_workflows', added: 200 });
    expect(live.events.filter((e) => e.type === 'n8n').at(-1)).toEqual({ type: 'n8n', phase: 'failed', reason: 'too_many_workflows' });
    expect(live.events.at(-1)).toEqual({ type: 'workflows', change: 'saved', count: 200 });
    // Every request was a guarded GET with limit=100 pages.
    expect(fake.calls.filter((c) => c.path.startsWith('/api/v1/workflows?')).map((c) => c.path)).toEqual([
      '/api/v1/workflows?limit=1', '/api/v1/workflows?limit=100', '/api/v1/workflows?limit=100&cursor=100', '/api/v1/workflows?limit=100&cursor=200',
    ]);
  }, 120_000);

  it('a failure halfway: last_sync says so, the workflows already written stay', async () => {
    const fixtures: [string, string][] = Array.from({ length: 6 }, (_, i) => [`h-${i}`, 'demo-1-before']);
    const s = await connected(fixtures);
    fake.failOn = { match: /^\/api\/v1\/workflows\/h-4$/, reason: 'timeout' };
    const live = listen(s.userId);
    await runDueJobs(env);
    live.stop();
    expect((await wfRows(s.userId)).map((r) => r.n8n_id)).toEqual(['h-0', 'h-1', 'h-2', 'h-3']);
    expect((await conn(s.userId))!.last_sync).toMatchObject({ failed: true, reason: 'timeout', added: 4 });
    expect(live.events).toContainEqual({ type: 'n8n', phase: 'failed', reason: 'timeout' });
    // The job itself ends (no retry storm against the client's n8n).
    expect(await env.DB.prepare("select count(*)::int as n from jobs where kind = 'n8n-sync' and status = 'queued'").first('n')).toBe(0);
  });

  it('re-reads the connection at start: a disconnected account syncs nothing', async () => {
    const s = await connected();
    expect((await call('DELETE', '/api/n8n', undefined, s.cookie)).status).toBe(200);
    // The sync queued at connect time runs after the disconnect (DELETE cancelled it; put it back as if it raced).
    await env.DB.prepare("update jobs set status = 'queued' where dedupe_key like ?").bind(`n8n-sync:${s.userId}:%`).run();
    fake.calls.length = 0;
    await runDueJobs(env);
    expect(fake.calls).toHaveLength(0);
    expect(await wfRows(s.userId)).toHaveLength(0);
  });

  it('a key n8n no longer accepts: last_sync failed n8n_key', async () => {
    const s = await connected();
    const key = fake.key;
    fake.key = 'rotated';
    try {
      await runDueJobs(env);
    } finally {
      fake.key = key;
    }
    expect((await conn(s.userId))!.last_sync).toMatchObject({ failed: true, reason: 'n8n_key' });
  });
});

describe('disconnect', () => {
  it('deletes the key at once and keeps the scans', async () => {
    const s = await connected();
    await runDueJobs(env);
    const res = await call('DELETE', '/api/n8n', undefined, s.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(await conn(s.userId)).toBeNull();
    expect(await wfRows(s.userId)).toHaveLength(2);
    expect(await state(s.cookie)).toMatchObject({ connected: false, url: null, pendingDisconnect: false });
  });

  it('works without N8N_KEY_SECRET (deleting never needs the key)', async () => {
    const s = await connected();
    env.N8N_KEY_SECRET = '';
    expect((await call('DELETE', '/api/n8n', undefined, s.cookie)).status).toBe(200);
    expect(await conn(s.userId)).toBeNull();
  });

  it('during an n8n order: keeps the key until the last such order ends, then the cleanup job deletes it', async () => {
    const s = await account();
    for (const [id, f] of [['wf-a', 'demo-1-before'], ['wf-b', 'demo-2-before']] as const) n8nWorkflow(id, f);
    expect((await connect(s.cookie)).status).toBe(200);
    await runDueJobs(env);
    const ids = (await wfRows(s.userId)).map((r) => r.id as string);
    const orders: string[] = [];
    for (const id of ids) {
      const made = await call('POST', '/api/orders', { workflowIds: [id], currency: 'USD', acceptTerms: true }, s.cookie);
      const { orderId } = (await made.json()) as Body;
      const sid = await startCheckout(s.cookie, orderId);
      stripe.pay(sid);
      expect(await markPaid(env, { orderId, sessionId: sid, paymentIntent: 'pi', via: 'webhook' })).toBe('paid');
      orders.push(orderId);
    }
    await env.DB.prepare('update orders set uses_n8n = true where id = any(?::text[])').bind(`{${orders.join(',')}}`).run();
    const live = listen(s.userId);
    const res = await call('DELETE', '/api/n8n', undefined, s.cookie);
    live.stop();
    expect(await res.json()).toEqual({ deleted: false });
    expect(live.events).toContainEqual({ type: 'n8n', phase: 'disconnected' });
    const kept = (await conn(s.userId))!;
    expect(kept.key_sealed).toBeTruthy();
    expect(kept.disconnect_requested_at).toBeGreaterThan(0);
    expect(await state(s.cookie)).toMatchObject({ connected: false, pendingDisconnect: true });
    expect((await call('POST', '/api/n8n/sync', {}, s.cookie)).status).toBe(409);
    const cleanup = () => env.DB.prepare("select count(*)::int as n from jobs where kind = 'order-timer' and payload->>'action' = 'n8n-key-cleanup' and status = 'queued'").first('n');
    // The first order ends; the other still uses n8n: nothing is queued.
    await transition(env.DB, orders[0]!, 'cancelled', 'admin');
    expect(await cleanup()).toBe(0);
    // The last one ends: the cleanup is queued and deletes the connection.
    await transition(env.DB, orders[1]!, 'cancelled', 'admin');
    expect(await cleanup()).toBe(1);
    await runDueJobs(env);
    expect(await conn(s.userId)).toBeNull();
    expect(await wfRows(s.userId)).toHaveLength(2);
  });

  it('an order that ends without a pending disconnect queues no cleanup', async () => {
    const s = await account();
    n8nWorkflow('wf-a', 'demo-1-before');
    expect((await connect(s.cookie)).status).toBe(200);
    await runDueJobs(env);
    const [row] = await wfRows(s.userId);
    const made = await call('POST', '/api/orders', { workflowIds: [row!.id], currency: 'USD', acceptTerms: true }, s.cookie);
    const { orderId } = (await made.json()) as Body;
    const sid = await startCheckout(s.cookie, orderId);
    stripe.pay(sid);
    await markPaid(env, { orderId, sessionId: sid, paymentIntent: 'pi', via: 'webhook' });
    await env.DB.prepare('update orders set uses_n8n = true where id = ?').bind(orderId).run();
    await transition(env.DB, orderId, 'cancelled', 'admin');
    expect(await env.DB.prepare("select count(*)::int as n from jobs where kind = 'order-timer' and payload->>'action' = 'n8n-key-cleanup' and payload->>'userId' = ?").bind(s.userId).first('n')).toBe(0);
    expect(await conn(s.userId)).not.toBeNull();
  });
});

describe('inputs from n8n executions', () => {
  /** A paid order (data_requested) of two workflows synced from n8n, with executions for both. */
  async function n8nOrder() {
    const s = await account();
    n8nWorkflow('wf-a', 'demo-1-before');
    n8nWorkflow('wf-b', 'demo-2-before');
    n8nWorkflow('wf-x', 'demo-1-before', 'not on the order');
    expect((await connect(s.cookie)).status).toBe(200);
    executions('wf-a', 60, 0, (i) => ({ resultData: { runData: {
      Trigger: [{ startTime: 1, executionTime: 1, source: [], data: { main: [[{ json: { message: i === 3 ? 'write to ana@example.org' : `hello ${i}` }, pairedItem: { item: 0 } }]] } }],
      'AI Agent': [{ startTime: 2, executionTime: 1, source: [{ previousNode: 'Trigger' }], data: { main: [[{ json: { output: 'secret answer' } }]] } }],
    } } }));
    executions('wf-b', 12, 0, () => ({ resultData: { runData: { Hook: [{ source: null, data: { main: [[{ json: { a: 1 } }, { json: { a: 2 } }]] } }] } } }));
    executions('wf-x', 12);
    await runDueJobs(env);
    const rows = await wfRows(s.userId);
    const onOrder = rows.filter((r) => r.n8n_id !== 'wf-x').map((r) => r.id as string);
    const made = await call('POST', '/api/orders', { workflowIds: onOrder, currency: 'USD', acceptTerms: true }, s.cookie);
    const { orderId } = (await made.json()) as Body;
    return { ...s, orderId, rows, pay: async () => {
      const sid = await startCheckout(s.cookie, orderId);
      stripe.pay(sid);
      expect(await markPaid(env, { orderId, sessionId: sid, paymentIntent: 'pi', via: 'webhook' })).toBe('paid');
    } };
  }
  const send = (cookie: string, orderId: string, body: unknown) => call('POST', `/api/orders/${orderId}/inputs/from-n8n`, body, cookie);
  const ids = (wid: string, n: number, from = 0) => fake.executions.get(wid)!.slice(from, from + n).map((e) => e.id);

  it('GET /api/n8n/executions: the last 50 of an n8n workflow, id and date only', async () => {
    const o = await n8nOrder();
    const a = o.rows.find((r) => r.n8n_id === 'wf-a')!;
    const res = await call('GET', `/api/n8n/executions?workflowId=${a.id}`, undefined, o.cookie);
    expect(res.status).toBe(200);
    const b = (await res.json()) as Body;
    expect(b.executions).toHaveLength(50);
    expect(Object.keys(b.executions[0]).sort()).toEqual(['id', 'startedAt']);
    expect(b.executions[0].id).toBe(fake.executions.get('wf-a')![0]!.id);
    expect(JSON.stringify(b)).not.toContain('hello');
    expect(fake.calls.at(-1)!.path).toBe('/api/v1/executions?workflowId=wf-a&limit=50');
    const other = await signIn();
    expect((await call('GET', `/api/n8n/executions?workflowId=${a.id}`, undefined, other.cookie)).status).toBe(404);
  });

  it('saves each execution’s input data as an input file, sets uses_n8n, takes the first-upload path, records inputs_sent once (source n8n)', async () => {
    const o = await n8nOrder();
    await o.pay();
    const picked = ids('wf-a', 10);
    const res = await send(o.cookie, o.orderId, { executionIds: picked, confirmNoPersonalData: true });
    expect(res.status).toBe(200);
    const b = (await res.json()) as Body;
    expect(b.files).toHaveLength(10);
    expect(b.items).toBe(10);
    expect(b.files.every((f: Body) => !('warning' in f))).toBe(true);
    const files = (await env.DB.prepare("select id, name, file_key as k, items, counted_at as c from order_files where order_id = ? and kind = 'input' order by name").bind(o.orderId).all<Body>()).results;
    expect(files).toHaveLength(10);
    for (const f of files) {
      expect(f.k).toMatch(new RegExp(`^u/${o.userId}/orders/${o.orderId}/inputs/[A-Za-z0-9_-]+\\.json$`));
      expect(f.c).toBeGreaterThan(0);
      const text = await (await env.FILES.get(f.k))!.text();
      const json = JSON.parse(text) as Body;
      expect(json.items).toHaveLength(1);
      // The trigger's output only: never what the AI step answered.
      expect(text).not.toContain('secret answer');
    }
    const order = (await env.DB.prepare('select uses_n8n as u, inputs_received_at as r, due_date as d from orders where id = ?').bind(o.orderId).first<Body>())!;
    expect(order.u).toBe(true);
    expect(order.r).toBeGreaterThan(0);
    expect(order.d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(await env.DB.prepare("select count(*)::int as n from jobs where dedupe_key like ? and status = 'queued'").bind(`inputs:${o.orderId}:%`).first('n')).toBe(0);
    const ev = (await env.DB.prepare("select props from funnel_events where kind = 'inputs_sent' and order_id = ?").bind(o.orderId).all<Body>()).results;
    expect(ev).toEqual([{ props: { orderId: o.orderId, files: 10, items: 10, source: 'n8n' } }]);
    // A second send of other executions counts only its own files.
    const more = await send(o.cookie, o.orderId, { executionIds: ids('wf-b', 10), confirmNoPersonalData: true });
    expect(more.status).toBe(200);
    expect(((await more.json()) as Body).items).toBe(20);
    const ev2 = (await env.DB.prepare("select props from funnel_events where kind = 'inputs_sent' and order_id = ? order by id").bind(o.orderId).all<Body>()).results;
    expect(ev2.map((e) => e.props.files)).toEqual([10, 10]);
  });

  const check = (cookie: string, orderId: string, body: unknown) => call('POST', `/api/orders/${orderId}/inputs/from-n8n/check`, body, cookie);

  it('check: the personal-data hints and sizes before anything is stored; stores nothing, records nothing, takes no upload slot (QA40)', async () => {
    const o = await n8nOrder();
    await o.pay();
    const picked = ids('wf-a', 10);
    const uploadsKey = await hmacHex(env.CODE_PEPPER, `uploads:${o.userId}`);
    const slots = async () => Number(await env.DB.prepare('select count(*)::int as n from rate_events where key = ?').bind(uploadsKey).first('n'));
    const before = await slots();
    const res = await check(o.cookie, o.orderId, { executionIds: picked });
    expect(res.status).toBe(200);
    const b = (await res.json()) as Body;
    expect(b.executions.map((e: Body) => e.id)).toEqual(picked);
    expect(b.executions[3]).toMatchObject({ id: picked[3], hints: ['email'], items: 1, tooLarge: false });
    expect(b.executions[3].size).toBeGreaterThan(0);
    expect(b.executions.filter((e: Body) => e.hints.length)).toHaveLength(1);
    expect(JSON.stringify(b)).not.toContain('ana@example.org');
    expect(await env.DB.prepare('select count(*)::int as n from order_files where order_id = ?').bind(o.orderId).first('n')).toBe(0);
    expect((await env.FILES.list({ prefix: `u/${o.userId}/orders/${o.orderId}/` })).objects).toHaveLength(0);
    expect(await env.DB.prepare("select count(*)::int as n from funnel_events where kind = 'inputs_sent' and order_id = ?").bind(o.orderId).first('n')).toBe(0);
    const order = (await env.DB.prepare('select uses_n8n as u, inputs_received_at as r from orders where id = ?').bind(o.orderId).first<Body>())!;
    expect(order).toEqual({ u: false, r: null });
    expect(await slots()).toBe(before);
    // The send after it reads them again and stores them.
    const sent = await send(o.cookie, o.orderId, { executionIds: picked, confirmNoPersonalData: true });
    expect(sent.status).toBe(200);
    expect(await env.DB.prepare('select count(*)::int as n from order_files where order_id = ?').bind(o.orderId).first('n')).toBe(10);
    expect(await slots()).toBe(before + 1);
  });

  it('check: an execution over 8 MiB is reported, not refused; the send refuses it', async () => {
    const o = await n8nOrder();
    await o.pay();
    fake.executions.get('wf-a')![0]!.data = { resultData: { runData: { T: [{ source: [], data: { main: [[{ json: { big: 'x'.repeat(8 * 1024 * 1024 + 10) } }]] } }] } } };
    const b = (await (await check(o.cookie, o.orderId, { executionIds: ids('wf-a', 10) })).json()) as Body;
    expect(b.executions[0].tooLarge).toBe(true);
    expect(b.executions.slice(1).every((e: Body) => e.tooLarge === false)).toBe(true);
  });

  it('check: the same validation as the send (owner, status, 10–20 ids, the order’s workflows)', async () => {
    const o = await n8nOrder();
    const ok = ids('wf-a', 10);
    expect((await check(o.cookie, o.orderId, { executionIds: ok })).status).toBe(409);
    await o.pay();
    expect((await check(o.cookie, o.orderId, { executionIds: ids('wf-a', 9) })).status).toBe(400);
    expect((await check(o.cookie, o.orderId, { executionIds: ids('wf-a', 21) })).status).toBe(400);
    const other = await signIn();
    expect((await check(other.cookie, o.orderId, { executionIds: ok })).status).toBe(404);
  });

  it('a retry never stores or counts an execution twice: ids already stored on the order are skipped (QA41)', async () => {
    const o = await n8nOrder();
    await o.pay();
    const first = ids('wf-a', 10);
    expect((await send(o.cookie, o.orderId, { executionIds: first, confirmNoPersonalData: true })).status).toBe(200);
    const again = (await (await send(o.cookie, o.orderId, { executionIds: first, confirmNoPersonalData: true })).json()) as Body;
    expect(again).toEqual({ files: [], items: 0, skipped: first });
    const overlap = [...ids('wf-a', 5, 5), ...ids('wf-a', 5, 10)];
    const third = (await (await send(o.cookie, o.orderId, { executionIds: overlap, confirmNoPersonalData: true })).json()) as Body;
    expect(third.files.map((f: Body) => f.execution)).toEqual(ids('wf-a', 5, 10));
    expect(third.skipped).toEqual(ids('wf-a', 5, 5));
    const rows = (await env.DB.prepare("select n8n_execution_id as e from order_files where order_id = ? and kind = 'input' order by e").bind(o.orderId).all<Body>()).results;
    expect(rows.map((r) => r.e)).toEqual([...first, ...ids('wf-a', 5, 10)].sort());
    const ev = (await env.DB.prepare("select props from funnel_events where kind = 'inputs_sent' and order_id = ? order by id").bind(o.orderId).all<Body>()).results;
    expect(ev.map((e) => e.props.files)).toEqual([10, 5]);
  });

  it('reading executions is bounded: past the deadline 504 with the timeout words, nothing stored, no further request', async () => {
    const o = await n8nOrder();
    await o.pay();
    // Below nginx's proxy_read_timeout (60 s), so the client sees our 504 and its words; the test injects a short one.
    expect(PICK_DEADLINE_MS).toBe(45_000);
    const short = callWith({ ...env, N8N_PICK_DEADLINE_MS: 150 });
    const post = (path: string, body: unknown) => short(path, { method: 'POST', headers: { cookie: o.cookie, 'content-type': 'application/json', origin: ORIGIN }, body: JSON.stringify(body) });
    fake.delayMs = 60;
    try {
      const res = await post(`/api/orders/${o.orderId}/inputs/from-n8n`, { executionIds: ids('wf-a', 10), confirmNoPersonalData: true });
      expect(res.status).toBe(504);
      const b = (await res.json()) as Body;
      expect(b).toEqual({ error: 'n8n_unreachable', reason: 'timeout' });
      expect(n8nErrorText(b.error, b.reason)).toBe('Your n8n didn’t answer in time. Try again in a minute.');
      await new Promise((r) => setTimeout(r, 100));
      const settled = fake.calls.length;
      await new Promise((r) => setTimeout(r, 300));
      expect(fake.calls.length).toBe(settled);
      expect(await env.DB.prepare('select count(*)::int as n from order_files where order_id = ?').bind(o.orderId).first('n')).toBe(0);
      expect((await env.FILES.list({ prefix: `u/${o.userId}/orders/${o.orderId}/` })).objects).toHaveLength(0);
      expect((await post(`/api/orders/${o.orderId}/inputs/from-n8n/check`, { executionIds: ids('wf-a', 10) })).status).toBe(504);
      // The default env has no override: the same read answers in time.
      expect((await check(o.cookie, o.orderId, { executionIds: ids('wf-a', 10) })).status).toBe(200);
    } finally {
      fake.delayMs = 0;
    }
  });

  it('every execution must belong to a workflow on the order (checked on the server): an id from another order’s workflow → 400 on check and send, nothing written', async () => {
    const o = await n8nOrder();
    await o.pay();
    // wf-x is on another order of the same account.
    const x = o.rows.find((r) => r.n8n_id === 'wf-x')!;
    expect((await call('POST', '/api/orders', { workflowIds: [x.id], currency: 'USD', acceptTerms: true }, o.cookie)).status).toBe(201);
    const mixed = [...ids('wf-a', 9), ids('wf-x', 1)[0]];
    const c = await check(o.cookie, o.orderId, { executionIds: mixed });
    expect(c.status).toBe(400);
    expect(await c.json()).toEqual({ error: 'not_on_order' });
    const res = await send(o.cookie, o.orderId, { executionIds: mixed, confirmNoPersonalData: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'not_on_order' });
    expect(await env.DB.prepare('select count(*)::int as n from order_files where order_id = ?').bind(o.orderId).first('n')).toBe(0);
    expect((await env.DB.prepare('select uses_n8n as u from orders where id = ?').bind(o.orderId).first<Body>())!.u).toBe(false);
  });

  it('10–20 ids, the consent box, owner only, the upload status rule', async () => {
    const o = await n8nOrder();
    const ok = ids('wf-a', 10);
    expect((await send(o.cookie, o.orderId, { executionIds: ok, confirmNoPersonalData: true })).status).toBe(409);
    await o.pay();
    expect((await send(o.cookie, o.orderId, { executionIds: ids('wf-a', 9), confirmNoPersonalData: true })).status).toBe(400);
    expect((await send(o.cookie, o.orderId, { executionIds: ids('wf-a', 21), confirmNoPersonalData: true })).status).toBe(400);
    expect((await send(o.cookie, o.orderId, { executionIds: [...ids('wf-a', 9), ok[0]], confirmNoPersonalData: true })).status).toBe(400);
    const noConsent = await send(o.cookie, o.orderId, { executionIds: ok });
    expect(noConsent.status).toBe(400);
    expect(await noConsent.json()).toEqual({ error: 'confirm_required' });
    const other = await signIn();
    expect((await send(other.cookie, o.orderId, { executionIds: ok, confirmNoPersonalData: true })).status).toBe(404);
    expect((await send(o.cookie, 'nope', { executionIds: ok, confirmNoPersonalData: true })).status).toBe(404);
    expect(await env.DB.prepare('select count(*)::int as n from order_files where order_id = ?').bind(o.orderId).first('n')).toBe(0);
  });

  it('an execution over 8 MiB is refused (413), nothing written', async () => {
    const o = await n8nOrder();
    await o.pay();
    const big = 'x'.repeat(8 * 1024 * 1024 + 10);
    fake.executions.get('wf-a')![0]!.data = { resultData: { runData: { T: [{ source: [], data: { main: [[{ json: { big } }]] } }] } } };
    const res = await send(o.cookie, o.orderId, { executionIds: ids('wf-a', 10), confirmNoPersonalData: true });
    expect(res.status).toBe(413);
    expect(await env.DB.prepare('select count(*)::int as n from order_files where order_id = ?').bind(o.orderId).first('n')).toBe(0);
  });
});

describe('QA41: the sync stops on disconnect; rows bound to the instance; executions stored once', () => {
  it('a DELETE during the runs phase: no further request to n8n, the sync ends failed: disconnected', async () => {
    const s = await connected([['wf-a', 'demo-1-before'], ['wf-b', 'demo-2-before']]);
    executions('wf-a', 600);
    executions('wf-b', 600);
    let at = -1;
    fake.onCall = async (path) => {
      if (at === -1 && path.startsWith('/api/v1/executions?workflowId=wf-a')) {
        at = fake.calls.length;
        expect((await call('DELETE', '/api/n8n', undefined, s.cookie)).status).toBe(200);
      }
    };
    const live = listen(s.userId);
    await runDueJobs(env);
    live.stop();
    expect(at).toBeGreaterThan(0);
    expect(fake.calls.slice(at)).toEqual([]);
    expect(live.events).toContainEqual({ type: 'n8n', phase: 'failed', reason: 'disconnected' });
    expect(await conn(s.userId)).toBeNull();
  });

  it('a disconnect during the item phase (key kept for an n8n order): no further request, failed: disconnected on the row', async () => {
    // An active order that uses n8n data keeps the row (disconnect_requested_at) instead of deleting it.
    const s = await withOrder();
    const sid = await startCheckout(s.cookie, s.orderId);
    stripe.pay(sid);
    expect(await markPaid(env, { orderId: s.orderId, sessionId: sid, paymentIntent: 'pi', via: 'webhook' })).toBe('paid');
    await env.DB.prepare('update orders set uses_n8n = true where id = ?').bind(s.orderId).run();
    for (let i = 0; i < 6; i++) n8nWorkflow(`i-${i}`, 'demo-1-before');
    expect((await connect(s.cookie)).status).toBe(200);
    let at = -1;
    fake.onCall = async (path) => {
      if (at === -1 && path === '/api/v1/workflows/i-2') {
        at = fake.calls.length;
        expect(await (await call('DELETE', '/api/n8n', undefined, s.cookie)).json()).toEqual({ deleted: false });
      }
    };
    await runDueJobs(env);
    expect(fake.calls.slice(at)).toEqual([]);
    expect((await wfRows(s.userId)).filter((r) => r.n8n_id).map((r) => r.n8n_id)).toEqual(['i-0', 'i-1', 'i-2']);
    expect((await conn(s.userId))!.last_sync).toMatchObject({ failed: true, reason: 'disconnected' });
  });

  it('a PUT during a running sync gets a fresh sync for the new connection; the old one stops before its next request', async () => {
    const s = await connected([['wf-a', 'demo-1-before'], ['wf-b', 'demo-2-before'], ['wf-c', 'demo-1-before']]);
    fake.other.workflows.set('o-1', { ...fixture('demo-2-before'), id: 'o-1', name: 'other' });
    const first = ((await state(s.cookie)) as Body);
    expect(first.syncing).toBe(true);
    let at = -1;
    let put: Body | null = null;
    fake.onCall = async (path) => {
      if (at === -1 && path === '/api/v1/workflows/wf-b') {
        at = fake.calls.length;
        put = (await (await connect(s.cookie, { url: 'https://n8n.other.io', apiKey: fake.key })).json()) as Body;
      }
    };
    const firstJob = (await env.DB.prepare("select payload->>'syncId' as id from jobs where kind = 'n8n-sync' and status = 'queued' and dedupe_key like ?").bind(`n8n-sync:${s.userId}:%`).first<Body>())!.id;
    await runDueJobs(env);
    expect(put!.syncId).not.toBe(firstJob);
    // After the PUT's own key test, nothing more went to the old instance.
    const after = fake.calls.slice(at);
    expect(after[0]).toEqual({ base: 'https://n8n.other.io', path: '/api/v1/workflows?limit=1' });
    expect(after.filter((c) => c.base === URL_OK)).toEqual([]);
    expect(after.some((c) => c.path === '/api/v1/workflows/o-1')).toBe(true);
    const row = (await conn(s.userId))!;
    expect(row.base_url).toBe('https://n8n.other.io');
    expect(row.last_sync).toMatchObject({ syncId: put!.syncId, failed: false, total: 1, added: 1 });
  });

  it('reconnecting to another instance where an id collides: the old row is neither marked nor replaced, and its executions are refused', async () => {
    const s = await account();
    n8nWorkflow('wf-a', 'demo-1-before');
    expect((await connect(s.cookie)).status).toBe(200);
    await runDueJobs(env);
    const [a] = await wfRows(s.userId);
    expect(a!.n8n_origin).toBe(URL_OK);
    const made = await call('POST', '/api/orders', { workflowIds: [a!.id], currency: 'USD', acceptTerms: true }, s.cookie);
    const { orderId } = (await made.json()) as Body;
    const sid = await startCheckout(s.cookie, orderId);
    stripe.pay(sid);
    await markPaid(env, { orderId, sessionId: sid, paymentIntent: 'pi', via: 'webhook' });
    // Another n8n: the same id, other content.
    fake.other.workflows.set('wf-a', { ...fixture('demo-2-before'), id: 'wf-a', name: 'someone else' });
    fake.other.executions.set('wf-a', Array.from({ length: 12 }, (_, i) => ({ id: `ox-${i}`, startedAt: new Date().toISOString(), data: null })));
    expect((await connect(s.cookie, { url: 'https://n8n.other.io', apiKey: fake.key })).status).toBe(200);
    await runDueJobs(env);
    const rows = await wfRows(s.userId);
    const old = rows.find((r) => r.id === a!.id)!;
    for (const col of ['key', 'r2_key', 'result_json', 'scanned_at', 'n8n_origin']) expect(old[col], col).toEqual(a![col]);
    expect(old.n8n_changed_at).toBeNull();
    const fresh = rows.find((r) => r.id !== a!.id)!;
    expect(fresh).toMatchObject({ n8n_id: 'wf-a', n8n_origin: 'https://n8n.other.io' });
    // The order's workflow is not linked to this instance: its executions list and picks are refused.
    expect((await call('GET', `/api/n8n/executions?workflowId=${a!.id}`, undefined, s.cookie)).status).toBe(404);
    const ids = Array.from({ length: 10 }, (_, i) => `ox-${i}`);
    for (const path of [`/api/orders/${orderId}/inputs/from-n8n/check`, `/api/orders/${orderId}/inputs/from-n8n`]) {
      const res = await call('POST', path, { executionIds: ids, confirmNoPersonalData: true }, s.cookie);
      expect(res.status, path).toBe(409);
      expect(await res.json()).toEqual({ error: 'not_n8n' });
    }
    expect(await env.DB.prepare('select count(*)::int as n from order_files where order_id = ?').bind(orderId).first('n')).toBe(0);
    const detail = (await (await call('GET', `/api/orders/${orderId}`, undefined, s.cookie)).json()) as Body;
    expect(detail.lines[0].n8n).toBe(false);
    // Scan again on the old row: not fetched from the other instance; its stored copy is scanned and the mark goes.
    await env.DB.prepare('update workflows set n8n_changed_at = 1 where id = ?').bind(a!.id).run();
    fake.calls.length = 0;
    expect((await call('POST', `/api/workflows/${a!.id}/rescan`, {}, s.cookie)).status).toBe(200);
    expect(fake.calls).toEqual([]);
    const re = (await env.DB.prepare('select r2_key as k, n8n_changed_at as c from workflows where id = ?').bind(a!.id).first<Body>())!;
    expect(re).toEqual({ k: a!.r2_key, c: null });
  });

  it('Scan again on an n8n workflow takes a slot of the shared 10-per-hour connect and sync limit', async () => {
    const s = await connected();
    await runDueJobs(env);
    const [a] = await wfRows(s.userId);
    await env.DB.prepare('update workflows set n8n_changed_at = 1 where id = ?').bind(a!.id).run();
    for (let i = 0; i < 9; i++) expect((await reserveKeySlot(env, `n8n:${s.userId}`, 10, 3_600_000)).ok).toBe(true);
    const res = await call('POST', `/api/workflows/${a!.id}/rescan`, {}, s.cookie);
    expect(res.status).toBe(429);
    expect((await env.DB.prepare('select n8n_changed_at as c from workflows where id = ?').bind(a!.id).first<Body>())!.c).toBe(1);
  });
});

describe('source checks', () => {
  it('every outbound n8n call goes through guardedGet: no fetch or https in the n8n modules', () => {
    for (const f of ['worker/lib/n8n.ts', 'worker/routes/n8n.ts']) {
      const src = readFileSync(join(__dirname, '..', '..', f), 'utf8');
      expect(src, f).not.toMatch(/\bfetch\(|node:https|https\.request|OUTBOUND/);
    }
    expect(readFileSync(join(__dirname, '..', '..', 'worker/lib/n8n.ts'), 'utf8')).toContain("import { N8nGuardError, guardedGet } from './n8nGuard'");
    expect(readFileSync(join(__dirname, '..', '..', 'worker/routes/n8n.ts'), 'utf8')).not.toMatch(/guardedGet\(/);
  });

  it('no setInterval and no console call carries the key', () => {
    for (const f of readdirSync(join(__dirname, '..', '..', 'worker', 'routes')).filter((x) => x === 'n8n.ts')) {
      const src = readFileSync(join(__dirname, '..', '..', 'worker', 'routes', f), 'utf8');
      expect(src).not.toContain('setInterval');
      expect(src).not.toMatch(/console\.\w+\([^)]*apiKey/);
    }
  });
});
