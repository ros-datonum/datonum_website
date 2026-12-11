import { defineConfig } from 'vitest/config';

// The account API tests run in Node against an in-process Postgres (PGlite) and a temp-dir file store: see
// tests/worker/env.ts. tests/worker/pg-concurrency.test.ts needs a real Postgres (TEST_DATABASE_URL, `npm run test:pg`)
// and skips without one.
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/worker/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
