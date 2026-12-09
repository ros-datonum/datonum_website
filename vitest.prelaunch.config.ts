import { defineConfig } from 'vitest/config';

// Launch checklist only: `npm run prelaunch`. The default config (vitest.config.ts) excludes it.
export default defineConfig({
  test: {
    globals: true,
    include: ['tests/unit/launch-guard.test.ts'],
  },
});
