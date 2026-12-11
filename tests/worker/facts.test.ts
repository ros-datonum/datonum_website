// Task 4 (data capture): class-A facts from anonymous scans and saved workflows, funnel events, the use-case choice,
// deletion and objection. docs/data-catalogue.md is the binding list of what may be stored.
import { env, call as fetchApi } from './env';
import { beforeEach, describe, expect, it } from 'vitest';
import { testMailer } from '../../worker/lib/mailer';
import { pepperHash } from '../../worker/lib/pepper';
import { deleteAccount } from '../../worker/lib/accounts';
import { sanitizeWorkflow } from '../../src/lib/scanner/parse';
import { SCANNER_V, scanWorkflow } from '../../src/lib/scanner/scan';
import { PRICES_V } from '../../src/lib/scanner/prices';
import { sha256Hex } from '../../src/lib/scanner/sha256';
import { classAFactsSchema, extractFeatures, type ClassAFacts } from '../../src/lib/scanner/features';
import { ORIGIN, call, signIn } from './helpers';
import demo1 from '../fixtures/demo-1-before.json';
import demo1After from '../fixtures/demo-1-after.json';
import aiSecrets from '../fixtures/ai-with-secrets.json';

const PEPPER = 'test-pepper';
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const CTX = { pricesV: PRICES_V, scannerV: SCANNER_V, currency: 'USD' as const, page: 'home' as const };
/** What the browser sends for an anonymous scan: features of the raw export, source anonymous. */
const anonFacts = (wf: unknown, over: Record<string, unknown> = {}): ClassAFacts =>
  extractFeatures(wf as never, scanWorkflow(sanitizeWorkflow(wf as never)), { ...CTX, source: 'anonymous', ...over });
/** What the browser sends along with a saved workflow. */
const savedFacts = (wf: unknown): ClassAFacts => extractFeatures(wf as never, scanWorkflow(sanitizeWorkflow(wf as never)), { ...CTX, page: 'portal', source: 'upload' });

function anon(body: unknown, init: { ip?: string; country?: string; cookie?: string; origin?: string | null } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'cf-connecting-ip': init.ip ?? '203.0.113.9' };
  if (init.origin !== null) headers.Origin = init.origin ?? ORIGIN;
  if (init.cookie) headers.cookie = init.cookie;
  return fetchApi(ORIGIN + '/api/scans/anonymous', {
    method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
    ...(init.country ? { cf: { country: init.country } } : {}),
  });
}
const n = async (sql: string, ...v: unknown[]) => (await env.DB.prepare(`select count(*) as n from ${sql}`).bind(...v).first<{ n: number }>())!.n;
type FactRow = { id: number; source: string; user_id: string | null; workflow_id: string | null; country: string | null; content_hash: string | null; instance_hash: string | null; facts: ClassAFacts & { hashes?: unknown } };
const factRows = async (where = '1=1', ...v: unknown[]) =>
  (await env.DB.prepare(`select id, source, user_id, workflow_id, country, content_hash, instance_hash, facts from scan_facts where ${where} order by id`).bind(...v).all<FactRow>()).results;
type EventRow = { kind: string; user_id: string | null; workflow_id: string | null; props: Record<string, unknown> };
const events = async (where = '1=1', ...v: unknown[]) =>
  (await env.DB.prepare(`select kind, user_id, workflow_id, props from funnel_events where ${where} order by id`).bind(...v).all<EventRow>()).results;
const save = (cookie: string, ...items: { fileName: string; workflow: unknown; facts?: unknown }[]) => call('POST', '/api/workflows', { items, source: 'upload', origin: 'portal' }, cookie);
const saveOne = async (cookie: string, workflow: unknown = demo1, fileName = 'a.json') => {
  const res = await save(cookie, { fileName, workflow: sanitizeWorkflow(clone(workflow) as never) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { saved: { id: string }[] }).saved[0]!.id;
};
const uid = async (email: string) => (await env.DB.prepare('select id from users where email = ?').bind(email).first<{ id: string }>())!.id;

beforeEach(async () => {
  testMailer.reset();
  const objs = await env.FILES.list();
  if (objs.objects.length) await env.FILES.delete(objs.objects.map((o) => o.key));
  for (const t of ['scan_facts', 'funnel_events', 'workflows', 'sessions', 'email_codes', 'rate_events', 'identities', 'users']) await env.DB.prepare(`delete from ${t}`).run();
});

describe('POST /api/scans/anonymous: class A rejects text', () => {
  const good = () => anonFacts(demo1);
  it('accepts valid facts: 204, stored with the country from CF-IPCountry and no user', async () => {
    const f = good();
    const res = await anon({ facts: [f] }, { country: 'ES' });
    expect(res.status).toBe(204);
    const rows = await factRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'anonymous', user_id: null, workflow_id: null, country: 'ES' });
    expect(rows[0]!.facts.outcome.country).toBe('ES');
    expect(rows[0]!.facts.workflow.nodeCount).toBe(f.workflow.nodeCount);
  });

  it('stores only peppered hashes: the browser hashes never reach the table', async () => {
    const wf = clone(demo1) as Record<string, unknown>;
    wf.meta = { instanceId: 'instance-secret-123' };
    const f = anonFacts(wf);
    expect(f.hashes.instance).toBe(sha256Hex('instance:instance-secret-123'));
    expect((await anon({ facts: [f] })).status).toBe(204);
    const [row] = await factRows();
    expect(row!.content_hash).toBe(pepperHash(PEPPER, f.hashes.content));
    expect(row!.instance_hash).toBe(pepperHash(PEPPER, f.hashes.instance));
    expect(row!.content_hash).not.toBe(f.hashes.content);
    const dump = JSON.stringify(row);
    expect(dump).not.toContain(f.hashes.content!);
    expect(dump).not.toContain(f.hashes.instance!);
    expect(dump).not.toContain('instance-secret-123');
  });

  it('a missing country header stores null; XX is not a place', async () => {
    await anon({ facts: [good()] });
    await anon({ facts: [good()] }, { country: 'XX' });
    expect((await factRows()).map((r) => r.country)).toEqual([null, null]);
  });

  it('the browser cannot set the country or a different source', async () => {
    const claimed = anonFacts(demo1, { country: 'FR' });
    expect(claimed.outcome.country).toBe('FR');
    expect((await anon({ facts: [claimed] }, { country: 'DE' })).status).toBe(204);
    expect((await factRows())[0]!.country).toBe('DE');
    const upload = anonFacts(demo1, { source: 'upload' });
    expect((await anon({ facts: [upload] })).status).toBe(400);
  });

  it('rejects text and anything outside the schema with 400 and stores nothing', async () => {
    const mut = (fn: (f: any) => void) => { const f = clone(good()) as any; fn(f); return f; };
    const cases: Record<string, unknown> = {
      'string in a numeric field': mut((f) => { f.workflow.nodeCount = 'twelve'; }),
      'unknown model': mut((f) => { f.aiNodes[0].model = 'acme-internal-model-v7'; }),
      'node name as a node type key': mut((f) => { f.workflow.nodeTypes['Send invoice to Acme GmbH'] = 1; }),
      'url as a model': mut((f) => { f.aiNodes[0].model = 'https://api.acme.io/v1'; }),
      'prompt text in a language field': mut((f) => { f.prompts[0].language = 'Summarise this customer email and reply'; }),
      'extra key at the top': mut((f) => { f.workflowName = 'Acme invoices'; }),
      'extra key inside workflow': mut((f) => { f.workflow.name = 'Acme invoices'; }),
      'unknown rules version': mut((f) => { f.scannerV = 'v-secret'; }),
      'hash that is not a hash': mut((f) => { f.hashes.instance = 'my-instance-id'; }),
      'country as a city': mut((f) => { f.outcome.country = 'Madrid'; }),
      'a missing field': mut((f) => { delete f.workflow.depth; }),
      'not an object': 'hello',
      'null': null,
    };
    for (const [name, bad] of Object.entries(cases)) expect((await anon({ facts: [bad] })).status, name).toBe(400);
    expect(await n('scan_facts')).toBe(0);
  });

  it('a body with other keys, no facts, or a non-array is 400; so is an empty list', async () => {
    for (const body of [{ facts: [good()], email: 'x@y.io' }, { workflows: 1, hotspots: 2, sizes: 'M', aiNodes: 1 }, { facts: good() }, { facts: [] }, [good()], 'not json', '']) {
      expect((await anon(body)).status, JSON.stringify(body)?.slice(0, 40)).toBe(400);
    }
    expect(await n('scan_facts')).toBe(0);
  });

  it('50 items are fine, 51 are 400 and nothing of that request is stored', async () => {
    const f = good();
    expect((await anon({ facts: Array.from({ length: 50 }, () => f) })).status).toBe(204);
    expect(await n('scan_facts')).toBe(50);
    expect((await anon({ facts: Array.from({ length: 51 }, () => f) }, { ip: '203.0.113.10' })).status).toBe(400);
    expect(await n('scan_facts')).toBe(50);
  });

  it('a body over 256 KB is 413, before it is parsed (content-length or not)', async () => {
    const big = JSON.stringify({ facts: [good()], pad: 'x'.repeat(300_000) });
    const res = await anon(big);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'too_large' });
    const noLen = await fetchApi(ORIGIN + '/api/scans/anonymous', {
      method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.11' },
      body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } }), duplex: 'half',
    } as RequestInit);
    expect(noLen.status).toBe(413);
    expect(await n('scan_facts')).toBe(0);
  });

  it('is same-origin only', async () => {
    expect((await anon({ facts: [good()] }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await anon({ facts: [good()] }, { origin: null })).status).toBe(403);
    expect(await n('scan_facts')).toBe(0);
  });

  it('a signed-in visitor stores nothing here: the saved workflow carries the facts', async () => {
    const { cookie } = await signIn();
    expect((await anon({ facts: [good()] }, { cookie })).status).toBe(204);
    expect(await n('scan_facts')).toBe(0);
  });
});

describe('POST /api/scans/anonymous: V10 rate limit', () => {
  it('30 per 10 minutes per network, then 429 JSON with Retry-After; another network is not affected', async () => {
    const body = { facts: [anonFacts(demo1)] };
    for (let i = 0; i < 30; i++) expect((await anon(body, { ip: '198.51.100.77' })).status, `request ${i + 1}`).toBe(204);
    const res = await anon(body, { ip: '198.51.100.77' });
    expect(res.status).toBe(429);
    const j = (await res.json()) as { error: string; retryAfter: number };
    expect(j.error).toBe('too_many');
    expect(j.retryAfter).toBeGreaterThan(0);
    expect(Number(res.headers.get('retry-after'))).toBe(j.retryAfter);
    expect(await n('scan_facts')).toBe(30);
    expect((await anon(body, { ip: '198.51.100.78' })).status).toBe(204);
  });

  it('a window older than 10 minutes no longer counts', async () => {
    const body = { facts: [anonFacts(demo1)] };
    for (let i = 0; i < 30; i++) await anon(body, { ip: '198.51.100.90' });
    expect((await anon(body, { ip: '198.51.100.90' })).status).toBe(429);
    await env.DB.prepare('update rate_events set at = at - ?').bind(11 * 60_000).run();
    expect((await anon(body, { ip: '198.51.100.90' })).status).toBe(204);
  });

  it('shares the network key with the IPv6 /64 reduction used for codes', async () => {
    const body = { facts: [anonFacts(demo1)] };
    for (let i = 0; i < 30; i++) await anon(body, { ip: `2001:db8:1:2:${i}::1` });
    expect((await anon(body, { ip: '2001:db8:1:2:ffff::9' })).status).toBe(429);
  });
});

describe('saved workflows write scan_facts (recomputed in the API)', () => {
  it('facts match extractFeatures of the stored copy, linked to the user and the workflow', async () => {
    const { email, cookie } = await signIn();
    const id = await saveOne(cookie, demo1);
    const rows = await factRows();
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({ source: 'upload', user_id: await uid(email), workflow_id: id });
    const stored = JSON.parse(await (await env.FILES.get((await env.DB.prepare('select r2_key as k from workflows where id = ?').bind(id).first<{ k: string }>())!.k))!.text());
    const want = extractFeatures(stored, scanWorkflow(stored), { pricesV: PRICES_V, scannerV: SCANNER_V, currency: 'USD', page: 'portal', source: 'upload', country: null });
    const { hashes, ...rest } = want;
    expect(row.facts).toEqual(JSON.parse(JSON.stringify(rest)));
    expect(row.content_hash).toBe(pepperHash(PEPPER, hashes.content));
    expect(row.instance_hash).toBeNull();
    expect(classAFactsSchema.safeParse({ ...row.facts, hashes: { content: null, instance: null } }).success).toBe(true);
  });

  it('country comes from the request header, never from the body', async () => {
    const { cookie } = await signIn();
    const res = await fetchApi(ORIGIN + '/api/workflows', {
      method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', cookie, 'cf-connecting-ip': '203.0.113.50' }, cf: { country: 'PT' },
      body: JSON.stringify({ items: [{ fileName: 'a.json', workflow: sanitizeWorkflow(clone(demo1) as never), facts: savedFacts(demo1) }], source: 'upload', origin: 'portal' }),
    } as RequestInit);
    expect(res.status).toBe(200);
    const [row] = await factRows();
    expect(row!.country).toBe('PT');
    expect(row!.facts.outcome.country).toBe('PT');
  });

  it('AG2: errorWorkflowSet and the instance hash come from the browser facts; everything else is recomputed', async () => {
    const { cookie } = await signIn();
    const raw = clone(demo1) as Record<string, any>;
    raw.settings = { errorWorkflow: 'wf-errors-1' };
    raw.meta = { instanceId: 'instance-abc' };
    const sent = clone(savedFacts(raw)) as any;
    expect(sent.workflow.errorWorkflowSet).toBe(true);
    // Doctored numbers must not be believed.
    sent.workflow.nodeCount = 999;
    sent.outcome.hotspots = [];
    sent.workflow.size = 'L';
    const res = await save(cookie, { fileName: 'a.json', workflow: sanitizeWorkflow(clone(raw) as never), facts: sent });
    expect(res.status).toBe(200);
    const [row] = await factRows();
    expect(row!.facts.workflow.errorWorkflowSet).toBe(true);
    expect(row!.instance_hash).toBe(pepperHash(PEPPER, sha256Hex('instance:instance-abc')));
    expect(row!.facts.workflow.nodeCount).toBe(sanitizeWorkflow(clone(raw) as never).nodes.length);
    expect(row!.facts.workflow.size).toBe('M');
    expect(row!.facts.outcome.hotspots.length).toBe(3);
    expect(JSON.stringify(row)).not.toContain('instance-abc');
    expect(JSON.stringify(row)).not.toContain(sha256Hex('instance:instance-abc'));
  });

  it('without browser facts the two raw-export fields are false and null', async () => {
    const { cookie } = await signIn();
    await saveOne(cookie, demo1);
    const [row] = await factRows();
    expect(row!.facts.workflow.errorWorkflowSet).toBe(false);
    expect(row!.instance_hash).toBeNull();
  });

  it('AP2: browser facts that fail the schema are dropped: the save succeeds, the facts row has errorWorkflowSet false and no instance hash', async () => {
    const { cookie } = await signIn();
    const raw = clone(demo1) as Record<string, any>;
    raw.settings = { errorWorkflow: 'e1' };
    raw.meta = { instanceId: 'inst-bad' };
    const bad = clone(savedFacts(raw)) as any;
    bad.workflow.nodeTypes['My secret node'] = 1;
    const extra = { ...clone(savedFacts(raw)), workflowName: 'x' };
    for (const facts of [bad, extra, 'text', 5]) {
      const res = await save(cookie, { fileName: `a${Math.random()}.json`, workflow: { ...sanitizeWorkflow(clone(raw) as never), id: `w${Math.random()}` }, facts });
      expect(res.status).toBe(200);
    }
    expect(await n('workflows')).toBe(4);
    const rows = await factRows();
    expect(rows).toHaveLength(4);
    for (const r of rows) {
      expect(r.facts.workflow.errorWorkflowSet).toBe(false);
      expect(r.instance_hash).toBeNull();
    }
    expect(JSON.stringify(rows)).not.toContain('My secret node');
  });

  it('a replaced workflow writes a new fact row for the same workflow id; rescan too, carrying the two raw-export fields', async () => {
    const { cookie } = await signIn();
    const raw = clone(aiSecrets) as Record<string, any>;
    raw.settings = { errorWorkflow: 'e1' };
    raw.meta = { instanceId: 'inst-9' };
    const res = await save(cookie, { fileName: 'a.json', workflow: sanitizeWorkflow(clone(raw) as never), facts: savedFacts(raw) });
    const id = ((await res.json()) as { saved: { id: string }[] }).saved[0]!.id;
    expect(await n('scan_facts')).toBe(1);
    expect((await call('POST', `/api/workflows/${id}/rescan`, undefined, cookie)).status).toBe(200);
    const rows = await factRows('workflow_id = ?', id);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.facts.workflow.errorWorkflowSet).toBe(true);
    expect(rows[1]!.instance_hash).toBe(rows[0]!.instance_hash);
    expect(rows[1]!.instance_hash).not.toBeNull();
    await save(cookie, { fileName: 'b.json', workflow: sanitizeWorkflow(clone(raw) as never) });
    expect(await n('scan_facts where workflow_id = ?', id)).toBe(3);
  });

  it('the rows hold no names, prompts or urls', async () => {
    const { cookie } = await signIn();
    await saveOne(cookie, aiSecrets, 'Acme-secret-invoices.json');
    const dump = JSON.stringify(await factRows());
    const wf = JSON.stringify(aiSecrets);
    for (const m of wf.matchAll(/"name":"([^"]{4,})"/g)) expect(dump).not.toContain(m[1]!);
    expect(dump).not.toMatch(/https?:\/\//);
    expect(dump).not.toContain('Acme-secret');
  });
});

describe('funnel events', () => {
  it('a saved workflow writes scan_done with size and counts only', async () => {
    const { email, cookie } = await signIn();
    const id = await saveOne(cookie, demo1);
    const ev = await events("kind = 'scan_done'");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ user_id: await uid(email), workflow_id: id });
    expect(ev[0]!.props).toMatchObject({ size: 'M', hotspots: 3, origin: 'portal', replaced: false });
    expect(Object.keys(ev[0]!.props).sort()).toEqual(['aiNodes', 'hotspots', 'origin', 'replaced', 'size']);
  });

  it('code request and confirmation write code_requested and code_confirmed', async () => {
    const { email } = await signIn();
    const req = await events("kind = 'code_requested'");
    expect(req).toHaveLength(1);
    expect(req[0]).toMatchObject({ user_id: null, props: { purpose: 'sign-in' } });
    const ok = await events("kind = 'code_confirmed'");
    expect(ok).toHaveLength(1);
    expect(ok[0]).toMatchObject({ user_id: await uid(email), props: { created: true } });
    expect(JSON.stringify(await events())).not.toContain(email);
  });

  it('POST /api/events takes only report_opened and dollars_used', async () => {
    const { email, cookie } = await signIn();
    const id = await saveOne(cookie);
    expect((await call('POST', '/api/events', { kind: 'report_opened', workflowId: id }, cookie)).status).toBe(204);
    expect((await call('POST', '/api/events', { kind: 'dollars_used', workflowId: id }, cookie)).status).toBe(204);
    expect((await call('POST', '/api/events', { kind: 'report_opened' }, cookie)).status).toBe(204);
    const ev = await events("kind in ('report_opened', 'dollars_used')");
    expect(ev.map((e) => [e.kind, e.workflow_id])).toEqual([['report_opened', id], ['dollars_used', id], ['report_opened', null]]);
    expect(ev.every((e) => e.user_id !== null)).toBe(true);
    expect(email).toBeTruthy();
  });

  it('everything else is 400, and so are extra keys, free text and non-string kinds', async () => {
    const { cookie } = await signIn();
    const id = await saveOne(cookie);
    const before = await n('funnel_events');
    for (const body of [
      { kind: 'scan_done' }, { kind: 'code_confirmed' }, { kind: 'paid' }, { kind: 'use_case_set' }, { kind: 'order_opened' },
      { kind: 'report_opened', props: { a: 1 } }, { kind: 'report_opened', workflowId: id, note: 'hi' }, { kind: 5 }, {}, [], 'x',
      { kind: 'report_opened', workflowId: 5 }, { kind: 'report_opened', workflowId: 'a'.repeat(100) },
    ]) expect((await call('POST', '/api/events', body, cookie)).status, JSON.stringify(body)).toBe(400);
    expect(await n('funnel_events')).toBe(before);
  });

  it('needs a session; a workflow the caller does not own is 404', async () => {
    const a = await signIn();
    const b = await signIn();
    const id = await saveOne(a.cookie);
    expect((await call('POST', '/api/events', { kind: 'report_opened' })).status).toBe(401);
    expect((await call('POST', '/api/events', { kind: 'report_opened', workflowId: id }, b.cookie)).status).toBe(404);
    expect((await call('POST', '/api/events', { kind: 'report_opened', workflowId: 'nope' }, a.cookie)).status).toBe(404);
    expect(await n("funnel_events where kind = 'report_opened'")).toBe(0);
  });

  it('is same-origin only', async () => {
    const { cookie } = await signIn();
    const res = await fetchApi(ORIGIN + '/api/events', { method: 'POST', headers: { Origin: 'https://evil.example', 'content-type': 'application/json', cookie }, body: JSON.stringify({ kind: 'report_opened' }) });
    expect(res.status).toBe(403);
  });
});

describe('use case: "What does this workflow do?"', () => {
  it('the save response carries the use case already chosen (a re-upload keeps it), for the owner only', async () => {
    const { cookie } = await signIn();
    const first = await save(cookie, { fileName: 'a.json', workflow: sanitizeWorkflow(clone(demo1) as never) });
    const one = ((await first.json()) as { saved: { id: string; useCase: string | null }[] }).saved[0]!;
    expect(one.useCase).toBeNull();
    expect((await call('PATCH', `/api/workflows/${one.id}`, { useCase: 'sales_outreach' }, cookie)).status).toBe(200);
    const again = await save(cookie, { fileName: 'a.json', workflow: sanitizeWorkflow(clone(demo1) as never) });
    const body = (await again.json()) as { saved: { id: string; useCase: string | null }[]; replaced: string[] };
    expect(body.replaced).toEqual([one.id]);
    expect(body.saved[0]).toMatchObject({ id: one.id, useCase: 'sales_outreach' });
    // Another account's save never sees it.
    const other = await signIn();
    const theirs = (await (await save(other.cookie, { fileName: 'a.json', workflow: sanitizeWorkflow(clone(demo1) as never) })).json()) as { saved: { id: string; useCase: string | null }[] };
    expect(theirs.saved[0]!.useCase).toBeNull();
  });

  const KEYS = ['support_inbox', 'lead_qualification', 'sales_outreach', 'content_generation', 'research_summaries', 'data_enrichment', 'internal_assistant', 'document_processing', 'monitoring_alerts', 'other'];

  it('saves each key of the enum, writes a use_case_set event, returns it on GET, and null clears it', async () => {
    const { email, cookie } = await signIn();
    const id = await saveOne(cookie);
    expect(((await (await call('GET', `/api/workflows/${id}`, undefined, cookie)).json()) as { useCase: string | null }).useCase).toBeNull();
    for (const k of KEYS) {
      const res = await call('PATCH', `/api/workflows/${id}`, { useCase: k }, cookie);
      expect(res.status, k).toBe(200);
      expect(await res.json()).toMatchObject({ id, useCase: k });
    }
    expect((await env.DB.prepare('select use_case as u from workflows where id = ?').bind(id).first<{ u: string }>())!.u).toBe('other');
    const ev = await events("kind = 'use_case_set'");
    expect(ev).toHaveLength(KEYS.length);
    expect(ev[0]).toMatchObject({ user_id: await uid(email), workflow_id: id, props: { useCase: 'support_inbox' } });
    const cleared = await call('PATCH', `/api/workflows/${id}`, { useCase: null }, cookie);
    expect(await cleared.json()).toMatchObject({ useCase: null });
    expect((await env.DB.prepare('select use_case as u from workflows where id = ?').bind(id).first<{ u: string | null }>())!.u).toBeNull();
    expect(((await (await call('GET', `/api/workflows/${id}`, undefined, cookie)).json()) as { useCase: string | null }).useCase).toBeNull();
  });

  it('anything else is 400 and changes nothing; only the owner may set it', async () => {
    const a = await signIn();
    const b = await signIn();
    const id = await saveOne(a.cookie);
    await call('PATCH', `/api/workflows/${id}`, { useCase: 'support_inbox' }, a.cookie);
    for (const bad of ['Support inbox', 'billing', '', ' support_inbox', 5, true, ['other'], {}, 'x'.repeat(5000)]) {
      expect((await call('PATCH', `/api/workflows/${id}`, { useCase: bad }, a.cookie)).status, JSON.stringify(bad)?.slice(0, 30)).toBe(400);
    }
    expect((await env.DB.prepare('select use_case as u from workflows where id = ?').bind(id).first<{ u: string }>())!.u).toBe('support_inbox');
    expect(await n("funnel_events where kind = 'use_case_set'")).toBe(1);
    expect((await call('PATCH', `/api/workflows/${id}`, { useCase: 'other' }, b.cookie)).status).toBe(404);
    expect((await call('PATCH', `/api/workflows/${id}`, { useCase: 'other' })).status).toBe(401);
  });

  it('combines with the dollar inputs in one PATCH', async () => {
    const { cookie } = await signIn();
    const id = await saveOne(cookie);
    const res = await call('PATCH', `/api/workflows/${id}`, { runsPerMonth: 1000, useCase: 'lead_qualification' }, cookie);
    expect(await res.json()).toMatchObject({ runsPerMonth: 1000, useCase: 'lead_qualification' });
  });

  it('the database refuses a value outside the list', async () => {
    const { cookie } = await signIn();
    const id = await saveOne(cookie);
    await expect(env.DB.prepare("update workflows set use_case = 'something' where id = ?").bind(id).run()).rejects.toThrow();
  });
});

describe('deleting the account unlinks the facts and events', () => {
  it('sets user_id and workflow_id to null on both tables, keeps the class-A rows, and the user goes', async () => {
    const a = await signIn();
    const b = await signIn();
    const idA = await saveOne(a.cookie, demo1);
    const idB = await saveOne(b.cookie, demo1After, 'b.json');
    await call('POST', '/api/events', { kind: 'report_opened', workflowId: idA }, a.cookie);
    await call('PATCH', `/api/workflows/${idA}`, { useCase: 'other' }, a.cookie);
    const userA = await uid(a.email);
    const factsBefore = await n('scan_facts');
    const eventsBefore = await n('funnel_events');
    expect(await n('scan_facts where user_id = ?', userA)).toBe(1);
    expect(await n('funnel_events where user_id = ?', userA)).toBeGreaterThan(2);

    expect((await call('DELETE', '/api/me', undefined, a.cookie)).status).toBe(204);

    expect(await n('scan_facts where user_id = ? or workflow_id = ?', userA, idA)).toBe(0);
    expect(await n('funnel_events where user_id = ? or workflow_id = ?', userA, idA)).toBe(0);
    expect(await n('scan_facts')).toBe(factsBefore);
    expect(await n('funnel_events')).toBe(eventsBefore);
    expect(await n('scan_facts where user_id is null')).toBe(1);
    expect(await n('users where id = ?', userA)).toBe(0);
    // The other account keeps its links.
    expect(await n('scan_facts where workflow_id = ?', idB)).toBe(1);
    expect(await n('funnel_events where workflow_id = ?', idB)).toBeGreaterThan(0);
  });

  it('deleteAccount (the retention job path) does the same, and nulls order_id', async () => {
    const a = await signIn();
    const id = await saveOne(a.cookie);
    const userA = await uid(a.email);
    await env.DB.prepare("insert into funnel_events (at, user_id, workflow_id, order_id, kind) values (?, ?, ?, 'ord1', 'order_opened')").bind(Date.now(), userA, id).run();
    expect(await deleteAccount(env, userA)).toBe(true);
    expect(await n("funnel_events where kind = 'order_opened' and order_id is null and user_id is null and workflow_id is null")).toBe(1);
    expect(await n('scan_facts where user_id is null and workflow_id is null')).toBe(1);
  });

  it('deleting one workflow keeps its facts and events, unlinked from the workflow', async () => {
    const a = await signIn();
    const id = await saveOne(a.cookie);
    expect((await call('DELETE', `/api/workflows/${id}`, undefined, a.cookie)).status).toBe(204);
    expect(await n('scan_facts where workflow_id is null and user_id is not null')).toBe(1);
  });
});

describe('analytics_objected (V9)', () => {
  // The events of the sign-in before the objection stay (by hand, an objection also unlinks them: see the launch doc); clear them to see what is new.
  const object = async (email: string) => {
    await env.DB.prepare('update users set analytics_objected = true where email = ?').bind(email).run();
    await env.DB.prepare('delete from funnel_events').run();
  };

  it('writes no scan_facts and no funnel_events with that id; saving, the report and rescan keep working', async () => {
    const a = await signIn();
    await object(a.email);
    const before = { f: await n('scan_facts'), e: await n('funnel_events') };
    const res = await save(a.cookie, { fileName: 'a.json', workflow: sanitizeWorkflow(clone(demo1) as never), facts: savedFacts(demo1) });
    expect(res.status).toBe(200);
    const { saved } = (await res.json()) as { saved: { id: string; hotspots: number }[] };
    expect(saved[0]!.hotspots).toBe(3);
    const id = saved[0]!.id;
    const detail = await call('GET', `/api/workflows/${id}`, undefined, a.cookie);
    expect(detail.status).toBe(200);
    expect(((await detail.json()) as { result: { hotspots: unknown[] } }).result.hotspots).toHaveLength(3);
    expect((await call('POST', `/api/workflows/${id}/rescan`, undefined, a.cookie)).status).toBe(200);
    expect((await call('PATCH', `/api/workflows/${id}`, { runsPerMonth: 100 }, a.cookie)).status).toBe(200);
    expect((await call('PATCH', `/api/workflows/${id}`, { useCase: 'other' }, a.cookie)).status).toBe(200);
    expect((await call('POST', '/api/events', { kind: 'report_opened', workflowId: id }, a.cookie)).status).toBe(204);
    expect((await anon({ facts: [anonFacts(demo1)] }, { cookie: a.cookie })).status).toBe(204);
    expect(await n('scan_facts')).toBe(before.f);
    expect(await n('funnel_events')).toBe(before.e);
    expect(await n('scan_facts where user_id = ?', await uid(a.email))).toBe(0);
    expect(await n('funnel_events where user_id = ?', await uid(a.email))).toBe(0);
  });

  it('signing in again for an objected account writes no code_confirmed; another account still does', async () => {
    const a = await signIn();
    await object(a.email);
    await env.DB.prepare('delete from rate_events').run();
    const ip = '198.51.100.201';
    await fetchApi(ORIGIN + '/api/auth/code', { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ email: a.email, purpose: 'sign-in' }) });
    const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
    const res = await fetchApi(ORIGIN + '/api/auth/verify', { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ email: a.email, code: m[1]! + m[2]! }) });
    expect(res.status).toBe(200);
    expect(await n('funnel_events where user_id = ?', await uid(a.email))).toBe(0);
    const b = await signIn();
    expect(await n('funnel_events where user_id = ?', await uid(b.email))).toBe(1);
  });
});
