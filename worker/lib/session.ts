import type { MiddlewareHandler } from 'hono';
import type { Env } from '../env';
import { clientHints } from '../platform/request';
import { endSessions } from './bus';
import { fail } from './http';

export type SessionUser = { id: string; email: string; name: string | null; company: string | null };
/** The request's session: the stored hash of its token and when it ends (epoch ms, after any renewal by loadUser). */
export type SessionInfo = { hash: string; expiresAt: number };
type Vars = { user: SessionUser | null; session?: SessionInfo | null };

export const COOKIE_NAME = '__Host-dn_session';
export const SESSION_SECONDS = 2_592_000; // 30 days
const SESSION_MS = SESSION_SECONDS * 1000;
const RENEW_BELOW_MS = 15 * 86_400_000;
const SEEN_EVERY_MS = 3_600_000;

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function sessionCookie(token: string): string {
  return `${COOKIE_NAME}=${token}; Max-Age=${SESSION_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

export function clearCookie(): string {
  return `${COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

/** Short human label such as "Chrome on macOS" from a User-Agent string. */
export function deviceLabel(ua: string | null | undefined): string | null {
  if (!ua) return null;
  const browser = /Edg(e|A|iOS)?\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox\/|FxiOS\//.test(ua)
        ? 'Firefox'
        : /Chrome\/|CriOS\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : null;
  const os = /iPhone/.test(ua)
    ? 'iOS'
    : /iPad/.test(ua)
      ? 'iPadOS'
      : /Android/.test(ua)
        ? 'Android'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Mac OS X|Macintosh/.test(ua)
            ? 'macOS'
            : /CrOS/.test(ua)
              ? 'ChromeOS'
              : /Linux/.test(ua)
                ? 'Linux'
                : null;
  if (!browser && !os) return null;
  return `${browser ?? 'Browser'}${os ? ` on ${os}` : ''}`;
}

export function placeLabel(cf: { city?: string; country?: string } | undefined): string | null {
  const parts = [cf?.city, cf?.country].filter((p): p is string => !!p);
  return parts.length ? parts.join(', ') : null;
}

/** Creates a session row (token stored only as sha256) and returns the Set-Cookie value. */
export async function createSession(env: Env, userId: string, req: Request): Promise<string> {
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  const hints = clientHints(req);
  await env.DB.prepare('insert into sessions (id_hash, user_id, created_at, expires_at, device, place, last_seen) values (?, ?, ?, ?, ?, ?, ?)')
    .bind(await sha256Hex(token), userId, now, now + SESSION_MS, deviceLabel(req.headers.get('user-agent')), placeLabel({ city: hints.city ?? undefined, country: hints.country ?? undefined }), now)
    .run();
  return sessionCookie(token);
}

export function readToken(req: Request): string | null {
  const header = req.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE_NAME) {
      const v = part.slice(i + 1).trim();
      return v || null;
    }
  }
  return null;
}

/** Deletes the session behind the request's cookie, if any, and ends that session's live streams (sign-out, sign-in again). */
export async function destroySession(env: Env, req: Request): Promise<void> {
  const token = readToken(req);
  if (!token) return;
  const hash = await sha256Hex(token);
  const gone = await env.DB.prepare('delete from sessions where id_hash = ? returning user_id').bind(hash).first<{ user_id: string }>();
  if (gone) endSessions(gone.user_id, hash);
}

/** Signing in again in a browser that already holds a session: that old session ends, a new one starts. Returns the Set-Cookie value. */
export async function replaceSession(env: Env, userId: string, req: Request): Promise<string> {
  await destroySession(env, req);
  return createSession(env, userId, req);
}

/**
 * Sets c.var.user from the session cookie (null when absent, unknown or expired) and c.var.session to its hash and expiry;
 * renews sessions with under 15 days left.
 */
export function loadUser(): MiddlewareHandler<{ Bindings: Env; Variables: Vars }> {
  return async (c, next) => {
    c.set('user', null);
    c.set('session', null);
    const token = readToken(c.req.raw);
    if (token) {
      const idHash = await sha256Hex(token);
      const now = Date.now();
      const row = await c.env.DB.prepare(
        'select s.expires_at as expires_at, s.last_seen as last_seen, u.id as id, u.email as email, u.name as name, u.company as company from sessions s join users u on u.id = s.user_id where s.id_hash = ?',
      )
        .bind(idHash)
        .first<{ expires_at: number; last_seen: number | null; id: string; email: string; name: string | null; company: string | null }>();
      if (row && row.expires_at > now) {
        c.set('user', { id: row.id, email: row.email, name: row.name, company: row.company });
        const renew = row.expires_at - now < RENEW_BELOW_MS;
        const seen = row.last_seen === null || now - row.last_seen >= SEEN_EVERY_MS;
        c.set('session', { hash: idHash, expiresAt: renew ? now + SESSION_MS : row.expires_at });
        if (renew || seen) {
          // One batch covers both; last_seen moves at most once an hour per session, and the account's
          // last_seen_at moves with it so the dormant-account job never sees an active user as dormant.
          const stmts = [
            c.env.DB.prepare('update sessions set expires_at = ?, last_seen = ? where id_hash = ?').bind(renew ? now + SESSION_MS : row.expires_at, seen ? now : row.last_seen, idHash),
          ];
          if (seen) stmts.push(c.env.DB.prepare('update users set last_seen_at = ? where id = ?').bind(now, row.id));
          await c.env.DB.batch(stmts);
          if (renew) c.header('Set-Cookie', sessionCookie(token));
        }
      } else if (row) {
        await c.env.DB.prepare('delete from sessions where id_hash = ?').bind(idHash).run();
      }
    }
    await next();
  };
}

export function requireUser(): MiddlewareHandler<{ Bindings: Env; Variables: Vars }> {
  return async (c, next) => {
    if (!c.get('user')) return fail(c, 401, 'signed_out');
    await next();
  };
}
