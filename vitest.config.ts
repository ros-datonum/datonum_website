import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: ['tests/unit/**/*.test.ts'],
    // The launch guard fails until every open decision is filled in: run it with `npm run prelaunch`.
    exclude: ['**/node_modules/**', 'tests/unit/launch-guard.test.ts'],
  },
});
