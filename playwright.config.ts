import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  use: { baseURL: 'http://localhost:4321', channel: 'chrome' },
  webServer: {
    command: 'npm run build && npx astro preview --port 4321',
    // Astro 7 sends `astro preview` to the background when it detects an AI agent, which
    // Playwright reads as an early exit. This variable keeps it in the foreground.
    env: { ASTRO_PREVIEW_BACKGROUND: '1' },
    url: 'http://localhost:4321',
    reuseExistingServer: true,
    timeout: 180_000,
  },
});
