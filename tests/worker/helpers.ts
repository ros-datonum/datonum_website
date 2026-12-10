import { SELF } from 'cloudflare:test';
import { expect } from 'vitest';
import { testMailer } from '../../worker/lib/mailer';

export const ORIGIN = 'https://datonum.com';
let n = 1000;
export const fresh = () => `user${++n}@acme.io`;

export function call(method: string, path: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  return SELF.fetch(ORIGIN + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

export async function signIn(email = fresh()) {
  const ip = `198.51.100.${(++n % 250) + 1}`;
  await SELF.fetch(ORIGIN + '/api/auth/code', { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ email, purpose: 'sign-in' }) });
  const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
  const res = await SELF.fetch(ORIGIN + '/api/auth/verify', { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ email, code: m[1]! + m[2]! }) });
  expect(res.status).toBe(200);
  testMailer.reset();
  return { email, cookie: res.headers.get('set-cookie')!.split(';')[0]! };
}
