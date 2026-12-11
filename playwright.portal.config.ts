import { defineConfig } from '@playwright/test';

// Portal e2e: pages and /api on one origin, as in production. scripts/e2e-api.mjs starts the production bundle
// (`npm run build:api` -> dist-api/server.mjs) with STATIC_DIR=dist on a fresh local Postgres database (created per run,
// dropped on exit; needs TEST_DATABASE_URL like `npm run test:pg`), a temp DATA_DIR and the in-memory mailer.
// TEST_HOOKS=1 and BREVO_API_KEY=test are set by that script only: never in production config.
// The plan-1 specs (tests/e2e, playwright.config.ts) are untouched.
const PORT = 8788;

export default defineConfig({
  testDir: 'tests/portal',
  workers: 1,
  use: { baseURL: `http://localhost:${PORT}`, channel: 'chrome' },
  webServer: {
    command: 'npm run build && npm run build:api && node scripts/e2e-api.mjs',
    env: { E2E_PORT: String(PORT) },
    url: `http://localhost:${PORT}/api/health`,
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 },
    timeout: 240_000,
  },
});
