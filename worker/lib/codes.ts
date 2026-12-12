import type { Db, Env } from '../env';
import { randomId } from './ids';
import { MailError, mailerFor } from './mailer';
import { changeEmailCodeEmail, signInCodeEmail } from './emails';

export type CodePurpose = 'sign-in' | 'change-email';
export const PURPOSES: readonly CodePurpose[] = ['sign-in', 'change-email'];

const CODE_TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;
const RESEND_AFTER_S = 30;
const HOUR_MS = 3_600_000;
const PER_ADDRESS_PER_HOUR = 5;
const PER_NETWORK_PER_HOUR = 20;

/** Trim and lowercase; null unless exactly one `@` with a dot inside the domain, at most 254 chars. */
export function normalizeEmail(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const s = input.trim().toLowerCase();
  if (s.length === 0 || s.length > 254) return null;
  if (/\s/.test(s)) return null;
  const parts = s.split('@');
  if (parts.length !== 2) return null;
  const [local, domain] = parts as [string, string];
  if (!local || !domain) return null;
  if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return null;
  return s;
}

const enc = new TextEncoder();

export async function hmacHex(key: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(message)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time string comparison (the length is not secret: both sides are fixed-length hex digests). */
export function timingSafeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** Uniform 6 digits from crypto.getRandomValues (rejection sampling, no modulo bias). */
export function generateCode(): string {
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf);
  while (buf[0]! >= limit);
  return String(buf[0]! % 1_000_000).padStart(6, '0');
}

export type IssueResult =
  | { ok: true; resendAfter: number }
  | { ok: false; reason: 'too_many'; retryAfter: number }
  | { ok: false; reason: 'mail_failed' };

const DAY_MS = 86_400_000;
const PER_ADDRESS_PER_DAY = 10;

/** IPv4 unchanged; IPv6 (and IPv4-mapped) reduced so one household or provider /64 shares a limit. */
export function networkId(ip: string): string {
  const v = ip.trim().toLowerCase();
  if (!v) return 'unknown';
  if (!v.includes(':')) return v;
  const mapped = /^(?:::ffff:|0:0:0:0:0:ffff:)(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped) return mapped[1]!;
  const [head, tail] = v.split('::') as [string, string | undefined];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  const first4 = groups.slice(0, 4).map((g) => (parseInt(g || '0', 16) || 0).toString(16));
  while (first4.length < 4) first4.push('0');
  return `v6:${first4.join(':')}`;
}

/** Counts a key's events in its windows: is there room for one more? Call it only while holding the key's lock. */
async function hasRoom(db: Db, key: string, now: number, perHour: number, perDay: number | null): Promise<boolean> {
  const r = (await db
    .prepare(
      `select count(*) filter (where at > ?) as hour, count(*) as day, count(*) filter (where at > ?) as recent
       from rate_events where key = ? and at > ?`,
    )
    .bind(now - HOUR_MS, now - RESEND_AFTER_S * 1000, key, now - DAY_MS)
    .first<{ hour: number; day: number; recent: number }>())!;
  if (r.hour >= perHour) return false;
  // The daily cap and the 30 s resend wait apply to an address; a network has only the hourly limit.
  if (perDay !== null && (r.day >= perDay || r.recent > 0)) return false;
  return true;
}

async function retryAfterFor(env: Env, addrKey: string, netKey: string, now: number): Promise<number> {
  const rows = (
    await env.DB.prepare('select key, at from rate_events where key in (?, ?) and at > ? order by at asc')
      .bind(addrKey, netKey, now - DAY_MS)
      .all<{ key: string; at: number }>()
  ).results;
  const addr = rows.filter((r) => r.key === addrKey);
  const net = rows.filter((r) => r.key === netKey && r.at > now - HOUR_MS);
  const candidates: number[] = [];
  const last = addr.at(-1);
  if (last && now - last.at < RESEND_AFTER_S * 1000) candidates.push(last.at + RESEND_AFTER_S * 1000 - now);
  const addrHour = addr.filter((r) => r.at > now - HOUR_MS);
  if (addrHour.length >= PER_ADDRESS_PER_HOUR) candidates.push(addrHour[0]!.at + HOUR_MS - now);
  if (addr.length >= PER_ADDRESS_PER_DAY) candidates.push(addr[0]!.at + DAY_MS - now);
  if (net.length >= PER_NETWORK_PER_HOUR) candidates.push(net[0]!.at + HOUR_MS - now);
  // The caller waits for the slowest limit that applies.
  return Math.max(1, Math.ceil(Math.max(0, ...candidates) / 1000));
}

export type Reservation = { ok: true } | { ok: false; reason: 'too_many'; retryAfter: number };

/**
 * Reserves one code request against the per-address and per-network limits. Count and insert run in one transaction
 * that first takes a transaction-scoped advisory lock per key (V4): under Postgres READ COMMITTED two parallel requests
 * could otherwise both count the same free slot. The locks are taken in key order, so two requests never wait on each
 * other crosswise. Nothing is inserted unless both limits have room, so a refused request never uses up (or gives back)
 * a slot of the other limit.
 */
export async function reserveCodeSlots(env: Env, email: string, ip: string): Promise<Reservation> {
  const now = Date.now();
  const addrKey = await hmacHex(env.CODE_PEPPER, `email:${email}`);
  const netKey = await hmacHex(env.CODE_PEPPER, networkId(ip));

  const ok = await env.DB.tx(async (db) => {
    for (const key of [addrKey, netKey].sort()) await db.prepare('select pg_advisory_xact_lock(hashtext(?))').bind(key).run();
    if (!(await hasRoom(db, addrKey, now, PER_ADDRESS_PER_HOUR, PER_ADDRESS_PER_DAY))) return false;
    if (!(await hasRoom(db, netKey, now, PER_NETWORK_PER_HOUR, null))) return false;
    await db.prepare('insert into rate_events (key, at) values (?, ?), (?, ?)').bind(addrKey, now, netKey, now).run();
    return true;
  });
  // Old events are removed here, after the locks are released (AE2): a global delete inside the transaction would hold
  // the key locks for as long as it ran. Counting ignores events older than a day, so a failure here changes nothing.
  await env.DB.prepare('delete from rate_events where at <= ?').bind(now - DAY_MS).run().catch(() => undefined);
  if (ok) return { ok: true };
  return { ok: false, reason: 'too_many', retryAfter: await retryAfterFor(env, addrKey, netKey, now) };
}

/**
 * Reserves one event against a limit of `limit` per `windowMs` for `rawKey` (P13). The key is stored only as
 * hmac(CODE_PEPPER, rawKey). Same pattern as `reserveCodeSlots`: the key's advisory lock, count and insert in one
 * transaction, pruning after commit. Callers prefix the raw key with a scope (`confirm:{orderId}`, `scans:{network}`) so
 * different limits stay apart in the shared `rate_events` table.
 */
export async function reserveKeySlot(env: Env, rawKey: string, limit: number, windowMs: number): Promise<Reservation> {
  const now = Date.now();
  const key = await hmacHex(env.CODE_PEPPER, rawKey);
  const retry = await env.DB.tx(async (db) => {
    await db.prepare('select pg_advisory_xact_lock(hashtext(?))').bind(key).run();
    const rows = (await db.prepare('select at from rate_events where key = ? and at > ? order by at asc').bind(key, now - windowMs).all<{ at: number }>()).results;
    if (rows.length >= limit) return Math.max(1, Math.ceil((rows[0]!.at + windowMs - now) / 1000));
    await db.prepare('insert into rate_events (key, at) values (?, ?)').bind(key, now).run();
    return 0;
  });
  await env.DB.prepare('delete from rate_events where at <= ?').bind(now - DAY_MS).run().catch(() => undefined);
  return retry === 0 ? { ok: true } : { ok: false, reason: 'too_many', retryAfter: retry };
}

/** Reserves one event against a per-network limit (V10: anonymous scan facts): `reserveKeySlot` on `{scope}:{networkId(ip)}`. */
export function reserveNetworkSlot(env: Env, scope: string, ip: string, limit: number, windowMs: number): Promise<Reservation> {
  return reserveKeySlot(env, `${scope}:${networkId(ip)}`, limit, windowMs);
}

/** `change-email` codes are kept per account (stored purpose "change-email:{userId}"), so another account can neither use, replace nor burn them. */
const storedPurpose = (purpose: CodePurpose, scope?: string) => (scope ? `${purpose}:${scope}` : purpose);

/**
 * Applies the rate limits (unless the caller already reserved them), replaces older unused codes, stores the hash and emails the code.
 * `scope` ties the code to one account (used for change-email).
 */
export async function issueCode(
  env: Env,
  email: string,
  purpose: CodePurpose,
  ip: string,
  opts: { scope?: string; reserved?: boolean } = {},
): Promise<IssueResult> {
  const now = Date.now();
  if (!opts.reserved) {
    const r = await reserveCodeSlots(env, email, ip);
    if (!r.ok) return r;
  }
  const stored = storedPurpose(purpose, opts.scope);

  const code = generateCode();
  const id = randomId();
  await env.DB.batch([
    env.DB.prepare('update email_codes set used_at = ? where email = ? and purpose = ? and used_at is null').bind(now, email, stored),
    env.DB.prepare(
      'insert into email_codes (id, email, purpose, code_hash, expires_at, attempts, created_at) values (?, ?, ?, ?, ?, 0, ?)',
    ).bind(id, email, stored, await hmacHex(env.CODE_PEPPER, `${email}:${code}`), now + CODE_TTL_MS, now),
  ]);

  try {
    const mail = purpose === 'change-email' ? changeEmailCodeEmail(code) : signInCodeEmail(code);
    await mailerFor(env).send({ to: email, subject: mail.subject, html: mail.html, text: mail.text, tags: [purpose] });
  } catch (err) {
    await env.DB.prepare('delete from email_codes where id = ?').bind(id).run();
    console.error('code email failed', err instanceof MailError ? `status ${err.status}` : 'unknown');
    return { ok: false, reason: 'mail_failed' };
  }
  return { ok: true, resendAfter: RESEND_AFTER_S };
}

export type VerifyResult = 'ok' | 'wrong_code' | 'expired';

/** Checks a code for (email, purpose). Single use; five wrong attempts kill it. */
export async function verifyCode(env: Env, email: string, purpose: CodePurpose, rawCode: string, scope?: string): Promise<VerifyResult> {
  const code = rawCode.replace(/[\s-]/g, '');
  if (!/^\d{6}$/.test(code)) return 'wrong_code';
  const now = Date.now();
  const row = await env.DB.prepare(
    'select id, code_hash, expires_at, attempts from email_codes where email = ? and purpose = ? and used_at is null order by created_at desc limit 1',
  )
    .bind(email, storedPurpose(purpose, scope))
    .first<{ id: string; code_hash: string; expires_at: number; attempts: number }>();
  if (!row || row.attempts >= MAX_ATTEMPTS) return 'wrong_code';
  if (row.expires_at <= now) return 'expired';

  // Count the attempt before comparing, so parallel guesses cannot exceed the limit.
  const bump = await env.DB.prepare('update email_codes set attempts = attempts + 1 where id = ? and used_at is null and attempts < ?')
    .bind(row.id, MAX_ATTEMPTS)
    .run();
  if (bump.meta.changes !== 1) return 'wrong_code';

  const expected = await hmacHex(env.CODE_PEPPER, `${email}:${code}`);
  if (!timingSafeEqual(expected, row.code_hash)) return 'wrong_code';

  const used = await env.DB.prepare('update email_codes set used_at = ? where id = ? and used_at is null').bind(now, row.id).run();
  return used.meta.changes === 1 ? 'ok' : 'wrong_code';
}
