import { defineConfig } from '@playwright/test';

// Portal e2e: pages and /api on one origin, as in production. `wrangler dev` serves the built dist through
// ASSETS next to the Worker, with a throwaway local D1 (migrations applied fresh each run) and the in-memory
// mailer. BREVO_API_KEY=test and TEST_HOOKS=1 exist only on this command line: never in wrangler.jsonc.
// The plan-1 specs (tests/e2e, playwright.config.ts) are untouched.
const PORT = 8788;
const STATE = '.wrangler/e2e';

export default defineConfig({
  testDir: 'tests/portal',
  workers: 1,
  use: { baseURL: `http://localhost:${PORT}`, channel: 'chrome' },
  webServer: {
    command: [
      'npm run build',
      `rm -rf ${STATE}`,
      `npx wrangler d1 migrations apply DB --local --persist-to ${STATE}`,
      `npx wrangler dev --port ${PORT} --persist-to ${STATE} --var BREVO_API_KEY:test --var TEST_HOOKS:1 --var CODE_PEPPER:e2e-pepper`,
    ].join(' && '),
    url: `http://localhost:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 240_000,
  },
});
