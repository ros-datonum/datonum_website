// Portal e2e server: the production bundle (dist-api/server.mjs) on a fresh Postgres database, serving the built site
// from dist/ on the same origin. Needs TEST_DATABASE_URL (a server where the user may create databases, as for
// `npm run test:pg`). Creates `datonum_e2e_<random>`, drops it (and any older leftovers) and its temp data directory
// on exit. TEST_HOOKS and BREVO_API_KEY=test live only here, never in production config. Every feature is on
// (FEATURES here, PUBLIC_FEATURES for the site build in playwright.portal.config.ts), and Stripe, Holded and VIES point at
// the stub server in tests/portal/stubs.mjs, started here on a free port.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { startStubs } from '../tests/portal/stubs.mjs';

const admin = process.env.TEST_DATABASE_URL;
if (!admin) {
  console.error('e2e-api: set TEST_DATABASE_URL to a Postgres server where the user can create databases (see npm run test:pg).');
  process.exit(1);
}
const name = `datonum_e2e_${randomBytes(4).toString('hex')}`;
const port = process.env.E2E_PORT || '8788';
const dataDir = mkdtempSync(join(tmpdir(), 'datonum-e2e-'));
const sql = postgres(admin, { max: 1, onnotice: () => {} });

let child;
let stubs;
let done = false;
async function cleanup() {
  if (done) return;
  done = true;
  rmSync(dataDir, { recursive: true, force: true });
  await stubs?.close().catch(() => undefined);
  try {
    await sql.unsafe(`drop database if exists ${name} with (force)`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}
function stop(code) {
  if (child && child.exitCode === null) child.kill('SIGTERM');
  cleanup().finally(() => process.exit(code));
}
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));

try {
  // Leftovers from a run that was killed hard.
  const stale = await sql`select datname from pg_database where datname like 'datonum\\_e2e\\_%' and datname <> ${name}`;
  for (const { datname } of stale) await sql.unsafe(`drop database if exists ${datname} with (force)`);
  await sql.unsafe(`create database ${name}`);
} catch (err) {
  console.error(`e2e-api: cannot prepare the database (${err instanceof Error ? err.message : 'error'})`);
  await cleanup().catch(() => undefined);
  process.exit(1);
}

try {
  // E2E_STUB_PORT fixes the stub server's port so a spec can reach its GitHub test control (/github/__calls); 0 = any free port.
  stubs = await startStubs({ port: Number(process.env.E2E_STUB_PORT) || 0 });
} catch (err) {
  console.error(`e2e-api: cannot start the stub server (${err instanceof Error ? err.message : 'error'})`);
  await cleanup().catch(() => undefined);
  process.exit(1);
}

const url = new URL(admin);
url.pathname = `/${name}`;
child = spawn('node', ['dist-api/server.mjs'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    PORT: port,
    DATA_DIR: dataDir,
    DATABASE_URL: url.toString(),
    STATIC_DIR: 'dist',
    TEST_HOOKS: '1',
    BREVO_API_KEY: 'test',
    CODE_PEPPER: 'e2e-pepper',
    SITE_URL: `http://localhost:${port}`,
    MAIL_FROM: 'Datonum <hello@example.test>',
    FEATURES: 'orders,billing,n8n',
    // The admin address of the delivery specs (tests/portal/delivery.spec.ts signs in with it).
    ADMIN_EMAILS: 'admin@acme-e2e.io,claims-admin@acme-e2e.io,quotes-admin@acme-e2e.io,private-admin@acme-e2e.io,withdraw-admin@acme-e2e.io,shell-admin@acme-e2e.io,live-admin@acme-e2e.io,consent-admin@acme-e2e.io,orders-admin@acme-e2e.io,refund-admin@acme-e2e.io,scans-admin@acme-e2e.io,leademail-admin@acme-e2e.io,clients-admin@acme-e2e.io,settings-admin@acme-e2e.io,activity-admin@acme-e2e.io',
    // Test-only values for the Stripe stub (tests/portal/stubs.mjs knows txr_e2e_es as 21%); no real key exists here.
    STRIPE_SECRET_KEY: 'sk_test_e2e_stub',
    STRIPE_WEBHOOK_SECRET: 'whsec_e2e_stub',
    STRIPE_TAX_RATE_ES: 'txr_e2e_es',
    // Test-only values for the Holded stub (any key is accepted there); no real key exists here.
    HOLDED_API_KEY: 'holded_e2e_stub',
    HOLDED_SERIES_ID: 'series_e2e',
    HOLDED_TREASURY_ID: 'treasury_e2e',
    STRIPE_API_URL: `${stubs.url}/stripe`,
    HOLDED_API_URL: `${stubs.url}/holded`,
    VIES_API_URL: `${stubs.url}/vies`,
    // Test-only: the GitHub dispatch stub (tests/portal/stubs.mjs); the token is a stub value, not a real one.
    GITHUB_API_URL: `${stubs.url}/github`,
    GITHUB_DEPLOY_TOKEN: 'ghp_e2e_stub',
    GITHUB_REPO: 'ros-datonum/datonum_website',
  },
});
child.on('exit', (code) => stop(code ?? 1));
