// Test harness for the account API on Node: an in-process Postgres (PGlite) with the schema applied, a temp-dir file
// store, and `call()`, which runs a request through the Hono app the way nginx would hand it over (Host set, a client IP
// in CF-Connecting-IP). Each test file runs in its own worker, so each gets its own database and file directory.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { app } from '../../worker/index';
import type { Env } from '../../worker/env';
import { openFiles } from '../../worker/platform/files';
import { migrate } from '../../worker/platform/migrate';
import { openPg, type Db } from '../../worker/platform/pg';

export const ORIGIN = 'https://datonum.com';

/** The plain-text bindings every test env carries (the values the Workers test config used to set). */
export const BINDINGS = {
  SITE_URL: 'https://datonum.com',
  MAIL_FROM: 'Datonum <hello@datonum.com>',
  ADMIN_EMAILS: 'hello@datonum.com',
  BREVO_API_KEY: 'test',
  CODE_PEPPER: 'test-pepper',
  GOOGLE_CLIENT_ID: 'google-client-id',
  GOOGLE_CLIENT_SECRET: 'google-client-secret',
  MICROSOFT_CLIENT_ID: 'ms-client-id',
  MICROSOFT_CLIENT_SECRET: 'ms-client-secret',
  STRIPE_SECRET_KEY: '',
  STRIPE_WEBHOOK_SECRET: '',
  STRIPE_TAX_RATE_ES: '',
  HOLDED_API_KEY: '',
  HOLDED_SERIES_ID: '',
  HOLDED_CREDIT_SERIES_ID: '',
  HOLDED_TREASURY_ID: '',
  N8N_KEY_SECRET: '',
  DATONUM_VAT_ID: '',
  GITHUB_DEPLOY_TOKEN: '',
  GITHUB_REPO: 'ros-datonum/datonum_website',
} as const;

/** Route tests run with every feature on; a test of the off state passes its own FEATURES. */
export const ALL_FEATURES = { orders: true, billing: true, n8n: true } as const;

/** Outbound HTTP in tests: the real base URLs and a fetch that refuses, so no test reaches the network by accident. */
export const NO_NETWORK: Env['OUTBOUND'] = {
  stripe: 'https://api.stripe.com',
  holded: 'https://api.holded.com',
  vies: 'https://ec.europa.eu/taxation_customs/vies/rest-api',
  github: 'https://api.github.com',
  fetch: async (input) => {
    throw new Error(`no network in tests: ${String(input instanceof Request ? input.url : input)}`);
  },
};

const dirs: string[] = [];
process.on('exit', () => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A fresh temp directory, removed when the test process exits. */
export function tempDir(prefix = 'datonum-test-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

/** An Env over the given database (default: a new PGlite) with the schema applied, and files in a temp directory. */
export async function createEnv(opts: { db?: Db; filesRoot?: string } = {}): Promise<Env> {
  const db = opts.db ?? openPg(new PGlite());
  await migrate(db);
  return { ...BINDINGS, N8N_DENY_IPS: [], FEATURES: { ...ALL_FEATURES }, OUTBOUND: NO_NETWORK, DB: db, FILES: openFiles(opts.filesRoot ?? tempDir()) };
}

/** RequestInit plus `cf`: the visitor's city and country, which the proxy now passes as CF-IPCity and CF-IPCountry headers. */
export type CallInit = RequestInit & { cf?: Record<string, string> };

/**
 * `call(path, init)` for one Env. A path starting with "/" goes to https://datonum.com. Host is set from the URL and
 * CF-Connecting-IP defaults to 127.0.0.1, as behind the proxy; Origin is never added (each test decides it).
 */
export function callWith(target: Env) {
  return (path: string, init: CallInit = {}): Promise<Response> => {
    const url = path.startsWith('/') ? ORIGIN + path : path;
    const { cf, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (!headers.has('host')) headers.set('host', new URL(url).host);
    if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', '127.0.0.1');
    if (cf?.country) headers.set('cf-ipcountry', cf.country);
    if (cf?.city) headers.set('cf-ipcity', cf.city);
    const req = new Request(url, { ...rest, headers });
    return Promise.resolve(app.request(req, undefined, target));
  };
}

export const env: Env = await createEnv();
export const call = callWith(env);
