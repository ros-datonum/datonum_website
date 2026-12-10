import { SELF } from 'cloudflare:test';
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
