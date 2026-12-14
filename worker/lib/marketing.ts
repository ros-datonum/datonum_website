// Marketing email consent (plan 4, Task 11). Who may get a marketing email: not opted out, and either consented (the box at
// sign-up, or the profile toggle) or a client with a paid order (LSSI art. 21.2). An opt-out wins over an earlier consent;
// a later consent (the profile toggle) re-enables. The times live on `users` (0003): consent time and wording version,
// opt-out time, last send time (W13, a time only, not a log).
//
// The unsubscribe link carries the user id and a keyed digest of it, so it works without a sign-in and cannot be guessed for
// another account. Nothing about the token is stored.
import { createHmac } from 'node:crypto';
import type { Env } from '../env';
import type { Db } from '../platform/pg';
import { publishAdmin } from './bus';

/** The wording of the box at sign-up (scan step and sign-in page). A change to that text needs a new version. */
export const CONSENT_VERSION = '2026-12-14';
/** The wording of the profile toggle "Tips and offers" (W12). */
export const PROFILE_CONSENT_VERSION = 'profile-2026-12-14';

export type MarketingState = 'consented' | 'client' | 'opted_out' | 'none';

/** Opted out wins when the opt-out is at or after the consent; a later consent re-enables. */
export function marketingState(u: { consentAt: number | null; optedOutAt: number | null }, hasPaidOrder: boolean): MarketingState {
  if (u.optedOutAt !== null && (u.consentAt === null || u.optedOutAt >= u.consentAt)) return 'opted_out';
  if (u.consentAt !== null) return 'consented';
  return hasPaidOrder ? 'client' : 'none';
}

export function marketingEligible(state: MarketingState): boolean {
  return state === 'consented' || state === 'client';
}

/** HMAC-SHA256(CODE_PEPPER, 'unsubscribe:' + userId), hex. */
export function unsubscribeToken(env: Pick<Env, 'CODE_PEPPER'>, userId: string): string {
  return createHmac('sha256', env.CODE_PEPPER).update(`unsubscribe:${userId}`).digest('hex');
}

const query = (env: Pick<Env, 'CODE_PEPPER'>, userId: string) => `u=${encodeURIComponent(userId)}&t=${unsubscribeToken(env, userId)}`;

/** The page a person opens from the link in the email (one button, no sign-in). */
export function unsubscribeUrl(env: Pick<Env, 'SITE_URL' | 'CODE_PEPPER'>, userId: string): string {
  return `${env.SITE_URL}/unsubscribe?${query(env, userId)}`;
}

/** The `List-Unsubscribe` target: mail providers POST `List-Unsubscribe=One-Click` to it (RFC 8058). */
export function unsubscribePostUrl(env: Pick<Env, 'SITE_URL' | 'CODE_PEPPER'>, userId: string): string {
  return `${env.SITE_URL}/api/marketing/unsubscribe?${query(env, userId)}`;
}

const tellAdmin = (db: Db, userId: string) => db.afterCommit(() => publishAdmin({ type: 'admin', change: 'client', userId }));

/** Records a consent with the wording `version`. The admin pages hear of it after commit. */
export async function setConsent(db: Db, userId: string, version: string, now: number): Promise<void> {
  const r = await db.prepare('update users set marketing_consent_at = ?, marketing_consent_version = ? where id = ?').bind(now, version, userId).run();
  if (r.meta.changes) tellAdmin(db, userId);
}

/**
 * Records an opt-out. Idempotent: an account already opted out keeps its first opt-out time and nothing is published.
 * Resolves true when it changed something.
 */
export async function optOut(db: Db, userId: string, now: number): Promise<boolean> {
  const r = await db
    .prepare(
      `update users set marketing_opted_out_at = ? where id = ?
         and (marketing_opted_out_at is null or (marketing_consent_at is not null and marketing_consent_at > marketing_opted_out_at))`,
    )
    .bind(now, userId)
    .run();
  if (r.meta.changes) tellAdmin(db, userId);
  return r.meta.changes > 0;
}

/** The account's marketing state and the time of the last marketing email (null when none, or no such account). */
export async function loadMarketing(db: Db, userId: string): Promise<{ state: MarketingState; lastSentAt: number | null }> {
  const u = await db
    .prepare(
      `select marketing_consent_at as "consentAt", marketing_opted_out_at as "optedOutAt", marketing_last_sent_at as "lastSentAt",
              exists (select 1 from orders o where o.user_id = users.id and o.paid_at is not null) as paid
         from users where id = ?`,
    )
    .bind(userId)
    .first<{ consentAt: number | null; optedOutAt: number | null; lastSentAt: number | null; paid: boolean }>();
  if (!u) return { state: 'none', lastSentAt: null };
  return { state: marketingState(u, u.paid), lastSentAt: u.lastSentAt };
}

/** Unsubscribe posts with a bad or missing token, per network: 30 per 10 minutes, as the other public posts (V10). */
export const UNSUBSCRIBE_LIMIT = 30;
export const UNSUBSCRIBE_WINDOW_MS = 10 * 60_000;
