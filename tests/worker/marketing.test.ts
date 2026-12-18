// Marketing consent and unsubscribe (plan 4, Task 11): the consent at sign-up (email code, Google/Microsoft, the unverified
// provider path), the profile toggle (W12), the order dialog's opt-out, the one-click unsubscribe (RFC 8058) and the
// mailer's sender, reply-to and headers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../worker/index';
import { call as raw, env } from './env';
import { call, fresh, ORIGIN, signIn } from './helpers';
import { account, admin, useFakes, withOrder } from './orderSetup';
import { subscribe, type LiveEvent } from '../../worker/lib/bus';
import { BrevoMailer, testMailer } from '../../worker/lib/mailer';
import {
  CONSENT_VERSION, loadMarketing, marketingEligible, marketingState, optOut, setConsent, UNSUBSCRIBE_LIMIT,
  unsubscribePostUrl, unsubscribeToken, unsubscribeUrl,
} from '../../worker/lib/marketing';

const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const MS_TOKEN = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const WORK_TID = '72f988bf-86f1-41af-91ab-2d7cd011db47';
const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const idToken = (claims: Record<string, unknown>) => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.sig`;
let idClaims: Record<string, unknown> = {};

type Row = { id: string; consentAt: number | null; version: string | null; optedOutAt: number | null };
const userRow = (email: string) =>
  env.DB.prepare('select id, marketing_consent_at as "consentAt", marketing_consent_version as version, marketing_opted_out_at as "optedOutAt" from users where email = ?')
    .bind(email)
    .first<Row>();
const idOf = async (email: string) => (await userRow(email))!.id;
const insertUser = async (email: string) => {
  const id = crypto.randomUUID().replaceAll('-', '');
  await env.DB.prepare('insert into users (id, email, created_at) values (?, ?, ?)').bind(id, email, Date.now()).run();
  return id;
};

let ipSeq = 0;
const nextIp = () => `203.0.113.${(++ipSeq % 250) + 1}`;

/** Asks for a sign-in code and confirms it with `extra` in the verify body; returns the verify response. */
async function codeSignIn(email: string, extra: Record<string, unknown> = {}, cookie?: string) {
  const ip = nextIp();
  const headers = { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip, ...(cookie ? { cookie } : {}) };
  await raw(ORIGIN + '/api/auth/code', { method: 'POST', headers, body: JSON.stringify({ email, purpose: 'sign-in' }) });
  const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
  return raw(ORIGIN + '/api/auth/verify', { method: 'POST', headers, body: JSON.stringify({ email, code: m[1]! + m[2]!, ...extra }) });
}

const cookiePair = (res: Response, name: string) => res.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith(`${name}=`));

/** Provider start (with `query`) and its callback with the given ID-token claims. */
async function providerSignIn(provider: 'google' | 'microsoft', claims: Record<string, unknown>, query = '') {
  idClaims = { aud: provider === 'google' ? 'google-client-id' : 'ms-client-id', ...claims };
  const start = await raw(`${ORIGIN}/api/auth/${provider}/start${query}`, { redirect: 'manual' });
  const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
  const oauth = cookiePair(start, '__Host-dn_oauth')!;
  return raw(`${ORIGIN}/api/auth/${provider}/callback?code=c&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { cookie: oauth } });
}

const profile = async (cookie: string) => (await (await call('GET', '/api/me', undefined, cookie)).json()) as { productUpdates: boolean };

function unsubscribe(path: string, init: RequestInit = {}) {
  return raw(ORIGIN + path, { method: 'POST', ...init, headers: { 'CF-Connecting-IP': '192.0.2.10', ...(init.headers as Record<string, string>) } });
}

beforeEach(async () => {
  testMailer.reset();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    if (req.url === GOOGLE_TOKEN || req.url === MS_TOKEN) {
      return new Response(JSON.stringify({ access_token: 'at', token_type: 'Bearer', expires_in: 3600, id_token: idToken(idClaims) }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`network blocked in tests: ${req.url}`);
  });
  await env.DB.prepare('delete from rate_events').run();
  await env.DB.prepare('delete from pending_identities').run();
});
afterEach(() => vi.restoreAllMocks());

describe('marketingState', () => {
  const s = (consentAt: number | null, optedOutAt: number | null, paid = false) => marketingState({ consentAt, optedOutAt }, paid);

  it('no consent and no paid order is none; a paid order alone is client', () => {
    expect(s(null, null)).toBe('none');
    expect(s(null, null, true)).toBe('client');
  });

  it('consent is consented, with or without a paid order', () => {
    expect(s(100, null)).toBe('consented');
    expect(s(100, null, true)).toBe('consented');
  });

  it('an opt-out after consent (or with none) wins, also for a client', () => {
    expect(s(100, 200)).toBe('opted_out');
    expect(s(null, 200)).toBe('opted_out');
    expect(s(null, 200, true)).toBe('opted_out');
    expect(s(100, 200, true)).toBe('opted_out');
    // The same instant: the opt-out wins.
    expect(s(200, 200)).toBe('opted_out');
  });

  it('a consent after the opt-out (the profile toggle) re-enables', () => {
    expect(s(300, 200)).toBe('consented');
    expect(s(300, 200, true)).toBe('consented');
  });

  it('only consented and client may get marketing email', () => {
    expect(marketingEligible('consented')).toBe(true);
    expect(marketingEligible('client')).toBe(true);
    expect(marketingEligible('opted_out')).toBe(false);
    expect(marketingEligible('none')).toBe(false);
  });
});

describe('unsubscribe token and URLs', () => {
  it('is the hex HMAC-SHA256 of "unsubscribe:" + the user id, keyed with CODE_PEPPER', async () => {
    const { createHmac } = await import('node:crypto');
    expect(unsubscribeToken(env, 'abc')).toBe(createHmac('sha256', env.CODE_PEPPER).update('unsubscribe:abc').digest('hex'));
    expect(unsubscribeToken(env, 'abc')).toMatch(/^[0-9a-f]{64}$/);
    expect(unsubscribeToken(env, 'abd')).not.toBe(unsubscribeToken(env, 'abc'));
    expect(unsubscribeToken({ ...env, CODE_PEPPER: 'other' }, 'abc')).not.toBe(unsubscribeToken(env, 'abc'));
  });

  it('the page URL and the one-click POST URL carry u and t', () => {
    const t = unsubscribeToken(env, 'u1');
    expect(unsubscribeUrl(env, 'u1')).toBe(`https://datonum.com/unsubscribe?u=u1&t=${t}`);
    expect(unsubscribePostUrl(env, 'u1')).toBe(`https://datonum.com/api/marketing/unsubscribe?u=u1&t=${t}`);
  });
});

describe('consent at sign-up: email code', () => {
  it('marketing:true on the verify that creates the account stores the consent time and wording version', async () => {
    const email = fresh();
    const before = Date.now();
    const res = await codeSignIn(email, { marketing: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { created: boolean }).created).toBe(true);
    const row = (await userRow(email))!;
    expect(row.version).toBe(CONSENT_VERSION);
    expect(CONSENT_VERSION).toBe('2026-12-14');
    expect(row.consentAt).toBeGreaterThanOrEqual(before);
    expect(row.optedOutAt).toBeNull();
    expect((await loadMarketing(env.DB, row.id)).state).toBe('consented');
  });

  it('without the box (or with a value that is not true) nothing is stored', async () => {
    const a = fresh();
    await codeSignIn(a);
    expect((await userRow(a))!.consentAt).toBeNull();
    const b = fresh();
    await codeSignIn(b, { marketing: 'true' });
    expect((await userRow(b))!.consentAt).toBeNull();
    expect((await loadMarketing(env.DB, await idOf(b))).state).toBe('none');
  });

  it('marketing:true from an existing account changes nothing (the server ignores it)', async () => {
    const email = fresh();
    await codeSignIn(email);
    await env.DB.prepare('delete from rate_events').run();
    const res = await codeSignIn(email, { marketing: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { created: boolean }).created).toBe(false);
    expect((await userRow(email))!.consentAt).toBeNull();
  });

  it('account creation with consent publishes one client event (ids only)', async () => {
    const seen: LiveEvent[] = [];
    const off = subscribe({ userId: 'adm', sessionHash: 'h', isAdmin: true }, (e) => seen.push(e));
    const email = fresh();
    await codeSignIn(email, { marketing: true });
    off();
    expect(seen).toEqual([{ type: 'admin', change: 'client', userId: await idOf(email) }]);
  });
});

describe('consent at sign-up: Google and Microsoft', () => {
  it('start with mc=1, then a callback that creates the account, stores the consent', async () => {
    const email = `mc-${fresh()}`;
    const res = await providerSignIn('google', { sub: `g-${email}`, email, email_verified: true }, '?mc=1&return=%2F%3Fscan%3Dreport');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/?scan=report');
    const row = (await userRow(email))!;
    expect(row.version).toBe(CONSENT_VERSION);
    expect(row.consentAt).not.toBeNull();
  });

  it('without mc=1 the new account has no consent', async () => {
    const email = `nomc-${fresh()}`;
    await providerSignIn('google', { sub: `g-${email}`, email, email_verified: true });
    expect((await userRow(email))!.consentAt).toBeNull();
  });

  it('mc=1 for an account that exists changes nothing', async () => {
    const email = `old-${fresh()}`;
    await insertUser(email);
    await providerSignIn('google', { sub: `g-${email}`, email, email_verified: true }, '?mc=1');
    expect((await userRow(email))!.consentAt).toBeNull();
  });

  it('an unverified provider email carries the choice through pending_identities to the account the code creates', async () => {
    const email = `pend-${fresh()}`;
    const res = await providerSignIn('microsoft', { sub: `m-${email}`, email, tid: WORK_TID }, '?mc=1');
    expect(res.headers.get('location')).toMatch(/^\/sign-in\?email=.*&verify=1$/);
    expect(await userRow(email)).toBeNull();
    const pending = await env.DB.prepare('select marketing from pending_identities where email = ?').bind(email).first<{ marketing: boolean }>();
    expect(pending!.marketing).toBe(true);
    // The sign-in page's own box was not ticked: the verify body has no `marketing`.
    const v = await codeSignIn(email, {}, cookiePair(res, '__Host-dn_pending'));
    expect(v.status).toBe(200);
    const row = (await userRow(email))!;
    expect(row.version).toBe(CONSENT_VERSION);
    expect(row.consentAt).not.toBeNull();
  });

  it('the unverified path without mc=1 stores no choice', async () => {
    const email = `pend0-${fresh()}`;
    const res = await providerSignIn('microsoft', { sub: `m-${email}`, email, tid: WORK_TID });
    const pending = await env.DB.prepare('select marketing from pending_identities where email = ?').bind(email).first<{ marketing: boolean }>();
    expect(pending!.marketing).toBe(false);
    await codeSignIn(email, {}, cookiePair(res, '__Host-dn_pending'));
    expect((await userRow(email))!.consentAt).toBeNull();
  });

  it('the unverified path for an existing account does not record consent', async () => {
    const email = `pend1-${fresh()}`;
    await insertUser(email);
    const res = await providerSignIn('microsoft', { sub: `m-${email}`, email, tid: WORK_TID }, '?mc=1');
    await codeSignIn(email, {}, cookiePair(res, '__Host-dn_pending'));
    expect((await userRow(email))!.consentAt).toBeNull();
  });
});

describe('profile toggle (W12)', () => {
  it('reads as marketingEligible: off for a new account, on after consent at sign-up', async () => {
    const { cookie } = await signIn();
    expect((await profile(cookie)).productUpdates).toBe(false);
    const email = fresh();
    const res = await codeSignIn(email, { marketing: true });
    expect((await profile(res.headers.get('set-cookie')!.split(';')[0]!)).productUpdates).toBe(true);
  });

  it('off records the opt-out, on records a consent with the profile wording', async () => {
    const { email, cookie } = await signIn();
    let res = await call('PATCH', '/api/me', { productUpdates: true }, cookie);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { productUpdates: boolean }).productUpdates).toBe(true);
    expect((await userRow(email))!.version).toBe('profile-2026-12-14');
    expect((await loadMarketing(env.DB, await idOf(email))).state).toBe('consented');

    res = await call('PATCH', '/api/me', { productUpdates: false }, cookie);
    expect(((await res.json()) as { productUpdates: boolean }).productUpdates).toBe(false);
    expect((await userRow(email))!.optedOutAt).not.toBeNull();
    expect((await loadMarketing(env.DB, await idOf(email))).state).toBe('opted_out');

    await new Promise((r) => setTimeout(r, 2));
    res = await call('PATCH', '/api/me', { productUpdates: true }, cookie);
    expect(((await res.json()) as { productUpdates: boolean }).productUpdates).toBe(true);
    expect((await loadMarketing(env.DB, await idOf(email))).state).toBe('consented');
  });

  it('"on" again from an account that consented at sign-up keeps the sign-up consent on record', async () => {
    const email = fresh();
    const res = await codeSignIn(email, { marketing: true });
    const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
    const before = (await userRow(email))!;
    await call('PATCH', '/api/me', { productUpdates: true }, cookie);
    expect(await userRow(email)).toEqual(before);
  });

  it('a toggle change publishes one client event', async () => {
    const { email, cookie } = await signIn();
    const seen: LiveEvent[] = [];
    const off = subscribe({ userId: 'adm', sessionHash: 'h', isAdmin: true }, (e) => seen.push(e));
    await call('PATCH', '/api/me', { productUpdates: false, name: 'Ana' }, cookie);
    off();
    expect(seen).toEqual([{ type: 'admin', change: 'client', userId: await idOf(email) }]);
  });
});

describe('clients and the order opt-out', () => {
  beforeEach(() => useFakes());

  it('a paid client without consent is client (eligible) until they opt out', async () => {
    const o = await withOrder('US');
    expect((await loadMarketing(env.DB, o.userId)).state).toBe('none');
    await env.DB.prepare('update orders set paid_at = ? where id = ?').bind(Date.now(), o.orderId).run();
    expect((await loadMarketing(env.DB, o.userId)).state).toBe('client');
    expect((await profile(o.cookie)).productUpdates).toBe(true);
    await call('PATCH', '/api/me', { productUpdates: false }, o.cookie);
    expect((await loadMarketing(env.DB, o.userId)).state).toBe('opted_out');
  });

  it('an order with marketingOptOut:true opts the account out; without it nothing changes', async () => {
    const a = await withOrder('US');
    expect((await userRow(a.email))!.optedOutAt).toBeNull();
    const wf = await env.DB.prepare('select workflow_id from order_lines where order_id = ?').bind(a.orderId).first<{ workflow_id: string }>();
    const seen: LiveEvent[] = [];
    const off = subscribe({ userId: 'adm', sessionHash: 'h', isAdmin: true }, (e) => seen.push(e));
    const res = await call('POST', '/api/orders', { workflowIds: [wf!.workflow_id], currency: 'USD', acceptTerms: true, marketingOptOut: true }, a.cookie);
    off();
    expect(res.status, await res.clone().text()).toBe(201);
    expect((await userRow(a.email))!.optedOutAt).not.toBeNull();
    expect((await loadMarketing(env.DB, a.userId)).state).toBe('opted_out');
    expect(seen).toContainEqual({ type: 'admin', change: 'client', userId: a.userId });
  });

  it('a refused order (not orderable) records no opt-out: the opt-out is part of the order\'s transaction', async () => {
    const a = await withOrder('US');
    const res = await call('POST', '/api/orders', { workflowIds: ['nope'], currency: 'USD', acceptTerms: true, marketingOptOut: true }, a.cookie);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await userRow(a.email))!.optedOutAt).toBeNull();
  });
});

describe('the quote accept opt-out', () => {
  beforeEach(() => useFakes());
  const quoteFor = async (email: string) => {
    const validUntil = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    const res = await call('POST', '/api/admin/quotes', { email, workflows: 14, aiNodes: 61, amountMinor: 450000, currency: 'USD', deliveryDays: 15, title: 'Support stack', validUntil }, (await admin()).cookie);
    expect(res.status).toBe(201);
    return ((await res.json()) as { quoteId: string }).quoteId;
  };

  it('accept with marketingOptOut:true opts the account out with the order; without it nothing changes', async () => {
    const a = await account('US');
    const plain = await call('POST', `/api/quotes/${await quoteFor(a.email)}/accept`, { acceptTerms: true }, a.cookie);
    expect(plain.status).toBe(201);
    expect((await userRow(a.email))!.optedOutAt).toBeNull();
    const seen: LiveEvent[] = [];
    const off = subscribe({ userId: 'adm', sessionHash: 'h', isAdmin: true }, (e) => seen.push(e));
    const res = await call('POST', `/api/quotes/${await quoteFor(a.email)}/accept`, { acceptTerms: true, marketingOptOut: true }, a.cookie);
    off();
    expect(res.status).toBe(201);
    expect((await loadMarketing(env.DB, a.userId)).state).toBe('opted_out');
    expect(seen).toContainEqual({ type: 'admin', change: 'client', userId: a.userId });
  });

  it('a refused accept (no terms) records no opt-out', async () => {
    const a = await account('US');
    const res = await call('POST', `/api/quotes/${await quoteFor(a.email)}/accept`, { marketingOptOut: true }, a.cookie);
    expect(res.status).toBe(400);
    expect((await userRow(a.email))!.optedOutAt).toBeNull();
  });
});

describe('setConsent and optOut', () => {
  it('optOut is idempotent: the first opt-out time stays; it publishes only when it changed something', async () => {
    const id = await insertUser(fresh());
    const seen: LiveEvent[] = [];
    const off = subscribe({ userId: 'adm', sessionHash: 'h', isAdmin: true }, (e) => seen.push(e));
    await optOut(env.DB, id, 1000);
    await optOut(env.DB, id, 2000);
    off();
    expect(seen).toEqual([{ type: 'admin', change: 'client', userId: id }]);
    expect((await env.DB.prepare('select marketing_opted_out_at as t from users where id = ?').bind(id).first<{ t: number }>())!.t).toBe(1000);
  });

  it('a consent after an opt-out, then a second opt-out, moves the state each time', async () => {
    const id = await insertUser(fresh());
    await optOut(env.DB, id, 1000);
    await setConsent(env.DB, id, 'profile-2026-12-14', 2000);
    expect((await loadMarketing(env.DB, id)).state).toBe('consented');
    await optOut(env.DB, id, 3000);
    expect((await loadMarketing(env.DB, id)).state).toBe('opted_out');
  });

  it('inside a transaction the event waits for the commit and is dropped on rollback', async () => {
    const id = await insertUser(fresh());
    const seen: LiveEvent[] = [];
    const off = subscribe({ userId: 'adm', sessionHash: 'h', isAdmin: true }, (e) => seen.push(e));
    await env.DB.tx(async (db) => {
      await setConsent(db, id, CONSENT_VERSION, 1000);
      expect(seen).toEqual([]);
    });
    expect(seen).toHaveLength(1);
    await expect(env.DB.tx(async (db) => {
      await optOut(db, id, 2000);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    off();
    expect(seen).toHaveLength(1);
    expect((await loadMarketing(env.DB, id)).state).toBe('consented');
  });

  it('loadMarketing returns the last send time', async () => {
    const id = await insertUser(fresh());
    expect(await loadMarketing(env.DB, id)).toEqual({ state: 'none', lastSentAt: null });
    await env.DB.prepare('update users set marketing_last_sent_at = 5000 where id = ?').bind(id).run();
    expect((await loadMarketing(env.DB, id)).lastSentAt).toBe(5000);
  });
});

describe('POST /api/marketing/unsubscribe', () => {
  it('one-click from a mail provider: no Origin, form body List-Unsubscribe=One-Click, u and t in the query', async () => {
    const email = fresh();
    const id = await insertUser(email);
    const url = new URL(unsubscribePostUrl(env, id));
    const res = await unsubscribe(url.pathname + url.search, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
    expect((await loadMarketing(env.DB, id)).state).toBe('opted_out');
  });

  it('the page: a JSON body {u, t} answers {ok: true}, again and again (idempotent)', async () => {
    const id = await insertUser(fresh());
    const send = () => unsubscribe('/api/marketing/unsubscribe', { headers: { Origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ u: id, t: unsubscribeToken(env, id) }) });
    const first = await send();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });
    const at = (await env.DB.prepare('select marketing_opted_out_at as t from users where id = ?').bind(id).first<{ t: number }>())!.t;
    const again = await send();
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true });
    expect((await env.DB.prepare('select marketing_opted_out_at as t from users where id = ?').bind(id).first<{ t: number }>())!.t).toBe(at);
  });

  it('u and t in a form body work too', async () => {
    const id = await insertUser(fresh());
    const res = await unsubscribe('/api/marketing/unsubscribe', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ u: id, t: unsubscribeToken(env, id) }).toString(),
    });
    expect(res.status).toBe(200);
    expect((await loadMarketing(env.DB, id)).state).toBe('opted_out');
  });

  it('a wrong, missing or other user\'s token is 404 and changes nothing', async () => {
    const id = await insertUser(fresh());
    const other = await insertUser(fresh());
    for (const q of [`?u=${id}&t=${'0'.repeat(64)}`, `?u=${id}&t=${unsubscribeToken(env, other)}`, `?u=${id}`, '', `?u=${id}&t=${unsubscribeToken(env, id).slice(0, 63)}`]) {
      const res = await unsubscribe(`/api/marketing/unsubscribe${q}`, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
      expect(res.status, q).toBe(404);
    }
    const json = await unsubscribe('/api/marketing/unsubscribe', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ u: id, t: 'nope' }) });
    expect(json.status).toBe(404);
    expect((await loadMarketing(env.DB, id)).state).toBe('none');
  });

  it('a valid token for a deleted account answers ok (nothing left to email)', async () => {
    const res = await unsubscribe(`/api/marketing/unsubscribe?u=gone&t=${unsubscribeToken(env, 'gone')}`, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    expect(res.status).toBe(200);
  });

  it('bad or missing tokens are rate-limited per network; valid ones never count and are never refused', async () => {
    const id = await insertUser(fresh());
    const good = new URL(unsubscribePostUrl(env, id));
    const oneClick = (path: string) => unsubscribe(path, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    // A mail provider's shared address: more valid one-click posts than the limit, all answered.
    for (let i = 0; i < UNSUBSCRIBE_LIMIT + 5; i++) expect((await oneClick(good.pathname + good.search)).status).toBe(200);
    const bad = `/api/marketing/unsubscribe?u=${id}&t=${'0'.repeat(64)}`;
    for (let i = 0; i < UNSUBSCRIBE_LIMIT; i++) expect((await oneClick(bad)).status).toBe(404);
    const limited = await oneClick(bad);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
    expect((await oneClick('/api/marketing/unsubscribe')).status).toBe(429);
    // Still: a valid token goes through on the same network.
    expect((await oneClick(good.pathname + good.search)).status).toBe(200);
  });

  it('a GET never unsubscribes (link scanners)', async () => {
    const id = await insertUser(fresh());
    const res = await raw(unsubscribePostUrl(env, id));
    expect(res.status).toBe(404);
    expect((await loadMarketing(env.DB, id)).state).toBe('none');
  });

  it('only this exact path skips the Origin check', async () => {
    const res = await unsubscribe('/api/marketing/unsubscribe/x', { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    expect(res.status).toBe(403);
  });
});

describe('mailer: sender, reply-to and headers', () => {
  it('the Brevo payload carries sender from `from`, replyTo {email, name} and headers', async () => {
    let sent: Record<string, unknown> = {};
    vi.mocked(globalThis.fetch).mockImplementation(async (_input, init) => {
      sent = JSON.parse(String(init!.body));
      return new Response(JSON.stringify({ messageId: 'm1' }), { status: 201, headers: { 'content-type': 'application/json' } });
    });
    await new BrevoMailer('key', 'Datonum <hello@datonum.com>').send({
      to: 'a@b.co', subject: 's', html: '<p>h</p>', text: 't', tags: ['lead'],
      from: 'Ros at Datonum <ros@datonum.com>', replyTo: 'Ros <ros@datonum.com>',
      headers: { 'List-Unsubscribe': '<https://datonum.com/api/marketing/unsubscribe?u=1&t=2>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    });
    expect(sent.sender).toEqual({ name: 'Ros at Datonum', email: 'ros@datonum.com' });
    expect(sent.replyTo).toEqual({ email: 'ros@datonum.com', name: 'Ros' });
    expect(sent.headers).toEqual({ 'List-Unsubscribe': '<https://datonum.com/api/marketing/unsubscribe?u=1&t=2>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
  });

  it('without them the payload is as before (sender from MAIL_FROM, no replyTo or headers)', async () => {
    let sent: Record<string, unknown> = {};
    vi.mocked(globalThis.fetch).mockImplementation(async (_input, init) => {
      sent = JSON.parse(String(init!.body));
      return new Response('{}', { status: 201 });
    });
    await new BrevoMailer('key', 'Datonum <hello@datonum.com>').send({ to: 'a@b.co', subject: 's', html: '', text: '', tags: [] });
    expect(sent.sender).toEqual({ name: 'Datonum', email: 'hello@datonum.com' });
    expect(sent).not.toHaveProperty('replyTo');
    expect(sent).not.toHaveProperty('headers');
  });

  it('the memory mailer keeps them and /api/test/last-mail returns them', async () => {
    await testMailer.send({ to: 'lead@acme.io', subject: 'Tips', html: '', text: 'x', tags: [], from: 'Ros <ros@datonum.com>', replyTo: 'ros@datonum.com', headers: { 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } });
    expect(testMailer.sent.at(-1)).toMatchObject({ from: 'Ros <ros@datonum.com>', replyTo: 'ros@datonum.com', headers: { 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } });
    const res = await app.request(`${ORIGIN}/api/test/last-mail?email=lead%40acme.io`, {}, { ...env, TEST_HOOKS: '1' });
    expect(await res.json()).toEqual({
      subject: 'Tips', text: 'x', attachments: [],
      from: 'Ros <ros@datonum.com>', replyTo: 'ros@datonum.com', headers: { 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      activity: {},
    });
  });
});
