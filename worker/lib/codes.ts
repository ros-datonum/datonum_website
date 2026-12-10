import type { Env } from '../env';
import { randomId } from './ids';
import { MailError, mailerFor } from './mailer';
import { signInCodeEmail } from './emails';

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

/** Applies the rate limits, replaces older unused codes, stores the hash and emails the code. */
export async function issueCode(env: Env, email: string, purpose: CodePurpose, ip: string): Promise<IssueResult> {
  const now = Date.now();
  const addrKey = await hmacHex(env.CODE_PEPPER, `email:${email}`);
  const netKey = await hmacHex(env.CODE_PEPPER, ip || 'unknown');
  const since = now - HOUR_MS;

  const rows = (
    await env.DB.prepare('select key, at from rate_events where key in (?, ?) and at > ? order by at asc')
      .bind(addrKey, netKey, since)
      .all<{ key: string; at: number }>()
  ).results;
  const addr = rows.filter((r) => r.key === addrKey);
  const net = rows.filter((r) => r.key === netKey);

  const last = addr.at(-1);
  if (last && now - last.at < RESEND_AFTER_S * 1000) {
    return { ok: false, reason: 'too_many', retryAfter: Math.ceil((RESEND_AFTER_S * 1000 - (now - last.at)) / 1000) };
  }
  if (addr.length >= PER_ADDRESS_PER_HOUR) {
    return { ok: false, reason: 'too_many', retryAfter: Math.max(1, Math.ceil((addr[0]!.at + HOUR_MS - now) / 1000)) };
  }
  if (net.length >= PER_NETWORK_PER_HOUR) {
    return { ok: false, reason: 'too_many', retryAfter: Math.max(1, Math.ceil((net[0]!.at + HOUR_MS - now) / 1000)) };
  }

  const code = generateCode();
  const id = randomId();
  await env.DB.batch([
    env.DB.prepare('delete from rate_events where at <= ?').bind(since),
    env.DB.prepare('insert into rate_events (key, at) values (?, ?), (?, ?)').bind(addrKey, now, netKey, now),
    env.DB.prepare('update email_codes set used_at = ? where email = ? and purpose = ? and used_at is null').bind(now, email, purpose),
    env.DB.prepare(
      'insert into email_codes (id, email, purpose, code_hash, expires_at, attempts, created_at) values (?, ?, ?, ?, ?, 0, ?)',
    ).bind(id, email, purpose, await hmacHex(env.CODE_PEPPER, `${email}:${code}`), now + CODE_TTL_MS, now),
  ]);

  try {
    const mail = signInCodeEmail(code);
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
export async function verifyCode(env: Env, email: string, purpose: CodePurpose, rawCode: string): Promise<VerifyResult> {
  const code = rawCode.replace(/[\s-]/g, '');
  if (!/^\d{6}$/.test(code)) return 'wrong_code';
  const now = Date.now();
  const row = await env.DB.prepare(
    'select id, code_hash, expires_at, attempts from email_codes where email = ? and purpose = ? and used_at is null order by created_at desc limit 1',
  )
    .bind(email, purpose)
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
