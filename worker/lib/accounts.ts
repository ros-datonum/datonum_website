import type { Env } from '../env';
import { endSessions } from './bus';

/** Deletes every stored file under a prefix, one listing page at a time. */
async function deletePrefix(env: Env, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix, cursor });
    if (page.objects.length) await env.FILES.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  // Then the directory itself: a temp file left by a crashed save (`.tmp-*`, not listed) goes too.
  await env.FILES.removePrefix(prefix);
}

/**
 * Removes an account and everything stored for it: the file prefix `u/{userId}/`, then in one transaction the facts' and events' links to the person (set to null), the sessions,
 * identities, workflows, pending provider links and unused codes for its email, and the user row. Used by
 * DELETE /api/me and by the dormant-account job. If the file store fails the error propagates and the database is left untouched,
 * so the call can simply be repeated. Any open live streams of the account end last. Hashed rate-limit events carry no personal data and expire on their own.
 */
export async function deleteAccount(env: Env, userId: string): Promise<boolean> {
  const user = await env.DB.prepare('select email from users where id = ?').bind(userId).first<{ email: string }>();
  if (!user) return false;
  const prefix = `u/${userId}/`;
  await deletePrefix(env, prefix);
  await env.DB.batch([
    // Class B goes (data catalogue): the facts and events stay as de-identified rows, without the person or the workflow.
    env.DB.prepare('update scan_facts set user_id = null, workflow_id = null where user_id = ? or workflow_id in (select id from workflows where user_id = ?)').bind(userId, userId),
    env.DB.prepare('update funnel_events set user_id = null, workflow_id = null, order_id = null where user_id = ? or workflow_id in (select id from workflows where user_id = ?)').bind(userId, userId),
    env.DB.prepare('delete from sessions where user_id = ?').bind(userId),
    env.DB.prepare('delete from identities where user_id = ?').bind(userId),
    env.DB.prepare('delete from workflows where user_id = ?').bind(userId),
    env.DB.prepare('delete from pending_identities where email = ?').bind(user.email),
    env.DB.prepare('delete from email_codes where email = ?').bind(user.email),
    env.DB.prepare('delete from users where id = ?').bind(userId),
  ]);
  // A save that was running while we deleted may have written one more object: sweep once more.
  try {
    await deletePrefix(env, prefix);
  } finally {
    // Last, once the rows are gone, also if that sweep fails: the open streams get `signed_out` and close (the route and
    // the dormant job share this).
    endSessions(userId);
  }
  return true;
}
