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
    const res = await post('/api/workflows', { items: [item('a.json', demo1)], source: 'upload' });
    expect(res.status).toBe(401);
  });

  it('re-sanitizes and re-scans, stores the row and the R2 object, sends the report email', async () => {
    const { email, cookie } = await signIn();
    // A client that "forgets" to sanitize: the secret must not reach R2.
    const res = await post('/api/workflows', { items: [{ fileName: 'ai-with-secrets.json', workflow: secrets }], source: 'upload', currency: 'EUR' }, cookie);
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
    const res = await post('/api/workflows', { items: [{ ...item('d.json', demo1), hotspots: 0, size: 'L' }], source: 'upload' }, cookie);
    const { saved } = (await res.json()) as { saved: { hotspots: number; size: string }[] };
    expect(saved[0]!.hotspots).toBe(3);
    expect(saved[0]!.size).toBe('M');
    expect(testMailer.sent[0]!.text).toContain('$690');
  });

  it('a second upload with the same key replaces the row and the object instead of adding one', async () => {
    const { cookie } = await signIn();
    const first = (await (await post('/api/workflows', { items: [item('a.json', demo1)], source: 'upload' }, cookie)).json()) as { saved: { id: string }[] };
    const second = (await (await post('/api/workflows', { items: [item('a-again.json', demo1)], source: 'upload' }, cookie)).json()) as { saved: { id: string; fileName: string }[]; replaced: string[] };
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
    await post('/api/workflows', { items: [item('a.json', demo1)], source: 'upload' }, a.cookie);
    await post('/api/workflows', { items: [item('b.json', demo1After)], source: 'upload' }, a.cookie);
    const other = (await (await post('/api/workflows', { items: [item('a.json', demo1)], source: 'upload' }, b.cookie)).json()) as { replaced: string[] };
    expect(other.replaced).toEqual([]);
    const c = await env.DB.prepare('select count(*) as c from workflows').first<{ c: number }>();
    expect(c!.c).toBe(3);
  });

  it('emails the first saved workflow that has hotspots', async () => {
    const { cookie } = await signIn();
    await post('/api/workflows', { items: [item('calm.json', demo1After), item('hot.json', demo1)], source: 'upload' }, cookie);
    expect(testMailer.sent).toHaveLength(1);
    expect(testMailer.sent[0]!.subject).toContain('in hot');
  });

  it('sends no email when nothing has hotspots', async () => {
    const { cookie } = await signIn();
    const res = await post('/api/workflows', { items: [item('calm.json', demo1After)], source: 'upload' }, cookie);
    expect(res.status).toBe(200);
    expect(testMailer.sent).toHaveLength(0);
  });

  it('a failed email does not fail the save', async () => {
    const { cookie } = await signIn();
    const orig = testMailer.send.bind(testMailer);
    testMailer.send = async () => { throw new Error('boom'); };
    try {
      const res = await post('/api/workflows', { items: [item('a.json', demo1)], source: 'upload' }, cookie);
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
      { items: [], source: 'upload' },
      { items: [{ fileName: 'a.json', workflow: { nodes: 'x' } }], source: 'upload' },
      { items: [item('a.json', demo1)], source: 'other' },
      { items: [item('a.json', demo1)], source: 'upload', currency: 'JPY' },
      { items: [{ fileName: 5, workflow: demo1 }], source: 'upload' },
      'not json',
    ]) {
      expect((await post('/api/workflows', body, cookie)).status).toBe(400);
    }
    const c = await env.DB.prepare('select count(*) as c from workflows').first<{ c: number }>();
    expect(c!.c).toBe(0);
  });
});
