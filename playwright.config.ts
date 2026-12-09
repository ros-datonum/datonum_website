import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  use: { baseURL: 'http://localhost:4321', channel: 'chrome' },
  webServer: {
    command: 'npm run build && npx astro preview --port 4321',
    // Astro 7 sends `astro preview` to the background when it detects an AI agent, which
    // Playwright reads as an early exit. This variable keeps it in the foreground.
    // Placeholder HubSpot ids so the scan's email step has a form to post to; the e2e tests
    // intercept api.hsforms.com, so nothing reaches HubSpot.
    env: {
      ASTRO_PREVIEW_BACKGROUND: '1',
      PUBLIC_HUBSPOT_PORTAL_ID: 'e2e-portal',
      PUBLIC_HUBSPOT_SCAN_FORM: 'e2e-scan-form',
      PUBLIC_HUBSPOT_CUSTOM_FORM: 'e2e-custom-form',
    },
    url: 'http://localhost:4321',
    reuseExistingServer: true,
    timeout: 180_000,
  },
});
