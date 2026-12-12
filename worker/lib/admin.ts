import type { Env } from '../env';

/**
 * True when `email` is one of `ADMIN_EMAILS` (a comma list in docker-compose.yml `environment:`), compared trimmed and in
 * lower case (P41). An empty list or an empty email is never an admin. Used by the stream (admin events), the job-failed
 * email, `requireAdmin` and the admin notices.
 */
export function isAdminEmail(env: Pick<Env, 'ADMIN_EMAILS'>, email: string): boolean {
  const want = email.trim().toLowerCase();
  if (!want) return false;
  return (env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .some((s) => s && s === want);
}
