import type { SessionInfo, SessionUser } from './lib/session';
import type { Files } from './platform/files';
import type { Db } from './platform/pg';

export type { Db, Files };

export type Env = {
  /** Postgres (worker/platform/pg.ts): the `postgres` driver on the server, PGlite in tests. */
  DB: Db;
  /** Sanitized workflow copies on the data volume (worker/platform/files.ts). */
  FILES: Files;
  SITE_URL: string;
  MAIL_FROM: string;
  ADMIN_EMAILS: string;
  BREVO_API_KEY: string;
  /** Dev and e2e only ('1' mounts /api/test/*). Never set in production. */
  TEST_HOOKS?: string;
  CODE_PEPPER: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  MICROSOFT_CLIENT_ID: string;
  MICROSOFT_CLIENT_SECRET: string;
};

/** `user` and `session` are set by loadUser() on every /api request (null when signed out). */
export type AppEnv = { Bindings: Env; Variables: { user: SessionUser | null; session: SessionInfo | null } };
