import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  use: { baseURL: 'http://localhost:4321', channel: 'chrome' },
  webServer: {
    command: 'npm run build && npx astro preview --port 4321',
    // Astro 7 sends `astro preview` to the background when it detects an AI agent, which
    // Playwright reads as an early exit. This variable keeps it in the foreground.
    // Placeholder HubSpot ids so the scan's email step has a form to post to; the e2e tests
    // intercept api(-eu1).hsforms.com, so nothing reaches HubSpot.
    env: {
      ASTRO_PREVIEW_BACKGROUND: '1',
      PUBLIC_HUBSPOT_PORTAL_ID: 'e2e-portal',
      PUBLIC_HUBSPOT_SCAN_FORM: 'e2e-scan-form',
      PUBLIC_HUBSPOT_CUSTOM_FORM: 'e2e-custom-form',
      // EU1 portal: forms post to api-eu1.hsforms.com, the tracking code is on js-eu1.hs-scripts.com.
      PUBLIC_HUBSPOT_REGION: 'eu1',
      // Consent-gated trackers render so tests/e2e/consent.spec.ts can check they stay inert until
      // accepted. Their URLs are blocked there; other specs run as a bot, where the banner and the
      // trackers never start (vanilla-cookieconsent hideFromBots).
      PUBLIC_UMAMI_WEBSITE_ID: 'e2e-website',
      PUBLIC_UMAMI_RECORDER_SRC: 'https://umami.e2e.invalid/recorder.js',
      PUBLIC_LINKEDIN_PARTNER_ID: '1234567',
    },
    url: 'http://localhost:4321',
    reuseExistingServer: true,
    timeout: 180_000,
  },
});
