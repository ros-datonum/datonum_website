import { call as fetchApi, NO_NETWORK } from './env';
import { expect } from 'vitest';
import type { Env } from '../../worker/env';
import { testMailer } from '../../worker/lib/mailer';

export const ORIGIN = 'https://datonum.com';
let n = 1000;
export const fresh = () => `user${++n}@acme.io`;

export function call(method: string, path: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  return fetchApi(ORIGIN + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

export async function signIn(email = fresh()) {
  const ip = `198.51.100.${(++n % 250) + 1}`;
  await fetchApi(ORIGIN + '/api/auth/code', { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ email, purpose: 'sign-in' }) });
  const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
  const res = await fetchApi(ORIGIN + '/api/auth/verify', { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ email, code: m[1]! + m[2]! }) });
  expect(res.status).toBe(200);
  testMailer.reset();
  return { email, cookie: res.headers.get('set-cookie')!.split(';')[0]! };
}

/**
 * A stand-in for the VIES REST API (`POST {vies}/check-vat-number`), used as OUTBOUND. `answer` sets the reply: 'valid' or
 * 'invalid' answer 200, 'down' answers 503. Like VIES, the reply carries `requestIdentifier` (the consultation number) only
 * when the request named a requester, and an empty string otherwise. `requesterError` (a code such as INVALID_REQUESTER_INFO)
 * makes VIES refuse every request that names a requester. `calls` holds every request body; `onCall` runs before the reply (a
 * test's concurrent write).
 */
export function createViesStub(requestIdentifier = 'WAPIAAAAW1234567') {
  const stub = {
    calls: [] as Record<string, unknown>[],
    answer: 'valid' as 'valid' | 'invalid' | 'down',
    requestIdentifier,
    requesterError: null as string | null,
    onCall: null as null | (() => Promise<void>),
    outbound: null as unknown as Env['OUTBOUND'],
  };
  stub.outbound = {
    ...NO_NETWORK,
    fetch: async (input, init) => {
      if (!String(input).endsWith('/check-vat-number')) throw new Error(`unexpected outbound call: ${String(input)}`);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      stub.calls.push(body);
      await stub.onCall?.();
      if (stub.answer === 'down') return new Response('{}', { status: 503 });
      if (stub.requesterError && body.requesterNumber) {
        return new Response(JSON.stringify({ valid: false, userError: stub.requesterError }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const valid = stub.answer === 'valid';
      const id = typeof body.requesterNumber === 'string' && body.requesterNumber ? stub.requestIdentifier : '';
      return new Response(
        JSON.stringify({ countryCode: body.countryCode, vatNumber: body.vatNumber, requestDate: new Date().toISOString(), valid, requestIdentifier: id }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  };
  return stub;
}
