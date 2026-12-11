import type { SessionUser } from './lib/session';
import type { Files } from './platform/files';
import type { Db } from './platform/pg';

export type { Db, Files };

export type Env = {
  /** Postgres (worker/platform/pg.ts): the `postgres` driver on the server, PGlite in tests. */
  DB: Db;
  /** Sanitized workflow copies on the data volume (worker/platform/files.ts). */
  FILES: Files;
  /** Present only in the assets deployment (wrangler dev / preview); removed with the Workers tooling. */
  ASSETS?: { fetch(req: Request): Promise<Response> };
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

export type AppEnv = { Bindings: Env; Variables: { user: SessionUser | null } };
