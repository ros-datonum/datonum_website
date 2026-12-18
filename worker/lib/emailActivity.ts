// Email activity (batch 4, item 5; owner decision A1). Brevo can link opens and tracked clicks of our emails to the person
// (`contactPixelTrackingConsent: true` per recipient) or count them anonymously (`false`). The account has per-contact consent
// on and "track unknown consent" off, so every send says which. A person turns it on in their profile ("Email activity", off
// by default) and off there or with the revoke link in the footer of every email they get while it is on. The choice is
// on `users` (0004): `email_activity`, when it last changed and the wording version. docs/data-catalogue.md, section K.
//
// The revoke link carries the user id and a keyed digest of `email-activity:<id>`: its own purpose, so an unsubscribe token
// cannot stop tracking and a revoke token cannot unsubscribe. Nothing about the token is stored.
import { createHmac } from 'node:crypto';
import type { Env } from '../env';
import type { Db } from '../platform/pg';
import { publishAdmin } from './bus';
import { esc, small, TEAL, type Block } from './emails';

/** The wording of the profile toggle "Email activity". A change to that text needs a new version. */
export const EMAIL_ACTIVITY_VERSION = 'activity-2026-12-18';
/** Recorded as the version when the revoke link turned it off. */
export const EMAIL_ACTIVITY_REVOKE = 'revoke-link';

/** HMAC-SHA256(CODE_PEPPER, 'email-activity:' + userId), hex. */
export function emailActivityToken(env: Pick<Env, 'CODE_PEPPER'>, userId: string): string {
  return createHmac('sha256', env.CODE_PEPPER).update(`email-activity:${userId}`).digest('hex');
}

/** The page a person opens from the footer link (one button, no sign-in). */
export function emailActivityUrl(env: Pick<Env, 'SITE_URL' | 'CODE_PEPPER'>, userId: string): string {
  return `${env.SITE_URL}/email-activity?u=${encodeURIComponent(userId)}&t=${emailActivityToken(env, userId)}`;
}

/** The footer line of an email to a person with Email activity on (verbatim copy), after the marketing footer if both apply. */
export function emailActivityFooter(url: string): { block: Block; text: string } {
  const line = 'We can see when you open this email and which links you click. Stop this:';
  return { block: small(`${esc(line)} <a href="${esc(url)}" style="color:${TEAL};">${esc(url)}</a>`), text: `${line} ${url}` };
}

/**
 * Sets the choice for `userId` with the wording `version` (the toggle's, or EMAIL_ACTIVITY_REVOKE). Only a change is written
 * (time and version included) and published to the admin pages, after commit. Resolves true when it changed something.
 */
export async function setEmailActivity(db: Db, userId: string, on: boolean, version: string, now: number): Promise<boolean> {
  const r = await db
    .prepare('update users set email_activity = ?, email_activity_at = ?, email_activity_version = ? where id = ? and email_activity is distinct from ?')
    .bind(on, now, version, userId, on)
    .run();
  if (r.meta.changes) db.afterCommit(() => publishAdmin({ type: 'admin', change: 'client', userId }));
  return r.meta.changes > 0;
}

/** The addresses among `emails` (any case) whose account has Email activity on, lower-cased, with the account id. */
export async function emailActivityOf(db: Db, emails: string[]): Promise<Map<string, string>> {
  const list = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  const out = new Map<string, string>();
  if (!list.length) return out;
  const rows = await db
    .prepare(`select id, lower(email) as email from users where email_activity is true and lower(email) in (${list.map(() => '?').join(', ')})`)
    .bind(...list)
    .all<{ id: string; email: string }>();
  for (const r of rows.results) out.set(r.email, r.id);
  return out;
}

/** Revoke posts with a bad or missing token, per network: as the unsubscribe link. */
export const EMAIL_ACTIVITY_LIMIT = 30;
export const EMAIL_ACTIVITY_WINDOW_MS = 10 * 60_000;
