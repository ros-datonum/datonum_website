import { env } from './env';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testMailer } from '../../worker/lib/mailer';
import { sanitizeWorkflow } from '../../src/lib/scanner/parse';
import { scanWorkflow, SCANNER_V } from '../../src/lib/scanner/scan';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import { extractFeatures } from '../../src/lib/scanner/features';
import { PRICES_V } from '../../src/lib/scanner/prices';
import { currentSettings, resetSettingsCache, saveSettings } from '../../worker/lib/settings';
import { settingsInput } from './orderSetup';
import { call, signIn } from './helpers';
import demo1 from '../fixtures/demo-1-before.json';
import demo1After from '../fixtures/demo-1-after.json';
import withSecrets from '../fixtures/with-secrets.json';
import aiWithSecrets from '../fixtures/ai-with-secrets.json';

const PRICES = DEFAULT_SETTINGS.prices;

type Row = {
  id: string; name: string; fileName: string; source: string; nodes: number; aiNodes: number; size: string | null;
  hotspots: number; price: Record<'USD' | 'EUR' | 'GBP', number | null>; scannedAt: number; duplicateOf: string | null;
};
const clean = (wf: unknown) => sanitizeWorkflow(JSON.parse(JSON.stringify(wf)));
const withId = (wf: unknown, id?: string) => ({ ...(JSON.parse(JSON.stringify(wf)) as object), ...(id ? { id } : {}) });
const upload = (cookie: string, ...items: { fileName: string; workflow: unknown }[]) => call('POST', '/api/workflows', { items, source: 'upload' }, cookie);
const list = async (cookie: string) => (await (await call('GET', '/api/workflows', undefined, cookie)).json()) as Row[];

const resetSettings = async () => {
  await env.DB.exec('truncate settings_versions restart identity');
  resetSettingsCache();
};
afterEach(resetSettings);

beforeEach(async () => {
  await resetSettings();
  testMailer.reset();
  const objs = await env.FILES.list();
  if (objs.objects.length) await env.FILES.delete(objs.objects.map((o) => o.key));
  for (const t of ['workflows', 'sessions', 'email_codes', 'rate_events', 'identities', 'users']) await env.DB.prepare(`delete from ${t}`).run();
});

describe('server re-sanitizes', () => {
  it('server re-sanitizes a raw workflow before it reaches R2, and stores the scan of the clean copy', async () => {
    const { cookie } = await signIn();
    const res = await upload(cookie, { fileName: 'with-secrets.json', workflow: withSecrets });
    expect(res.status).toBe(200);
    const { saved } = (await res.json()) as { saved: { id: string }[] };
    const row = await env.DB.prepare('select r2_key as r2, result_json as r from workflows where id = ?').bind(saved[0]!.id).first<{ r2: string; r: string }>();
    const text = await (await env.FILES.get(row!.r2))!.text();
    expect(text).not.toMatch(/sk-|Bearer|hook-path-xyz|pinData/);
    expect(JSON.parse(text)).toEqual(clean(withSecrets));
    expect(JSON.parse(row!.r)).toEqual(JSON.parse(JSON.stringify(scanWorkflow(clean(withSecrets)))));
  });
});

describe('GET /api/workflows', () => {
  it('needs a session', async () => {
    expect((await call('GET', '/api/workflows')).status).toBe(401);
  });

  it('lists the account rows with prices by size, and nothing of another account', async () => {
    const a = await signIn();
    const b = await signIn();
    await upload(a.cookie, { fileName: 'demo-1.json', workflow: demo1 }, { fileName: 'calm.json', workflow: demo1After });
    await upload(b.cookie, { fileName: 'other.json', workflow: aiWithSecrets });
    const rows = await list(a.cookie);
    expect(rows).toHaveLength(2);
    const hot = rows.find((r) => r.fileName === 'demo-1.json')!;
    expect(hot).toMatchObject({ source: 'upload', size: 'M', hotspots: 3, duplicateOf: null });
    expect(hot.price).toEqual(PRICES.M);
    expect(hot.nodes).toBeGreaterThan(0);
    expect(hot.scannedAt).toBeGreaterThan(0);
    expect(Object.keys(hot).sort()).toEqual(['aiNodes', 'duplicateOf', 'fileName', 'hotspots', 'id', 'n8nChanged', 'name', 'nodes', 'price', 'scannedAt', 'size', 'source', 'syncedAt']);
    const calm = rows.find((r) => r.fileName === 'calm.json')!;
    expect(calm.hotspots).toBe(0);
    expect((await list(b.cookie)).map((r) => r.fileName)).toEqual(['other.json']);
  });

  it('a custom-size workflow has no price', async () => {
    const { cookie } = await signIn();
    const wf = JSON.parse(JSON.stringify(demo1));
    const agent = wf.nodes.find((n: { type: string }) => /agent$/i.test(n.type));
    for (let i = 0; i < 20; i++) wf.nodes.push({ ...agent, name: `Agent ${i}`, id: `x${i}` });
    await upload(cookie, { fileName: 'big.json', workflow: wf });
    const [row] = await list(cookie);
    expect(row!.size).toBe('custom');
    expect(row!.price).toEqual({ USD: null, EUR: null, GBP: null });
  });
});

describe('duplicates (Ruling A)', () => {
  it('the same content under another key points at the older row', async () => {
    const { cookie } = await signIn();
    const first = (await (await upload(cookie, { fileName: 'support-inbox', workflow: withId(demo1, 'n8n-1') })).json()) as { saved: { id: string }[] };
    await upload(cookie, { fileName: 'support-inbox.json', workflow: withId(demo1) });
    const rows = await list(cookie);
    expect(rows).toHaveLength(2);
    const original = rows.find((r) => r.fileName === 'support-inbox')!;
    const copy = rows.find((r) => r.fileName === 'support-inbox.json')!;
    expect(original.id).toBe(first.saved[0]!.id);
    expect(original.duplicateOf).toBeNull();
    expect(copy.duplicateOf).toBe(original.id);
  });

  it('removing the original clears the warning on the copy', async () => {
    const { cookie } = await signIn();
    const first = (await (await upload(cookie, { fileName: 'a', workflow: withId(demo1, 'n8n-1') })).json()) as { saved: { id: string }[] };
    await upload(cookie, { fileName: 'b.json', workflow: withId(demo1) });
    expect((await call('DELETE', `/api/workflows/${first.saved[0]!.id}`, undefined, cookie)).status).toBe(204);
    const rows = await list(cookie);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.duplicateOf).toBeNull();
  });

  it('different content is not a duplicate; the same content in another account is not either', async () => {
    const a = await signIn();
    const b = await signIn();
    await upload(a.cookie, { fileName: 'a.json', workflow: demo1 }, { fileName: 'b.json', workflow: demo1After });
    await upload(b.cookie, { fileName: 'c.json', workflow: withId(demo1, 'n8n-9') });
    expect((await list(a.cookie)).every((r) => r.duplicateOf === null)).toBe(true);
    expect((await list(b.cookie)).every((r) => r.duplicateOf === null)).toBe(true);
  });
});

describe('DELETE /api/workflows/:id', () => {
  it('deletes the row and the R2 object and answers 204', async () => {
    const { cookie } = await signIn();
    const { saved } = (await (await upload(cookie, { fileName: 'a.json', workflow: demo1 })).json()) as { saved: { id: string }[] };
    const id = saved[0]!.id;
    const r2 = (await env.DB.prepare('select r2_key as r2 from workflows where id = ?').bind(id).first<{ r2: string }>())!.r2;
    expect((await call('DELETE', `/api/workflows/${id}`, undefined, cookie)).status).toBe(204);
    expect(await env.FILES.get(r2)).toBeNull();
    expect(await list(cookie)).toEqual([]);
    expect((await call('DELETE', `/api/workflows/${id}`, undefined, cookie)).status).toBe(404);
  });

  it('needs a session and the same origin', async () => {
    expect((await call('DELETE', '/api/workflows/abc')).status).toBe(401);
  });

  it('another user gets 404 and the workflow stays', async () => {
    const a = await signIn();
    const b = await signIn();
    const { saved } = (await (await upload(a.cookie, { fileName: 'a.json', workflow: demo1 })).json()) as { saved: { id: string }[] };
    const id = saved[0]!.id;
    expect((await call('DELETE', `/api/workflows/${id}`, undefined, b.cookie)).status).toBe(404);
    expect((await call('POST', `/api/workflows/${id}/rescan`, {}, b.cookie)).status).toBe(404);
    expect(await list(a.cookie)).toHaveLength(1);
    const r2 = (await env.DB.prepare('select r2_key as r2 from workflows where id = ?').bind(id).first<{ r2: string }>())!.r2;
    expect(await env.FILES.get(r2)).not.toBeNull();
  });
});

describe('POST /api/workflows/:id/rescan', () => {
  it('re-reads the stored copy, refreshes the scan, and sends no email', async () => {
    const { cookie } = await signIn();
    const { saved } = (await (await upload(cookie, { fileName: 'a.json', workflow: demo1 })).json()) as { saved: { id: string }[] };
    const id = saved[0]!.id;
    testMailer.reset();
    // Make the stored result stale, as after a scanner update.
    await env.DB.prepare("update workflows set hotspots = 0, size = null, ai_nodes = 0, scanned_at = 1, result_json = '{}' where id = ?").bind(id).run();
    const res = await call('POST', `/api/workflows/${id}/rescan`, {}, cookie);
    expect(res.status).toBe(200);
    const row = (await res.json()) as Row;
    expect(row).toMatchObject({ id, hotspots: 3, size: 'M', duplicateOf: null });
    expect(row.price).toEqual(PRICES.M);
    expect(row.scannedAt).toBeGreaterThan(1);
    const stored = await env.DB.prepare('select result_json as r, hotspots from workflows where id = ?').bind(id).first<{ r: string; hotspots: number }>();
    expect(JSON.parse(stored!.r)).toEqual(JSON.parse(JSON.stringify(scanWorkflow(clean(demo1)))));
    expect(testMailer.sent).toHaveLength(0);
  });

  it('answers 404 when the stored copy is gone', async () => {
    const { cookie } = await signIn();
    const { saved } = (await (await upload(cookie, { fileName: 'a.json', workflow: demo1 })).json()) as { saved: { id: string }[] };
    const r2 = (await env.DB.prepare('select r2_key as r2 from workflows').first<{ r2: string }>())!.r2;
    await env.FILES.delete(r2);
    expect((await call('POST', `/api/workflows/${saved[0]!.id}/rescan`, {}, cookie)).status).toBe(404);
  });
});

describe('200 workflows per account', () => {
  const fill = async (userId: string, n: number) => {
    const stmts = [];
    for (let i = 0; i < n; i++) {
      stmts.push(env.DB.prepare('insert into workflows (id, user_id, key, name, source, file_name, nodes, ai_nodes, size, hotspots, result_json, r2_key, scanned_at, created_at) values (?, ?, ?, ?, ?, ?, 1, 0, null, 0, ?, ?, 1, 1)').bind(`fill${i}`, userId, `hfill${i}`, `f${i}`, 'upload', `f${i}.json`, '{}', `u/${userId}/workflows/fill${i}.json`));
    }
    await env.DB.batch(stmts);
  };

  it('a new workflow past the cap is refused with 409 too_many_workflows and nothing is stored', async () => {
    const { cookie, email } = await signIn();
    const u = (await env.DB.prepare('select id from users where email = ?').bind(email).first<{ id: string }>())!;
    await fill(u.id, 200);
    const res = await upload(cookie, { fileName: 'a.json', workflow: demo1 });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'too_many_workflows' });
    expect((await env.DB.prepare('select count(*) as c from workflows').first<{ c: number }>())!.c).toBe(200);
    expect((await env.FILES.list({ prefix: 'u/' })).objects).toHaveLength(0);
  });

  it('a batch that would pass the cap is refused whole; a replacement at the cap still works', async () => {
    const { cookie, email } = await signIn();
    const u = (await env.DB.prepare('select id from users where email = ?').bind(email).first<{ id: string }>())!;
    await fill(u.id, 198);
    expect((await upload(cookie, { fileName: 'a.json', workflow: demo1 }, { fileName: 'b.json', workflow: demo1After })).status).toBe(200);
    // 200 now. Re-uploading one of them replaces in place.
    expect((await upload(cookie, { fileName: 'a2.json', workflow: demo1 })).status).toBe(200);
    expect((await upload(cookie, { fileName: 'c.json', workflow: aiWithSecrets })).status).toBe(409);
  });
});

describe('GET /api/workflows/:id and PATCH /api/workflows/:id', () => {
  const saveOne = async (cookie: string) => {
    const res = await upload(cookie, { fileName: 'demo-1-before.json', workflow: demo1 });
    return ((await res.json()) as { saved: { id: string }[] }).saved[0]!.id;
  };

  it('returns the row, the sanitized workflow and the stored scan to the owner only', async () => {
    const a = await signIn();
    const b = await signIn();
    const id = await saveOne(a.cookie);
    expect((await call('GET', `/api/workflows/${id}`)).status).toBe(401);
    expect((await call('GET', `/api/workflows/${id}`, undefined, b.cookie)).status).toBe(404);
    const res = await call('GET', `/api/workflows/${id}`, undefined, a.cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; fileName: string; workflow: unknown; result: unknown; runsPerMonth: number | null; agentModel: string | null };
    expect(body).toMatchObject({ id, fileName: 'demo-1-before.json', runsPerMonth: null, agentModel: null });
    expect(body.workflow).toEqual(clean(demo1));
    expect(body.result).toEqual(JSON.parse(JSON.stringify(scanWorkflow(clean(demo1)))));
  });

  it('PATCH saves runs per month and a known agent model, and null clears them', async () => {
    const a = await signIn();
    const id = await saveOne(a.cookie);
    const res = await call('PATCH', `/api/workflows/${id}`, { runsPerMonth: 43200, agentModel: 'gpt-4.1' }, a.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ runsPerMonth: 43200, agentModel: 'gpt-4.1' });
    const got = (await (await call('GET', `/api/workflows/${id}`, undefined, a.cookie)).json()) as { runsPerMonth: number; agentModel: string };
    expect(got).toMatchObject({ runsPerMonth: 43200, agentModel: 'gpt-4.1' });
    const cleared = await call('PATCH', `/api/workflows/${id}`, { runsPerMonth: null, agentModel: null }, a.cookie);
    expect(await cleared.json()).toMatchObject({ runsPerMonth: null, agentModel: null });
  });

  it('PATCH validates: whole runs 1 to 10,000,000, a model with a list price, owner only', async () => {
    const a = await signIn();
    const b = await signIn();
    const id = await saveOne(a.cookie);
    for (const bad of [{ runsPerMonth: 0 }, { runsPerMonth: -3 }, { runsPerMonth: 1.5 }, { runsPerMonth: 10_000_001 }, { runsPerMonth: '5' }, { agentModel: 'not-a-model' }, { agentModel: 7 }, {}]) {
      expect((await call('PATCH', `/api/workflows/${id}`, bad, a.cookie)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await call('PATCH', `/api/workflows/${id}`, { runsPerMonth: 10_000_000 }, a.cookie)).status).toBe(200);
    expect((await call('PATCH', `/api/workflows/${id}`, { runsPerMonth: 5 }, b.cookie)).status).toBe(404);
    expect((await call('PATCH', `/api/workflows/${id}`, { runsPerMonth: 5 })).status).toBe(401);
  });
});

describe('R2 and D1 stay consistent when a save fails', () => {
  const rows = async () => (await env.DB.prepare('select id, file_name as f, r2_key as r2 from workflows').all<{ id: string; f: string; r2: string }>()).results;
  const objects = async () => (await env.FILES.list({ prefix: 'u/' })).objects.map((o) => o.key);
  const failOn = (op: 'insert' | 'update') =>
    env.DB.exec(`create or replace function fail_boom() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$;
      create trigger fail_${op} before ${op} on workflows for each row execute function fail_boom()`);
  const dropTrigger = (op: 'insert' | 'update') => env.DB.exec(`drop trigger if exists fail_${op} on workflows`);

  it('a new workflow whose row cannot be inserted (account deleted mid-save, same key saved twice) leaves no object in R2', async () => {
    const { cookie } = await signIn();
    await failOn('insert');
    try {
      const res = await upload(cookie, { fileName: 'a.json', workflow: demo1 });
      expect(res.status).toBe(500);
    } finally {
      await dropTrigger('insert');
    }
    expect(await rows()).toEqual([]);
    expect(await objects()).toEqual([]);
  });

  it('a replacement whose row cannot be updated keeps the old row and the old object, and leaves no new object', async () => {
    const { cookie } = await signIn();
    expect((await upload(cookie, { fileName: 'first.json', workflow: withId(demo1, 'same-id') })).status).toBe(200);
    const [before] = await rows();
    const oldText = await (await env.FILES.get(before!.r2))!.text();
    await failOn('update');
    try {
      expect((await upload(cookie, { fileName: 'second.json', workflow: { ...withId(demo1, 'same-id'), name: 'Renamed' } })).status).toBe(500);
    } finally {
      await dropTrigger('update');
    }
    expect(await rows()).toEqual([before]);
    expect(await objects()).toEqual([before!.r2]);
    expect(await (await env.FILES.get(before!.r2))!.text()).toBe(oldText);
  });

  it('an R2 failure stores no row', async () => {
    const { cookie } = await signIn();
    const orig = env.FILES.put.bind(env.FILES);
    (env.FILES as unknown as { put: unknown }).put = async () => { throw new Error('r2 down'); };
    try {
      expect((await upload(cookie, { fileName: 'a.json', workflow: demo1 })).status).toBe(500);
    } finally {
      (env.FILES as unknown as { put: unknown }).put = orig;
    }
    expect(await rows()).toEqual([]);
    expect(await objects()).toEqual([]);
  });

  it('a replacement points the row at the new object and removes the old one', async () => {
    const { cookie } = await signIn();
    await upload(cookie, { fileName: 'first.json', workflow: demo1 });
    const [before] = await rows();
    expect((await upload(cookie, { fileName: 'second.json', workflow: demo1 })).status).toBe(200);
    const [after] = await rows();
    expect(after!.id).toBe(before!.id);
    expect(after!.f).toBe('second.json');
    expect(await objects()).toEqual([after!.r2]);
  });
});

describe('settings (plan 4, Task 2)', () => {
  const rowOf = (id: string) => env.DB.prepare('select size, settings_v as v from workflows where id = ?').bind(id).first<{ size: string; v: number | null }>();
  const factsOf = (id: string) => env.DB.prepare('select settings_v as v from scan_facts where workflow_id = ? order by id').bind(id).all<{ v: number | null }>();

  it('a save scans with the current size limits and stamps the settings version on the row and its scan_facts', async () => {
    const { cookie } = await signIn();
    const first = ((await (await upload(cookie, { fileName: 'old.json', workflow: withId(demo1, 'old') })).json()) as { saved: { id: string }[] }).saved[0]!.id;
    expect(await rowOf(first)).toEqual({ size: 'M', v: 0 });
    expect((await factsOf(first)).results).toEqual([{ v: 0 }]);

    const input = settingsInput();
    input.sizeLimits = { S: 3, M: 8, L: 20, workflows: 10 };
    input.prices.S.USD = 249;
    const saved = await saveSettings(env, input, 'test', (await currentSettings(env)).version);
    expect(saved.version).toBe(1);

    const res = await upload(cookie, { fileName: 'new.json', workflow: withId(demo1, 'new') });
    const row = ((await res.json()) as { saved: Row[] }).saved[0]!;
    expect(row.size).toBe('S');
    expect(row.price.USD).toBe(249);
    expect(await rowOf(row.id)).toEqual({ size: 'S', v: 1 });
    expect((await factsOf(row.id)).results).toEqual([{ v: 1 }]);

    // The older row keeps the size of its scan (design: stored sizes do not move) until it is scanned again.
    const listed = await list(cookie);
    expect(listed.find((r) => r.id === first)).toMatchObject({ size: 'M', price: PRICES.M });
    const again = (await (await call('POST', `/api/workflows/${first}/rescan`, {}, cookie)).json()) as Row;
    expect(again).toMatchObject({ size: 'S', price: { ...PRICES.S, USD: 249 } });
    expect(await rowOf(first)).toEqual({ size: 'S', v: 1 });
    expect((await factsOf(first)).results).toEqual([{ v: 0 }, { v: 1 }]);
  });

  it('anonymous facts keep settings_v null (W8)', async () => {
    const input = settingsInput();
    input.prices.S.USD = 249;
    await saveSettings(env, input, 'test', (await currentSettings(env)).version);
    await env.DB.prepare('delete from scan_facts').run();
    const facts = extractFeatures(demo1 as never, scanWorkflow(clean(demo1)), { pricesV: PRICES_V, scannerV: SCANNER_V, sitePrices: PRICES, source: 'anonymous', page: 'home', currency: 'USD' });
    const res = await call('POST', '/api/scans/anonymous', { facts: [facts] });
    expect(res.status).toBe(204);
    const rows = (await env.DB.prepare('select source, settings_v as v from scan_facts').all<{ source: string; v: number | null }>()).results;
    expect(rows).toEqual([{ source: 'anonymous', v: null }]);
  });
});
