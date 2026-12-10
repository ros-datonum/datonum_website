import { env, SELF } from 'cloudflare:test';
import { Hono } from 'hono';
import { app } from '../../worker/index';
import { jsonError } from '../../worker/lib/http';
import { describe, expect, it } from 'vitest';

describe('worker foundation', () => {
  it('GET /api/health reports ok and a working D1', async () => {
    const res = await SELF.fetch('https://datonum.com/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, db: true });
  });

  it('GET /api/geo returns the visitor country', async () => {
    const res = await SELF.fetch('https://datonum.com/api/geo', { cf: { country: 'GB' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ country: 'GB' });
  });

  it('rejects a cross-origin POST with 403', async () => {
    const res = await SELF.fetch('https://datonum.com/api/health', {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
    });
    expect(res.status).toBe(403);
  });

  it('answers unknown /api paths with JSON 404', async () => {
    const res = await SELF.fetch('https://datonum.com/api/nope');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });
});

describe('same-origin guard', () => {
  it('lets a same-origin POST through (not 403)', async () => {
    const res = await SELF.fetch('https://datonum.com/api/health', {
      method: 'POST',
      headers: { Origin: 'https://datonum.com' },
    });
    expect(res.status).not.toBe(403);
  });

  it('also accepts the request own origin on another host (preview, wrangler dev)', async () => {
    const res = await SELF.fetch('http://localhost:8787/api/health', {
      method: 'POST',
      headers: { Origin: 'http://localhost:8787' },
    });
    expect(res.status).not.toBe(403);
  });

  it('rejects a POST without Origin with forbidden_origin', async () => {
    const res = await SELF.fetch('https://datonum.com/api/health', { method: 'POST' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden_origin' });
  });
});

describe('error handling', () => {
  const failingDb = {
    prepare() {
      throw new Error('d1 exploded: secret detail');
    },
  };

  it('health returns 503 when the DB check fails', async () => {
    const res = await app.request('https://datonum.com/api/health', {}, { ...env, DB: failingDb });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, db: false });
  });

  it('app.onError turns a thrown error into JSON server_error without details', async () => {
    const t = new Hono();
    t.onError(jsonError);
    t.get('/boom', () => {
      throw new Error('boom: secret detail');
    });
    const res = await t.request('/boom');
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(JSON.parse(text)).toEqual({ error: 'server_error' });
    expect(text).not.toContain('secret');
  });

  it('the real app has the JSON error handler installed', () => {
    expect((app as unknown as { errorHandler: unknown }).errorHandler).toBe(jsonError);
  });
});
