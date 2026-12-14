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
  /** Plan 3. Missing values never stop the server: the routes that need them answer 503 `unavailable`. */
  STRIPE_SECRET_KEY: string;
  STRIPE_WEBHOOK_SECRET: string;
  /** The Stripe tax rate id for Spanish IVA 21%. */
  STRIPE_TAX_RATE_ES: string;
  HOLDED_API_KEY: string;
  HOLDED_SERIES_ID: string;
  /** Optional (QA34): the Holded numbering series for credit notes; empty → Holded's default credit-note series. */
  HOLDED_CREDIT_SERIES_ID: string;
  HOLDED_TREASURY_ID: string;
  /** 32 random bytes, base64: seals stored n8n API keys. */
  N8N_KEY_SECRET: string;
  /** The VPS's own public addresses, refused as n8n targets (from the comma list in N8N_DENY_IPS). */
  N8N_DENY_IPS: string[];
  /**
   * Plan 3b: our own EU VAT number (Spanish NIF-IVA, e.g. ES12345678Z), sent to VIES as the requester so each answer carries a
   * consultation number (worker/lib/tax.ts checkVies). '' when unset: VIES checks still run, without a consultation number.
   */
  DATONUM_VAT_ID: string;
  /** Plan 4: a fine-grained token with Actions read and write on GITHUB_REPO; starts the website workflow after a settings Save. '' = no rebuild request (error `no_token`). */
  GITHUB_DEPLOY_TOKEN: string;
  /** `owner/name` of the repository whose website.yml workflow a Save dispatches (public value, docker-compose.yml). */
  GITHUB_REPO: string;
  /** From FEATURES (worker/lib/features.ts); a route behind a flag that is off answers 404. */
  FEATURES: { orders: boolean; billing: boolean; n8n: boolean };
  /**
   * The longest one n8n check or send may spend reading executions, in ms (worker/routes/n8n.ts). Unset in every deployed
   * env: the default PICK_DEADLINE_MS (45 s, below nginx's 60 s proxy_read_timeout) applies. Tests inject a short one.
   */
  N8N_PICK_DEADLINE_MS?: number;
  /** Outbound HTTP (worker/lib/outbound.ts): base URLs and the fetch every outbound call uses (P43). */
  OUTBOUND: { stripe: string; holded: string; vies: string; github: string; fetch: typeof fetch };
};

/** `user` and `session` are set by loadUser() on every /api request (null when signed out). */
export type AppEnv = { Bindings: Env; Variables: { user: SessionUser | null; session: SessionInfo | null } };
