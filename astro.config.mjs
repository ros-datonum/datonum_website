// @ts-check
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import { readdirSync } from 'node:fs';

// The Insights index is noindexed while the section has no articles (see
// src/pages/insights/index.astro), so it stays out of the sitemap until then.
const INSIGHTS_DIRECTORY = './src/content/insights';
const INSIGHTS_INDEX_PATH = '/insights';
const hasInsights = readdirSync(INSIGHTS_DIRECTORY).some((file) => file.endsWith('.md'));

// Static site for datonum.com, no adapter. The built output is served by the nginx container;
// the API runs separately (worker/server.ts).
// URLs carry no trailing slash: pages build to /custom.html and are served at /custom,
// so canonicals, internal links and the sitemap all agree on one form.
// https://astro.build/config
export default defineConfig({
  site: 'https://datonum.com',
  output: 'static',
  trailingSlash: 'never',
  build: { format: 'file' },
  // The model withdrawal form in terms.md is a ```form fence: plain text for the reader to copy, not code. Shiki would paint it
  // with its own theme colours and font; [legal].astro styles `.prose pre` with tokens instead.
  markdown: { syntaxHighlight: { type: 'shiki', excludeLangs: ['form', 'math'] } },
  integrations: [
    sitemap({
      filter: (page) => {
        const path = new URL(page).pathname;
        // Sign-in, unsubscribe, email activity, the portal and the back office are noindex and stay out of the sitemap.
        if (path === '/sign-in' || path === '/unsubscribe' || path === '/email-activity' || path === '/account' || path.startsWith('/account/')) return false;
        if (path === '/admin' || path.startsWith('/admin/')) return false;
        return hasInsights || path !== INSIGHTS_INDEX_PATH;
      },
    }),
  ],
});
