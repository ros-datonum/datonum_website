import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

const ORIGIN = 'https://datonum.com';

describe('every /api response is Cache-Control: no-store (Ruling AK)', () => {
  const cases: [string, string, number, RequestInit?][] = [
    ['health', '/api/health', 200],
    ['geo', '/api/geo', 200],
    ['signed out', '/api/auth/me', 401],
    ['an unknown API path', '/api/nothing-here', 404],
    ['a list that needs a session', '/api/workflows', 401],
    ['a cross-origin write', '/api/auth/sign-out', 403, { method: 'POST', headers: { Origin: 'https://evil.example' } }],
    ['a sign-out', '/api/auth/sign-out', 204, { method: 'POST', headers: { Origin: ORIGIN } }],
  ];
  for (const [name, path, status, init] of cases) {
    it(`${name} (${status})`, async () => {
      const res = await SELF.fetch(ORIGIN + path, init);
      expect(res.status).toBe(status);
      expect(res.headers.get('cache-control')).toBe('no-store');
    });
  }
});
