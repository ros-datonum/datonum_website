import { env, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { testMailer } from '../../worker/lib/mailer';
import { sanitizeWorkflow, workflowKey } from '../../src/lib/scanner/parse';
import demo1 from '../fixtures/demo-1-before.json';
import demo1After from '../fixtures/demo-1-after.json';
import secrets from '../fixtures/ai-with-secrets.json';

const ORIGIN = 'https://datonum.com';
let n = 0;
const fresh = () => `scan${++n}@acme.io`;

function post(path: string, body: unknown, cookie?: string, origin: string | null = ORIGIN) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (origin) headers.Origin = origin;
  if (cookie) headers.cookie = cookie;
  return SELF.fetch(ORIGIN + path, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

async function signIn(email = fresh()) {
  const ip = `198.51.100.${(++n % 250) + 1}`;
  await SELF.fetch(ORIGIN + '/api/auth/code', { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ email, purpose: 'sign-in' }) });
  const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
  const res = await SELF.fetch(ORIGIN + '/api/auth/verify', { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ email, code: m[1]! + m[2]! }) });
  testMailer.reset();
  return { email, cookie: res.headers.get('set-cookie')!.split(';')[0]! };
}

/** demo 1 with extra agents: 23 AI nodes, size custom, still 3 hotspots. */
const customWorkflow = () => {
  const wf = JSON.parse(JSON.stringify(demo1));
  const agent = wf.nodes.find((n: { type: string }) => /agent$/i.test(n.type));
  for (let i = 0; i < 20; i++) wf.nodes.push({ ...agent, name: `Agent ${i}`, id: `x${i}` });
  return wf;
};
const item = (fileName: string, workflow: unknown) => ({ fileName, workflow: sanitizeWorkflow(workflow as never) });

beforeEach(async () => {
  testMailer.reset();
  const objs = await env.FILES.list();
  if (objs.objects.length) await env.FILES.delete(objs.objects.map((o) => o.key));
  for (const t of ['workflows', 'anon_scans', 'sessions', 'email_codes', 'rate_events', 'identities', 'users']) await env.DB.prepare(`delete from ${t}`).run();
});

describe('POST /api/scans/anonymous', () => {
  const ok = { workflows: 2, hotspots: 4, sizes: 'M,S', aiNodes: 6 };
  it('stores the four numbers and answers 204, no session needed', async () => {
    const res = await post('/api/scans/anonymous', ok);
    expect(res.status).toBe(204);
    const row = await env.DB.prepare('select workflows, hotspots, sizes, ai_nodes as a from anon_scans').first<{ workflows: number; hotspots: number; sizes: string; a: number }>();
    expect(row).toMatchObject({ workflows: 2, hotspots: 4, sizes: 'M,S', a: 6 });
  });
  it('rejects extra keys, wrong types and a cross-origin call', async () => {
    expect((await post('/api/scans/anonymous', { ...ok, email: 'x@y.io' })).status).toBe(400);
    expect((await post('/api/scans/anonymous', { ...ok, workflows: '2' })).status).toBe(400);
    expect((await post('/api/scans/anonymous', { ...ok, sizes: 'M,<script>' })).status).toBe(400);
    expect((await post('/api/scans/anonymous', { workflows: 1 })).status).toBe(400);
    expect((await post('/api/scans/anonymous', ok, undefined, 'https://evil.example')).status).toBe(403);
    const c = await env.DB.prepare('select count(*) as c from anon_scans').first<{ c: number }>();
    expect(c!.c).toBe(0);
  });
});

describe('POST /api/workflows', () => {
  it('needs a session', async () => {
    const res = await post('/api/workflows', { items: [item('a.json', demo1)], source: 'upload', origin: 'scan' });
    expect(res.status).toBe(401);
  });

  it('re-sanitizes and re-scans, stores the row and the R2 object, sends the report email', async () => {
    const { email, cookie } = await signIn();
    // A client that "forgets" to sanitize: the secret must not reach R2.
    const res = await post('/api/workflows', { items: [{ fileName: 'ai-with-secrets.json', workflow: secrets }], source: 'upload', currency: 'EUR', origin: 'scan' }, cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { saved: { id: string; hotspots: number; size: string; fileName: string }[]; replaced: string[] };
    expect(body.replaced).toEqual([]);
    expect(body.saved).toHaveLength(1);
    const row = body.saved[0]!;
    expect(row.hotspots).toBeGreaterThan(0);
    const stored = await env.DB.prepare('select key, r2_key as r2, hotspots, size, source from workflows where id = ?').bind(row.id).first<{ key: string; r2: string; hotspots: number; size: string; source: string }>();
    expect(stored!.key).toBe(workflowKey(secrets as never));
    expect(stored!.source).toBe('upload');
    const obj = await env.FILES.get(stored!.r2);
    const text = await obj!.text();
    expect(text).not.toMatch(/sk-test-123|Bearer abc|hook-path-xyz/);
    expect(stored!.r2).toMatch(/^u\/[a-z2-7]+\/workflows\/[a-z2-7]+\.json$/);

    expect(testMailer.sent).toHaveLength(1);
    const mail = testMailer.sent[0]!;
    expect(mail.to).toBe(email);
    expect(mail.subject).toMatch(/^Full report: \d+ cost hotspots? in ai-with-secrets$/);
    expect(mail.text).toContain(`https://datonum.com/account/report?id=${row.id}`);
    expect(mail.text).toMatch(/€/);
  });

  it('does not trust a client-claimed result: the numbers come from the server scan', async () => {
    const { cookie } = await signIn();
    const res = await post('/api/workflows', { items: [{ ...item('d.json', demo1), hotspots: 0, size: 'L' }], source: 'upload', origin: 'scan' }, cookie);
    const { saved } = (await res.json()) as { saved: { hotspots: number; size: string }[] };
    expect(saved[0]!.hotspots).toBe(3);
    expect(saved[0]!.size).toBe('M');
    expect(testMailer.sent[0]!.text).toContain('$690');
  });

  it('a second upload with the same key replaces the row and the object instead of adding one', async () => {
    const { cookie } = await signIn();
    const first = (await (await post('/api/workflows', { items: [item('a.json', demo1)], source: 'upload', origin: 'scan' }, cookie)).json()) as { saved: { id: string }[] };
    const second = (await (await post('/api/workflows', { items: [item('a-again.json', demo1)], source: 'upload', origin: 'scan' }, cookie)).json()) as { saved: { id: string; fileName: string }[]; replaced: string[] };
    expect(second.replaced).toEqual([first.saved[0]!.id]);
    expect(second.saved).toHaveLength(1);
    const c = await env.DB.prepare('select count(*) as c from workflows').first<{ c: number }>();
    expect(c!.c).toBe(1);
    const row = await env.DB.prepare('select file_name as f, r2_key as r2 from workflows').first<{ f: string; r2: string }>();
    expect(row!.f).toBe('a-again.json');
    const listed = await env.FILES.list({ prefix: 'u/' });
    expect(listed.objects).toHaveLength(1);
    expect(listed.objects[0]!.key).toBe(row!.r2);
  });

  it('a different workflow is a new row; one user cannot replace another user\'s row', async () => {
    const a = await signIn();
    const b = await signIn();
    await post('/api/workflows', { items: [item('a.json', demo1)], source: 'upload', origin: 'scan' }, a.cookie);
    await post('/api/workflows', { items: [item('b.json', demo1After)], source: 'upload', origin: 'scan' }, a.cookie);
    const other = (await (await post('/api/workflows', { items: [item('a.json', demo1)], source: 'upload', origin: 'scan' }, b.cookie)).json()) as { replaced: string[] };
    expect(other.replaced).toEqual([]);
    const c = await env.DB.prepare('select count(*) as c from workflows').first<{ c: number }>();
    expect(c!.c).toBe(3);
  });

  it('sends no email when nothing has hotspots', async () => {
    const { cookie } = await signIn();
    const res = await post('/api/workflows', { items: [item('calm.json', demo1After)], source: 'upload', origin: 'scan' }, cookie);
    expect(res.status).toBe(200);
    expect(testMailer.sent).toHaveLength(0);
  });

  it('a failed email does not fail the save', async () => {
    const { cookie } = await signIn();
    const orig = testMailer.send.bind(testMailer);
    testMailer.send = async () => { throw new Error('boom'); };
    try {
      const res = await post('/api/workflows', { items: [item('a.json', demo1)], source: 'upload', origin: 'scan' }, cookie);
      expect(res.status).toBe(200);
      const c = await env.DB.prepare('select count(*) as c from workflows').first<{ c: number }>();
      expect(c!.c).toBe(1);
    } finally {
      testMailer.send = orig;
    }
  });

  it('rejects bad bodies', async () => {
    const { cookie } = await signIn();
    for (const body of [
      { items: [], source: 'upload', origin: 'scan' },
      { items: [{ fileName: 'a.json', workflow: { nodes: 'x' } }], source: 'upload', origin: 'scan' },
      { items: [item('a.json', demo1)], source: 'other' },
      { items: [item('a.json', demo1)], source: 'upload', currency: 'JPY' },
      { items: [item('a.json', demo1)], source: 'upload', origin: 'email' },
      { items: [item('a.json', demo1)], source: 'upload', origin: 5 },
      { items: [{ fileName: 5, workflow: demo1 }], source: 'upload', origin: 'scan' },
      'not json',
    ]) {
      expect((await post('/api/workflows', body, cookie)).status).toBe(400);
    }
    const c = await env.DB.prepare('select count(*) as c from workflows').first<{ c: number }>();
    expect(c!.c).toBe(0);
  });
});

describe('report email: one per save from the scan block, none for the portal (Ruling AI)', () => {
  const SITE = 'https://datonum.com';
  const stampedCount = async () => (await env.DB.prepare('select count(*) as c from workflows where report_emailed_at is not null').first<{ c: number }>())!.c;

  it('a save from the portal, or one that names no origin, sends no email and stamps nothing', async () => {
    const { cookie } = await signIn();
    await post('/api/workflows', { items: [item('a.json', demo1)], source: 'upload', origin: 'portal' }, cookie);
    await post('/api/workflows', { items: [item('b.json', secrets)], source: 'upload' }, cookie);
    expect(testMailer.sent).toHaveLength(0);
    expect(await stampedCount()).toBe(0);
  });

  it('one save with one workflow: the single-workflow subject and its own report link', async () => {
    const { cookie } = await signIn();
    const res = await post('/api/workflows', { items: [item('calm.json', demo1After), item('hot.json', demo1)], source: 'upload', origin: 'scan' }, cookie);
    const { saved } = (await res.json()) as { saved: { id: string; fileName: string }[] };
    expect(testMailer.sent).toHaveLength(1);
    expect(testMailer.sent[0]!.subject).toBe('Full report: 3 cost hotspots in hot');
    expect(testMailer.sent[0]!.text).toContain(`${SITE}/account/report?id=${saved.find((r) => r.fileName === 'hot.json')!.id}`);
    expect(await stampedCount()).toBe(1);
  });

  it('one save with several workflows with hotspots: one email, K in the subject, the account link, every row stamped', async () => {
    const { cookie } = await signIn();
    await post('/api/workflows', { items: [item('calm.json', demo1After), item('a.json', demo1), item('b.json', secrets)], source: 'upload', origin: 'scan' }, cookie);
    expect(testMailer.sent).toHaveLength(1);
    const m = testMailer.sent[0]!;
    const total = (await env.DB.prepare('select sum(hotspots) as h from workflows where hotspots > 0').first<{ h: number }>())!.h;
    expect(m.subject).toBe(`Full report: ${total} cost hotspots in 2 workflows`);
    expect(m.text).toContain(`${SITE}/account`);
    expect(m.text).not.toContain('/account/report');
    expect(m.html.match(/Open the report/g)).toHaveLength(1);
    expect(m.html).toContain(`href="${SITE}/account"`);
    expect(await stampedCount()).toBe(2);
  });

  it('a workflow already stamped is not covered again; a new one is', async () => {
    const { cookie } = await signIn();
    await post('/api/workflows', { items: [item('a.json', demo1)], source: 'upload', origin: 'scan' }, cookie);
    await post('/api/workflows', { items: [item('a.json', demo1)], source: 'upload', origin: 'scan' }, cookie);
    expect(testMailer.sent).toHaveLength(1);
    await post('/api/workflows', { items: [item('a.json', demo1), item('b.json', secrets)], source: 'upload', origin: 'scan' }, cookie);
    expect(testMailer.sent).toHaveLength(2);
    expect(testMailer.sent[1]!.subject).toContain('in b');
    expect(await stampedCount()).toBe(2);
  });

  it('a failed send leaves every covered row unstamped, so the next scan save sends them', async () => {
    const { cookie } = await signIn();
    const orig = testMailer.send.bind(testMailer);
    testMailer.send = async () => { throw new Error('boom'); };
    try { await post('/api/workflows', { items: [item('a.json', demo1), item('b.json', secrets)], source: 'upload', origin: 'scan' }, cookie); } finally { testMailer.send = orig; }
    expect(await stampedCount()).toBe(0);
    await post('/api/workflows', { items: [item('a.json', demo1), item('b.json', secrets)], source: 'upload', origin: 'scan' }, cookie);
    expect(testMailer.sent).toHaveLength(1);
    expect(testMailer.sent[0]!.subject).toMatch(/in 2 workflows$/);
    expect(await stampedCount()).toBe(2);
  });

  it('a custom-size workflow with hotspots gets the custom-size line, with the URL on its own line', async () => {
    const { cookie } = await signIn();
    const res = await post('/api/workflows', { items: [item('big.json', customWorkflow())], source: 'upload', origin: 'scan' }, cookie);
    const { saved } = (await res.json()) as { saved: { size: string; id: string }[] };
    expect(saved[0]!.size).toBe('custom');
    const m = testMailer.sent[0]!;
    expect(m.subject).toBe('Full report: 3 cost hotspots in big');
    for (const body of [m.text, m.html]) {
      expect(body).toContain('bigger than our L size');
      expect(body).toContain('within 1 working day');
      expect(body).toContain(`${SITE}/account/report?id=${saved[0]!.id}`);
    }
    expect(m.text).toMatch(/^https:\/\/datonum\.com\/custom$/m);
    expect(m.text).not.toMatch(/\/custom\./);
    expect(m.text).not.toMatch(/the fix for this size is/);
  });

  it('a custom-size and a priced workflow in one save: one email with both lines', async () => {
    const { cookie } = await signIn();
    await post('/api/workflows', { items: [item('big.json', customWorkflow()), item('a.json', demo1)], source: 'upload', origin: 'scan' }, cookie);
    expect(testMailer.sent).toHaveLength(1);
    const m = testMailer.sent[0]!;
    expect(m.subject).toMatch(/in 2 workflows$/);
    expect(m.text).toContain('the price of each fix is in the report');
    expect(m.text).toContain('Workflows bigger than our L size get a quote instead.');
    expect(m.text).toMatch(/^https:\/\/datonum\.com\/custom$/m);
  });
});

describe('file names and workflow text fields (ruling V)', () => {
  it('strips control and bidi characters from the file name; empty after stripping is refused', async () => {
    const { cookie } = await signIn();
    const dirty = 'a\u202Eb\u200Bc\u0000d\u009Fe\uFEFF\u2066f.json';
    const res = await post('/api/workflows', { items: [item(dirty, demo1)], source: 'upload', origin: 'scan' }, cookie);
    const { saved } = (await res.json()) as { saved: { fileName: string }[] };
    expect(saved[0]!.fileName).toBe('abcdef.json');
    expect(testMailer.sent[0]!.subject).toBe('Full report: 3 cost hotspots in abcdef');
    expect((await post('/api/workflows', { items: [item('\u200B\u202E \u0001', demo1)], source: 'upload', origin: 'scan' }, cookie)).status).toBe(400);
  });

  it('id and name are kept only as text', async () => {
    const { cookie } = await signIn();
    const wf = { ...JSON.parse(JSON.stringify(demo1)), id: { evil: true }, name: ['x'] };
    const res = await post('/api/workflows', { items: [{ fileName: 'w.json', workflow: wf }], source: 'upload', origin: 'scan' }, cookie);
    expect(res.status).toBe(200);
    const { saved } = (await res.json()) as { saved: { name: string }[] };
    expect(saved[0]!.name).toBe('w');
    const r2 = await env.DB.prepare('select r2_key as k from workflows').first<{ k: string }>();
    const stored = JSON.parse(await (await env.FILES.get(r2!.k))!.text());
    expect('id' in stored).toBe(false);
    expect('name' in stored).toBe(false);
  });
});
