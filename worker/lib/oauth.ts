import { decodeIdToken, generateCodeVerifier, generateState, Google, MicrosoftEntraId } from 'arctic';
import type { Context } from 'hono';
import type { Env } from '../env';
import { hmacHex, normalizeEmail, timingSafeEqual } from './codes';

export type Provider = 'google' | 'microsoft';

export function isProvider(v: string): v is Provider {
  return v === 'google' || v === 'microsoft';
}

/** Tenant id Microsoft uses for personal (consumer) accounts; their email is verified by Microsoft. */
export const PERSONAL_MS_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

export const OAUTH_COOKIE = '__Host-dn_oauth';
export const PENDING_COOKIE = '__Host-dn_pending';
export const OAUTH_SECONDS = 600;
const SCOPES = ['openid', 'email', 'profile'];

const secure = (name: string, value: string, maxAge: number) => `${name}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;
export const clearOauthCookie = () => secure(OAUTH_COOKIE, '', 0);
export const clearPendingCookie = () => secure(PENDING_COOKIE, '', 0);
export const pendingCookie = (token: string) => secure(PENDING_COOKIE, token, OAUTH_SECONDS);

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim() || null;
  }
  return null;
}

function clientId(env: Env, p: Provider): string {
  return p === 'google' ? env.GOOGLE_CLIENT_ID : env.MICROSOFT_CLIENT_ID;
}

export function isConfigured(env: Env, p: Provider): boolean {
  return !!clientId(env, p) && !!(p === 'google' ? env.GOOGLE_CLIENT_SECRET : env.MICROSOFT_CLIENT_SECRET);
}

function client(env: Env, p: Provider) {
  const redirect = `${env.SITE_URL}/api/auth/${p}/callback`;
  return p === 'google'
    ? new Google(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, redirect)
    : new MicrosoftEntraId('common', env.MICROSOFT_CLIENT_ID, env.MICROSOFT_CLIENT_SECRET, redirect);
}

/** Only same-site paths: one leading slash, no backslash, no control characters. Anything else is /account. */
export function safeReturn(input: string | null | undefined): string {
  const fallback = '/account';
  if (!input || input.length > 500) return fallback;
  if (!input.startsWith('/') || input.startsWith('//')) return fallback;
  if (/[\\\u0000-\u001f\u007f]/.test(input)) return fallback;
  try {
    if (new URL(input, 'https://site.invalid').origin !== 'https://site.invalid') return fallback;
  } catch {
    return fallback;
  }
  return input;
}

// ---- the signed state cookie ---------------------------------------------------------------

export type OauthState = {
  /** provider */ p: Provider;
  /** state */ s: string;
  /** PKCE verifier */ v: string;
  /** return path */ r: string;
  /** link flag */ l: boolean;
  /** user id the link belongs to (link flow only) */ u: string | null;
  /** expiry, epoch ms */ x: number;
};

const enc = new TextEncoder();
const b64url = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const macKey = (env: Env) => `oauth-cookie:${env.CODE_PEPPER}`;

async function sealState(env: Env, st: OauthState): Promise<string> {
  const payload = b64url(enc.encode(JSON.stringify(st)));
  return `${payload}.${await hmacHex(macKey(env), payload)}`;
}

/** Returns the state only if the HMAC matches, it has not expired and it belongs to this provider. */
export async function openState(env: Env, raw: string | null, provider: Provider): Promise<OauthState | null> {
  if (!raw) return null;
  const [payload, sig, extra] = raw.split('.');
  if (!payload || !sig || extra !== undefined) return null;
  if (!timingSafeEqual(await hmacHex(macKey(env), payload), sig)) return null;
  try {
    const st = JSON.parse(new TextDecoder().decode(unb64url(payload))) as OauthState;
    if (st.p !== provider || typeof st.s !== 'string' || typeof st.v !== 'string' || typeof st.r !== 'string') return null;
    if (typeof st.x !== 'number' || st.x < Date.now()) return null;
    return st;
  } catch {
    return null;
  }
}

/** Builds the provider authorization URL and the integrity-protected cookie that holds state, PKCE verifier and return path. */
export async function beginAuthorization(
  env: Env,
  provider: Provider,
  opts: { returnPath: string; link: boolean; userId: string | null },
): Promise<{ url: string; cookie: string }> {
  const state = generateState();
  const verifier = generateCodeVerifier();
  const url = client(env, provider).createAuthorizationURL(state, verifier, SCOPES);
  const sealed = await sealState(env, {
    p: provider,
    s: state,
    v: verifier,
    r: opts.returnPath,
    l: opts.link,
    u: opts.link ? opts.userId : null,
    x: Date.now() + OAUTH_SECONDS * 1000,
  });
  return { url: url.toString(), cookie: secure(OAUTH_COOKIE, sealed, OAUTH_SECONDS) };
}

// ---- claims --------------------------------------------------------------------------------

export type Claims = { subject: string; email: string | null; emailVerified: boolean };

const truthy = (v: unknown) => v === true || v === 'true';

/**
 * Reads the identity out of the ID token. The token came straight from the provider's token endpoint
 * over TLS in exchange for our one-time code and client secret, so (per OpenID Connect Core 3.1.3.7)
 * no JWKS signature check is needed. We still check the audience is our client id.
 */
export function claimsFrom(provider: Provider, idToken: string, expectedAud: string): Claims | null {
  let c: Record<string, unknown>;
  try {
    c = decodeIdToken(idToken) as Record<string, unknown>;
  } catch {
    return null;
  }
  const aud = c.aud;
  if (!(aud === expectedAud || (Array.isArray(aud) && aud.includes(expectedAud)))) return null;
  if (typeof c.sub !== 'string' || !c.sub) return null;
  if (provider === 'google') {
    const email = normalizeEmail(c.email);
    return { subject: c.sub, email, emailVerified: !!email && truthy(c.email_verified) };
  }
  // Microsoft: personal accounts (tid) are verified by Microsoft; work tenants must say xms_edov.
  // preferred_username is a sign-in name, not a verified address, so it is only a fallback and never verified.
  const fromEmail = normalizeEmail(c.email);
  const email = fromEmail ?? normalizeEmail(c.preferred_username);
  const verified = c.tid === PERSONAL_MS_TENANT || truthy(c.xms_edov);
  return { subject: c.sub, email, emailVerified: !!fromEmail && verified };
}

/** Exchanges the authorization code (with the PKCE verifier) for an ID token and returns its claims; null on any failure. */
export async function exchangeCode(env: Env, provider: Provider, code: string, verifier: string): Promise<Claims | null> {
  try {
    const tokens = await client(env, provider).validateAuthorizationCode(code, verifier);
    return claimsFrom(provider, tokens.idToken(), clientId(env, provider));
  } catch (err) {
    console.error('oauth exchange failed', provider, err instanceof Error ? err.name : 'unknown');
    return null;
  }
}

/** Small plain page for failed sign-ins: no stack, no token contents. */
export function errorPage(c: Context, status = 400, text = "Sign-in didn't finish. Go back and try again.", linkHref = '/sign-in', linkText = 'Back to sign in', code?: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Sign-in</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"${code ? ` data-error="${code}"` : ''}><p>${text}</p><p><a href="${linkHref}">${linkText}</a></p></body></html>`;
  c.header('Content-Type', 'text/html; charset=utf-8');
  c.header('Cache-Control', 'no-store');
  return c.body(html, status as never);
}

// ---- identities ----------------------------------------------------------------------------

/** Adds the identity for the user unless it already exists. Returns false when another user owns it. */
export async function linkIdentity(env: Env, provider: Provider, subject: string, userId: string, email: string | null): Promise<boolean> {
  await env.DB.prepare('insert or ignore into identities (provider, subject, user_id, email) values (?, ?, ?, ?)').bind(provider, subject, userId, email).run();
  const owner = await env.DB.prepare('select user_id from identities where provider = ? and subject = ?').bind(provider, subject).first<{ user_id: string }>();
  return owner?.user_id === userId;
}

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Stores an identity whose email the provider did not vouch for. It is tied to a random token that goes
 * into a cookie on this browser only, so a code confirmed elsewhere (say, by the real owner of the address
 * after someone else started the flow) cannot link it. Returns the cookie token.
 */
export async function createPending(env: Env, provider: Provider, subject: string, email: string): Promise<string> {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('delete from pending_identities where expires_at <= ?').bind(now),
    env.DB.prepare('insert or replace into pending_identities (provider, subject, email, token_hash, expires_at) values (?, ?, ?, ?, ?)').bind(
      provider,
      subject,
      email,
      await sha256Hex(token),
      now + OAUTH_SECONDS * 1000,
    ),
  ]);
  return token;
}

/** After the email code for `email` is confirmed: links pending identities held by this browser for that email. */
export async function completePending(env: Env, req: Request, email: string, userId: string): Promise<void> {
  const token = readCookie(req, PENDING_COOKIE);
  if (!token) return;
  const hash = await sha256Hex(token);
  const rows = (
    await env.DB.prepare('select provider, subject from pending_identities where token_hash = ? and email = ? and expires_at > ?')
      .bind(hash, email, Date.now())
      .all<{ provider: string; subject: string }>()
  ).results;
  for (const r of rows) if (isProvider(r.provider)) await linkIdentity(env, r.provider, r.subject, userId, email);
  await env.DB.prepare('delete from pending_identities where token_hash = ? and email = ?').bind(hash, email).run();
}
