import type { SessionUser } from './lib/session';

export type Env = {
  DB: D1Database;
  FILES: R2Bucket;
  /** Present only in the assets deployment (wrangler dev / preview); absent on the route-only API deploy. */
  ASSETS?: Fetcher;
  SITE_URL: string;
  MAIL_FROM: string;
  ADMIN_EMAILS: string;
  BREVO_API_KEY: string;
  /** Dev and e2e only ('1' mounts /api/test/*). Never set in wrangler.jsonc vars or the route env. */
  TEST_HOOKS?: string;
  CODE_PEPPER: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  MICROSOFT_CLIENT_ID: string;
  MICROSOFT_CLIENT_SECRET: string;
};

export type AppEnv = { Bindings: Env; Variables: { user: SessionUser | null } };
