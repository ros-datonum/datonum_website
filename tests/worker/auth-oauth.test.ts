import { call, env } from './env';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testMailer } from '../../worker/lib/mailer';
import { subscribe } from '../../worker/lib/bus';

const ORIGIN = 'https://datonum.com';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const MS_TOKEN = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const PERSONAL_TID = '9188040d-6c67-4c5b-b112-36a304b66dad';
const WORK_TID = '72f988bf-86f1-41af-91ab-2d7cd011db47';

const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const idToken = (claims: Record<string, unknown>) => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.sig`;

type TokenCall = { url: string; body: URLSearchParams };
let tokenCalls: TokenCall[] = [];
let tokenReply: { status: number; body: unknown } = { status: 200, body: {} };

function reply(provider: 'google' | 'microsoft', claims: Record<string, unknown>) {
  const aud = provider === 'google' ? 'google-client-id' : 'ms-client-id';
  tokenReply = {
    status: 200,
    body: { access_token: 'at', token_type: 'Bearer', expires_in: 3600, id_token: idToken({ aud, ...claims }) },
  };
}

beforeEach(async () => {
  tokenCalls = [];
  tokenReply = { status: 200, body: {} };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    if (req.url === GOOGLE_TOKEN || req.url === MS_TOKEN) {
      tokenCalls.push({ url: req.url, body: new URLSearchParams(await req.text()) });
      return new Response(JSON.stringify(tokenReply.body), { status: tokenReply.status, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`network blocked in tests: ${req.url}`);
  });
  testMailer.reset();
  for (const t of ['funnel_events', 'sessions', 'email_codes', 'rate_events', 'pending_identities', 'identities', 'users']) {
    await env.DB.prepare(`delete from ${t}`).run();
  }
});
afterEach(() => vi.restoreAllMocks());

const pairs = (res: Response) => res.headers.getSetCookie().map((c) => c.split(';')[0]!);
const cookieNamed = (res: Response, name: string) => pairs(res).find((c) => c.startsWith(`${name}=`));
const setCookieLine = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));

function get(path: string, cookie?: string) {
  return call(ORIGIN + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });
}

async function start(provider: string, query = '', cookie?: string) {
  const res = await get(`/api/auth/${provider}/start${query}`, cookie);
  const location = res.headers.get('location') ?? '';
  const url = location.startsWith('http') ? new URL(location) : null;
  return { res, location, url, state: url?.searchParams.get('state') ?? '', oauthCookie: cookieNamed(res, '__Host-dn_oauth') ?? '' };
}

async function callback(provider: string, s: { state: string; oauthCookie: string }, extra = '', cookie?: string) {
  const jar = [s.oauthCookie, cookie].filter(Boolean).join('; ');
  return get(`/api/auth/${provider}/callback?code=the-code&state=${encodeURIComponent(s.state)}${extra}`, jar);
}

async function signInVia(provider: 'google' | 'microsoft', claims: Record<string, unknown>, query = '', cookie?: string) {
  reply(provider, claims);
  const s = await start(provider, query, cookie);
  const res = await callback(provider, s, '', cookie);
  return { s, res };
}

async function mkUser(email: string) {
  const id = crypto.randomUUID().replaceAll('-', '');
  await env.DB.prepare('insert into users (id, email, created_at) values (?, ?, ?)').bind(id, email, Date.now()).run();
  return id;
}
const identitiesOf = async (userId: string) =>
  (await env.DB.prepare('select provider, subject, email from identities where user_id = ?').bind(userId).all<{ provider: string; subject: string; email: string }>()).results;
const userByEmail = (email: string) => env.DB.prepare('select id, email from users where email = ?').bind(email).first<{ id: string; email: string }>();
async function meWith(cookie: string) {
  const r = await get('/api/auth/me', cookie);
  return r.status === 200 ? ((await r.json()) as { user: { id: string; email: string } }).user : null;
}

describe('signing in again replaces the browser\'s session (Ruling AK)', () => {
  it('a provider sign-in destroys the session the browser sent', async () => {
    const { res: first } = await signInVia('google', { sub: 'g-1', email: 'ros@acme.io', email_verified: true });
    const old = cookieNamed(first, '__Host-dn_session')!;
    expect(old).toBeTruthy();
    const before = (await env.DB.prepare('select id_hash from sessions').all<{ id_hash: string }>()).results;
    expect(before).toHaveLength(1);
    const { res } = await signInVia('google', { sub: 'g-1', email: 'ros@acme.io', email_verified: true }, '', old);
    const fresh = cookieNamed(res, '__Host-dn_session')!;
    const after = (await env.DB.prepare('select id_hash from sessions').all<{ id_hash: string }>()).results;
    expect(after).toHaveLength(1);
    expect(after[0]!.id_hash).not.toBe(before[0]!.id_hash);
    expect(await meWith(old)).toBeNull();
    expect(await meWith(fresh)).toMatchObject({ email: 'ros@acme.io' });
  });
});

describe('start', () => {
  it('google: redirects to Google with PKCE S256 and sets a signed 10-minute cookie', async () => {
    const { res, url, oauthCookie } = await start('google', '?return=/account/report?id=abc');
    expect(res.status).toBe(302);
    expect(url!.origin + url!.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url!.searchParams.get('client_id')).toBe('google-client-id');
    expect(url!.searchParams.get('redirect_uri')).toBe('https://datonum.com/api/auth/google/callback');
    expect(url!.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url!.searchParams.get('code_challenge')).toBeTruthy();
    expect(url!.searchParams.get('scope')).toBe('openid email profile');
    expect(url!.searchParams.get('response_type')).toBe('code');
    expect(oauthCookie).toMatch(/^__Host-dn_oauth=/);
    const line = setCookieLine(res, '__Host-dn_oauth')!;
    for (const part of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=600']) expect(line).toContain(part);
    expect(line).not.toContain('Domain');
  });

  it('microsoft: uses tenant common and the openid email profile scopes', async () => {
    const { res, url } = await start('microsoft');
    expect(res.status).toBe(302);
    expect(url!.origin + url!.pathname).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
    expect(url!.searchParams.get('client_id')).toBe('ms-client-id');
    expect(url!.searchParams.get('redirect_uri')).toBe('https://datonum.com/api/auth/microsoft/callback');
    expect(url!.searchParams.get('scope')).toBe('openid email profile');
    expect(url!.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('an unconfigured provider gets the plain error page (503)', async () => {
    const e = env as unknown as { GOOGLE_CLIENT_ID: string };
    const saved = e.GOOGLE_CLIENT_ID;
    e.GOOGLE_CLIENT_ID = '';
    try {
      const res = await get('/api/auth/google/start');
      expect(res.status).toBe(503);
      expect(res.headers.get('content-type')).toContain('text/html');
    } finally {
      e.GOOGLE_CLIENT_ID = saved;
    }
  });

  it('unknown provider is a 404', async () => {
    expect((await get('/api/auth/github/start')).status).toBe(404);
  });

  it('link=1 without a session sends the visitor to sign in', async () => {
    const res = await get('/api/auth/google/start?link=1');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/sign-in?return=%2Faccount');
    expect(cookieNamed(res, '__Host-dn_oauth')).toBeUndefined();
  });
});

describe('admin live event on account creation', () => {
  it('a provider sign-in that creates the account publishes one client event (id only)', async () => {
    const seen: unknown[] = [];
    const off = subscribe({ userId: 'adm', sessionHash: 'h', isAdmin: true }, (e) => seen.push(e));
    await signInVia('google', { sub: 'g-new', email: 'new-oauth@acme.io', email_verified: true });
    const row = await env.DB.prepare('select id from users where email = ?').bind('new-oauth@acme.io').first<{ id: string }>();
    expect(seen).toEqual([{ type: 'admin', change: 'client', userId: row!.id }]);
    off();
  });
});

describe('google callback', () => {
  it('verified email of an existing user signs into that user and adds an identity', async () => {
    const uid = await mkUser('ana@acme.io');
    reply('google', { sub: 'g-1', email: 'Ana@Acme.io', email_verified: true });
    const s = await start('google', '?return=/account/report?id=abc');
    const res = await callback('google', s);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/account/report?id=abc');
    const session = cookieNamed(res, '__Host-dn_session')!;
    expect(session).toBeTruthy();
    expect((await meWith(session))!.id).toBe(uid);
    expect(await identitiesOf(uid)).toEqual([{ provider: 'google', subject: 'g-1', email: 'ana@acme.io' }]);
    // the oauth cookie is cleared
    expect(setCookieLine(res, '__Host-dn_oauth')).toMatch(/Max-Age=0/);
    // the token request carried the code, redirect uri and a verifier that matches the challenge
    const call = tokenCalls[0]!;
    expect(call.body.get('code')).toBe('the-code');
    expect(call.body.get('redirect_uri')).toBe('https://datonum.com/api/auth/google/callback');
    const verifier = call.body.get('code_verifier')!;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(s.url!.searchParams.get('code_challenge')).toBe(challenge);
  });

  it('unknown verified email creates a new user and signs in', async () => {
    const { res } = await signInVia('google', { sub: 'g-2', email: 'new@acme.io', email_verified: true });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/account');
    const user = await userByEmail('new@acme.io');
    expect(user).toBeTruthy();
    expect((await meWith(cookieNamed(res, '__Host-dn_session')!))!.id).toBe(user!.id);
    expect(await identitiesOf(user!.id)).toHaveLength(1);
  });

  it('a provider sign-in writes a provider_signed_in event with the provider and whether the account is new', async () => {
    await env.DB.prepare('delete from funnel_events').run();
    const { res } = await signInVia('google', { sub: 'g-ev', email: 'events@acme.io', email_verified: true });
    expect(res.status).toBe(302);
    const user = await userByEmail('events@acme.io');
    const ev = await env.DB.prepare("select user_id, props from funnel_events where kind = 'provider_signed_in'").all<{ user_id: string; props: Record<string, unknown> }>();
    expect(ev.results).toEqual([{ user_id: user!.id, props: { provider: 'google', created: true } }]);
  });

  it('an identity that is already linked signs in as its user even if the email changed', async () => {
    const uid = await mkUser('old@acme.io');
    await env.DB.prepare("insert into identities (provider, subject, user_id, email) values ('google', 'g-3', ?, 'old@acme.io')").bind(uid).run();
    const { res } = await signInVia('google', { sub: 'g-3', email: 'changed@acme.io', email_verified: true });
    expect((await meWith(cookieNamed(res, '__Host-dn_session')!))!.id).toBe(uid);
    expect(await userByEmail('changed@acme.io')).toBeNull();
  });

  it('email_verified false does not sign in or link', async () => {
    const uid = await mkUser('ana@acme.io');
    const { res } = await signInVia('google', { sub: 'g-4', email: 'ana@acme.io', email_verified: false });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/sign-in?email=ana%40acme.io&verify=1');
    expect(cookieNamed(res, '__Host-dn_session')).toBeUndefined();
    expect(await identitiesOf(uid)).toEqual([]);
  });

  it.each(['https://evil.example', '//evil.example', '/\\evil.example', '/\\/evil.example', 'javascript:alert(1)', 'account', '/a\nb'])(
    'return=%j falls back to /account',
    async (bad) => {
      const { res } = await signInVia('google', { sub: 'g-5', email: 'r@acme.io', email_verified: true }, `?return=${encodeURIComponent(bad)}`);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('/account');
    },
  );

  it('keeps a same-site return path', async () => {
    const { res } = await signInVia('google', { sub: 'g-6', email: 'r@acme.io', email_verified: true }, `?return=${encodeURIComponent('/pricing#top')}`);
    expect(res.headers.get('location')).toBe('/pricing#top');
  });
});

describe('callback errors', () => {
  const page = async (res: Response) => {
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('text/html');
    const t = await res.text();
    expect(t).toContain("Sign-in didn't finish. Go back and try again.");
    expect(t).toContain('href="/sign-in"');
    expect(t).not.toMatch(/access_token|id_token|the-code|Error:|\.ts:/);
    return t;
  };

  it('state mismatch is a 400 page and no session', async () => {
    reply('google', { sub: 'g-7', email: 'm@acme.io', email_verified: true });
    const s = await start('google');
    const res = await callback('google', { ...s, state: 'not-the-state' });
    await page(res);
    expect(cookieNamed(res, '__Host-dn_session')).toBeUndefined();
    expect(tokenCalls).toHaveLength(0);
    expect(setCookieLine(res, '__Host-dn_oauth')).toMatch(/Max-Age=0/);
  });

  it('missing oauth cookie is a 400 page', async () => {
    reply('google', { sub: 'g-8', email: 'm@acme.io', email_verified: true });
    const s = await start('google');
    await page(await callback('google', { ...s, oauthCookie: '' }));
    expect(tokenCalls).toHaveLength(0);
  });

  it('a tampered cookie is rejected', async () => {
    reply('google', { sub: 'g-9', email: 'm@acme.io', email_verified: true });
    const s = await start('google', '?return=/account');
    const [name, value] = s.oauthCookie.split('=') as [string, string];
    const [payload, sig] = value.split('.') as [string, string];
    const forged = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    forged.r = '/pricing';
    const bad = `${name}=${b64(forged)}.${sig}`;
    await page(await callback('google', { ...s, oauthCookie: bad }));
    expect(tokenCalls).toHaveLength(0);
  });

  it('a cookie from the other provider is rejected', async () => {
    reply('microsoft', { sub: 'm-1', email: 'm@acme.io', tid: PERSONAL_TID });
    const s = await start('google');
    await page(await callback('microsoft', s));
    expect(tokenCalls).toHaveLength(0);
  });

  it('provider error parameter is a 400 page', async () => {
    const s = await start('google');
    const res = await get(`/api/auth/google/callback?error=access_denied&state=${s.state}`, s.oauthCookie);
    await page(res);
  });

  it('token exchange failure is a 400 page without details', async () => {
    const s = await start('google');
    tokenReply = { status: 400, body: { error: 'invalid_grant', error_description: 'secret detail' } };
    const res = await callback('google', s);
    const t = await page(res);
    expect(t).not.toContain('secret detail');
  });

  it('an ID token for another client is rejected', async () => {
    tokenReply = { status: 200, body: { access_token: 'at', token_type: 'Bearer', expires_in: 1, id_token: idToken({ aud: 'someone-else', sub: 'x', email: 'a@acme.io', email_verified: true }) } };
    const s = await start('google');
    await page(await callback('google', s));
    expect(await userByEmail('a@acme.io')).toBeNull();
  });
});

describe('microsoft', () => {
  it('unverified email does not link: work tenant without xms_edov, email matches an existing user', async () => {
    const uid = await mkUser('sam@corp.example');
    const { res } = await signInVia('microsoft', { sub: 'm-2', email: 'Sam@Corp.example', tid: WORK_TID });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/sign-in?email=sam%40corp.example&verify=1');
    expect(cookieNamed(res, '__Host-dn_session')).toBeUndefined();
    expect(await identitiesOf(uid)).toEqual([]);
    expect(setCookieLine(res, '__Host-dn_oauth')).toMatch(/Max-Age=0/);
  });

  it('keeps a non-default return path through the verify redirect', async () => {
    await mkUser('sam@corp.example');
    const { res } = await signInVia('microsoft', { sub: 'm-2b', email: 'sam@corp.example', tid: WORK_TID }, '?return=/account/report?id=7');
    expect(res.headers.get('location')).toBe('/sign-in?email=sam%40corp.example&verify=1&return=%2Faccount%2Freport%3Fid%3D7');
  });

  async function codeVerify(email: string, cookie?: string) {
    await call(ORIGIN + '/api/auth/code', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': `198.51.100.${Math.floor(Math.random() * 200) + 1}` },
      body: JSON.stringify({ email, purpose: 'sign-in' }),
    });
    const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
    return call(ORIGIN + '/api/auth/verify', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ email, code: m[1]! + m[2]! }),
    });
  }

  it('after the email code is confirmed in the same browser, the identity links', async () => {
    const uid = await mkUser('sam@corp.example');
    const { res } = await signInVia('microsoft', { sub: 'm-3', email: 'sam@corp.example', tid: WORK_TID });
    const pending = cookieNamed(res, '__Host-dn_pending')!;
    expect(pending).toBeTruthy();
    const pl = setCookieLine(res, '__Host-dn_pending')!;
    for (const part of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=600']) expect(pl).toContain(part);
    const v = await codeVerify('sam@corp.example', pending);
    expect(v.status).toBe(200);
    expect(await identitiesOf(uid)).toEqual([{ provider: 'microsoft', subject: 'm-3', email: 'sam@corp.example' }]);
    expect(setCookieLine(v, '__Host-dn_pending')).toMatch(/Max-Age=0/);
    // next time Microsoft signs straight in
    const again = await signInVia('microsoft', { sub: 'm-3', email: 'sam@corp.example', tid: WORK_TID });
    expect((await meWith(cookieNamed(again.res, '__Host-dn_session')!))!.id).toBe(uid);
  });

  it('a code confirmed from another browser (no pending cookie) does not link', async () => {
    const uid = await mkUser('sam@corp.example');
    await signInVia('microsoft', { sub: 'm-4', email: 'sam@corp.example', tid: WORK_TID });
    const v = await codeVerify('sam@corp.example');
    expect(v.status).toBe(200);
    expect(await identitiesOf(uid)).toEqual([]);
  });

  it('a pending link expires after 10 minutes', async () => {
    const uid = await mkUser('sam@corp.example');
    const { res } = await signInVia('microsoft', { sub: 'm-5', email: 'sam@corp.example', tid: WORK_TID });
    await env.DB.prepare('update pending_identities set expires_at = ?').bind(Date.now() - 1).run();
    await codeVerify('sam@corp.example', cookieNamed(res, '__Host-dn_pending')!);
    expect(await identitiesOf(uid)).toEqual([]);
  });

  it('a pending link only completes for its own email', async () => {
    const uid = await mkUser('sam@corp.example');
    const other = await mkUser('eve@corp.example');
    const { res } = await signInVia('microsoft', { sub: 'm-6', email: 'sam@corp.example', tid: WORK_TID });
    await codeVerify('eve@corp.example', cookieNamed(res, '__Host-dn_pending')!);
    expect(await identitiesOf(other)).toEqual([]);
    expect(await identitiesOf(uid)).toEqual([]);
  });

  it('unverified email that matches no user creates no account until the code is confirmed', async () => {
    const { res } = await signInVia('microsoft', { sub: 'm-7', email: 'fresh@corp.example', tid: WORK_TID });
    expect(res.headers.get('location')).toBe('/sign-in?email=fresh%40corp.example&verify=1');
    expect(await userByEmail('fresh@corp.example')).toBeNull();
    const v = await codeVerify('fresh@corp.example', cookieNamed(res, '__Host-dn_pending')!);
    expect(v.status).toBe(200);
    const user = await userByEmail('fresh@corp.example');
    expect(await identitiesOf(user!.id)).toEqual([{ provider: 'microsoft', subject: 'm-7', email: 'fresh@corp.example' }]);
  });

  it('personal Microsoft accounts count as verified', async () => {
    const uid = await mkUser('pat@outlook.example');
    const { res } = await signInVia('microsoft', { sub: 'm-8', email: 'pat@outlook.example', tid: PERSONAL_TID });
    expect(res.headers.get('location')).toBe('/account');
    expect((await meWith(cookieNamed(res, '__Host-dn_session')!))!.id).toBe(uid);
    expect(await identitiesOf(uid)).toHaveLength(1);
  });

  it('a work tenant with xms_edov true counts as verified', async () => {
    const uid = await mkUser('lee@corp.example');
    const { res } = await signInVia('microsoft', { sub: 'm-9', email: 'lee@corp.example', tid: WORK_TID, xms_edov: true });
    expect((await meWith(cookieNamed(res, '__Host-dn_session')!))!.id).toBe(uid);
  });

  it('xms_edov false is not verified, and preferred_username alone is never verified', async () => {
    const uid = await mkUser('kim@corp.example');
    const a = await signInVia('microsoft', { sub: 'm-10', email: 'kim@corp.example', tid: WORK_TID, xms_edov: false });
    expect(cookieNamed(a.res, '__Host-dn_session')).toBeUndefined();
    const b = await signInVia('microsoft', { sub: 'm-11', preferred_username: 'kim@corp.example', tid: PERSONAL_TID });
    expect(cookieNamed(b.res, '__Host-dn_session')).toBeUndefined();
    expect(await identitiesOf(uid)).toEqual([]);
  });

  it('no email at all is a 400 page', async () => {
    const { res } = await signInVia('microsoft', { sub: 'm-12', tid: WORK_TID });
    expect(res.status).toBe(400);
  });
});

describe('linking and unlinking', () => {
  async function session(email: string) {
    const uid = await mkUser(email);
    const token = `tok-${uid}`;
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))].map((b) => b.toString(16).padStart(2, '0')).join('');
    await env.DB.prepare('insert into sessions (id_hash, user_id, created_at, expires_at) values (?, ?, ?, ?)').bind(hash, uid, Date.now(), Date.now() + 86_400_000 * 20).run();
    return { uid, cookie: `__Host-dn_session=${token}` };
  }

  it('link=1 while signed in links the identity to the current user, even with a different provider email', async () => {
    const { uid, cookie } = await session('me@acme.io');
    const other = await mkUser('other@acme.io');
    const { res } = await signInVia('google', { sub: 'g-20', email: 'other@acme.io', email_verified: true }, '?link=1&return=/account', cookie);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/account');
    expect(cookieNamed(res, '__Host-dn_session')).toBeUndefined();
    expect(await identitiesOf(uid)).toEqual([{ provider: 'google', subject: 'g-20', email: 'other@acme.io' }]);
    expect(await identitiesOf(other)).toEqual([]);
  });

  it('connecting an identity already linked to another user redirects with error=identity_in_use', async () => {
    const { uid, cookie } = await session('me@acme.io');
    const owner = await mkUser('owner@acme.io');
    await env.DB.prepare("insert into identities (provider, subject, user_id, email) values ('google', 'g-21', ?, 'owner@acme.io')").bind(owner).run();
    const { res } = await signInVia('google', { sub: 'g-21', email: 'owner@acme.io', email_verified: true }, '?link=1', cookie);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/account/profile?error=identity_in_use');
    expect(await identitiesOf(uid)).toEqual([]);
    expect(await identitiesOf(owner)).toHaveLength(1);
  });

  it('a second, different account of the same provider redirects with error=identity_exists', async () => {
    const { uid, cookie } = await session('me@acme.io');
    await signInVia('google', { sub: 'g-40', email: 'me@acme.io', email_verified: true }, '?link=1', cookie);
    const { res } = await signInVia('google', { sub: 'g-41', email: 'me2@acme.io', email_verified: true }, '?link=1', cookie);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/account/profile?error=identity_exists');
    expect((await identitiesOf(uid)).map((i) => i.subject)).toEqual(['g-40']);
    // a different provider is fine
    const ms = await signInVia('microsoft', { sub: 'm-40', email: 'me@acme.io', tid: PERSONAL_TID }, '?link=1', cookie);
    expect(ms.res.headers.get('location')).toBe('/account');
    expect(await identitiesOf(uid)).toHaveLength(2);
  });

  it('linking again to the same user is idempotent', async () => {
    const { uid, cookie } = await session('me@acme.io');
    await signInVia('google', { sub: 'g-22', email: 'me@acme.io', email_verified: true }, '?link=1', cookie);
    const { res } = await signInVia('google', { sub: 'g-22', email: 'me@acme.io', email_verified: true }, '?link=1', cookie);
    expect(res.status).toBe(302);
    expect(await identitiesOf(uid)).toHaveLength(1);
  });

  it('a link flow finished without the same session is a 400 page', async () => {
    const a = await session('a@acme.io');
    const b = await session('b@acme.io');
    reply('google', { sub: 'g-23', email: 'a@acme.io', email_verified: true });
    const s = await start('google', '?link=1', a.cookie);
    const res = await callback('google', s, '', b.cookie);
    expect(res.status).toBe(400);
    expect(await identitiesOf(a.uid)).toEqual([]);
    expect(await identitiesOf(b.uid)).toEqual([]);
  });

  const del = (path: string, cookie?: string, origin: string | null = ORIGIN) =>
    call(ORIGIN + path, { method: 'DELETE', headers: { ...(origin ? { Origin: origin } : {}), ...(cookie ? { cookie } : {}) } });

  it('DELETE /api/me/identities/:provider removes only that identity; email-code sign-in still works', async () => {
    const { uid, cookie } = await session('me@acme.io');
    await env.DB.prepare("insert into identities (provider, subject, user_id, email) values ('google', 'g-30', ?, 'me@acme.io'), ('microsoft', 'm-30', ?, 'me@acme.io')").bind(uid, uid).run();
    const res = await del('/api/me/identities/google', cookie);
    expect(res.status).toBe(204);
    expect((await identitiesOf(uid)).map((i) => i.provider)).toEqual(['microsoft']);
    expect((await del('/api/me/identities/google', cookie)).status).toBe(404);
    expect((await del('/api/me/identities/microsoft', cookie)).status).toBe(204);
    expect(await identitiesOf(uid)).toEqual([]);
    expect(await meWith(cookie)).toBeTruthy();
  });

  it('DELETE needs a session, a same-origin request and a known provider', async () => {
    const { cookie } = await session('me@acme.io');
    expect((await del('/api/me/identities/google')).status).toBe(401);
    expect((await del('/api/me/identities/google', cookie, 'https://evil.example')).status).toBe(403);
    expect((await del('/api/me/identities/github', cookie)).status).toBe(404);
  });

  it("cannot remove another user's identity", async () => {
    const { cookie } = await session('me@acme.io');
    const owner = await mkUser('owner@acme.io');
    await env.DB.prepare("insert into identities (provider, subject, user_id, email) values ('google', 'g-31', ?, 'owner@acme.io')").bind(owner).run();
    expect((await del('/api/me/identities/google', cookie)).status).toBe(404);
    expect(await identitiesOf(owner)).toHaveLength(1);
  });
});

describe('callback failures leave one log line with a fixed reason (staging batch 2, item 7)', () => {
  let logs: unknown[][] = [];
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logs.push(args); });
  });
  /** The callback's log lines; none may carry the code, state, cookie, tokens, an email or a provider description. */
  const lines = (s?: { state: string; oauthCookie: string }) => {
    const mine = logs.filter((l) => l[0] === 'oauth callback failed');
    const text = JSON.stringify(logs);
    for (const secret of ['the-code', 'at', 'secret detail', '@acme.io', 'google-client-secret', 'ms-client-secret', ...(s ? [s.state, s.oauthCookie.split('=')[1]!] : [])]) {
      if (secret === 'at') expect(text).not.toMatch(/"at"/);
      else expect(text, secret).not.toContain(secret);
    }
    return mine;
  };
  async function signedInAs(email: string) {
    const uid = await mkUser(email);
    const token = `tok-${uid}`;
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))].map((b) => b.toString(16).padStart(2, '0')).join('');
    await env.DB.prepare('insert into sessions (id_hash, user_id, created_at, expires_at) values (?, ?, ?, ?)').bind(hash, uid, Date.now(), Date.now() + 86_400_000).run();
    return { uid, cookie: `__Host-dn_session=${token}` };
  }

  it('state_invalid: a missing cookie, a forged state', async () => {
    const s = await start('google');
    expect((await callback('google', { ...s, oauthCookie: '' })).status).toBe(400);
    expect((await callback('google', { ...(await start('google')), state: 'not-the-state' })).status).toBe(400);
    expect(lines(s)).toEqual([['oauth callback failed', 'google', 'state_invalid'], ['oauth callback failed', 'google', 'state_invalid']]);
  });

  it('provider_error: the provider\'s short error value only; anything else is "other"', async () => {
    const s = await start('microsoft');
    await get(`/api/auth/microsoft/callback?error=access_denied&error_description=secret%20detail&state=${s.state}`, s.oauthCookie);
    await get(`/api/auth/microsoft/callback?error=${encodeURIComponent('<script>@acme.io')}&state=${s.state}`, s.oauthCookie);
    await get(`/api/auth/microsoft/callback?state=${s.state}`, s.oauthCookie);
    expect(lines(s)).toEqual([
      ['oauth callback failed', 'microsoft', 'provider_error:access_denied'],
      ['oauth callback failed', 'microsoft', 'provider_error:other'],
      ['oauth callback failed', 'microsoft', 'provider_error'],
    ]);
  });

  it('link_mismatch: a link flow finished in another session', async () => {
    const a = await signedInAs('a@acme.io');
    const b = await signedInAs('b@acme.io');
    reply('google', { sub: 'g-l1', email: 'a@acme.io', email_verified: true });
    const s = await start('google', '?link=1', a.cookie);
    expect((await callback('google', s, '', b.cookie)).status).toBe(400);
    expect(lines(s)).toEqual([['oauth callback failed', 'google', 'link_mismatch']]);
  });

  it('token_http_<status>, with the token endpoint\'s error code (a Secret ID pasted as the secret is invalid_client)', async () => {
    const s1 = await start('microsoft');
    tokenReply = { status: 401, body: { error: 'invalid_client', error_description: 'secret detail AADSTS7000215', trace_id: 'x' } };
    expect((await callback('microsoft', s1)).status).toBe(400);
    const s2 = await start('google');
    tokenReply = { status: 500, body: 'not json' };
    await callback('google', s2);
    expect(lines(s1)).toEqual([['oauth callback failed', 'microsoft', 'token_http_401:invalid_client'], ['oauth callback failed', 'google', 'token_http_500']]);
    expect(JSON.stringify(logs)).not.toContain('AADSTS');
  });

  it('token_no_id_token, claims_invalid, exchange_threw', async () => {
    const s1 = await start('google');
    tokenReply = { status: 200, body: { access_token: 'at', token_type: 'Bearer' } };
    await callback('google', s1);
    const s2 = await start('google');
    tokenReply = { status: 200, body: { id_token: idToken({ aud: 'someone-else', sub: 'x', email: 'z@acme.io', email_verified: true }) } };
    await callback('google', s2);
    const s3 = await start('google');
    tokenReply = { status: 200, body: { id_token: idToken({ aud: 'google-client-id', email: 'z@acme.io', email_verified: true }) } };
    await callback('google', s3);
    const s4 = await start('google');
    tokenReply = { status: 200, body: { id_token: 'not.a-jwt.at-all' } };
    await callback('google', s4);
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new TypeError('fetch failed the-code'));
    const s5 = await start('google');
    await callback('google', s5);
    expect(lines(s5).map((l) => l[2])).toEqual(['token_no_id_token', 'claims_invalid', 'claims_invalid', 'claims_invalid', 'exchange_threw']);
  });

  it('no_email', async () => {
    const { s } = await signInVia('microsoft', { sub: 'm-n1', tid: WORK_TID });
    expect(lines(s)).toEqual([['oauth callback failed', 'microsoft', 'no_email']]);
  });

  it('user_create_failed and identity_in_use (races: the database answers as if another request won)', async () => {
    const prepare = env.DB.prepare.bind(env.DB);
    const spy = vi.spyOn(env.DB, 'prepare');
    // The new user never reads back (findOrCreateUser returns null).
    spy.mockImplementation((q: string) => (q.startsWith('select id, email, name, company from users where email')
      ? ({ bind: () => ({ first: async () => null }) } as unknown as ReturnType<typeof prepare>)
      : prepare(q)));
    const a = await signInVia('google', { sub: 'g-r1', email: 'r1@acme.io', email_verified: true });
    expect(a.res.status).toBe(400);
    // The identity is free when looked up, then owned by another user when it is linked.
    const other = await mkUser('owner@acme.io');
    let lookups = 0;
    spy.mockImplementation((q: string) => {
      if (q === 'select user_id from identities where provider = ? and subject = ?' && ++lookups > 1) {
        return { bind: () => ({ first: async () => ({ user_id: other }) }) } as unknown as ReturnType<typeof prepare>;
      }
      return prepare(q);
    });
    const b = await signInVia('google', { sub: 'g-r2', email: 'r2@acme.io', email_verified: true });
    spy.mockRestore();
    expect(b.res.status).toBe(400);
    expect(lines(b.s).map((l) => l.slice(1))).toEqual([['google', 'user_create_failed'], ['google', 'identity_in_use']]);
  });

  it('a sign-in that works logs nothing', async () => {
    const { s, res } = await signInVia('google', { sub: 'g-ok', email: 'ok@acme.io', email_verified: true });
    expect(res.status).toBe(302);
    expect(lines(s)).toEqual([]);
    expect(logs).toEqual([]);
  });
});
