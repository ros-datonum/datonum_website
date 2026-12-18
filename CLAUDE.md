# Datonum website (v2)

datonum.com: a free n8n cost scan and fixed-price fixes for the n8n workflows that drive a
team's AI bill. Product truth (users, offer, voice, banned claims) is `PRODUCT.md` in the
Claude Design canvas; the design system is `DESIGN.md` next to it, with the boards
(`*.dc.html`). Both are also in the Datonum claude.ai Project. Read both before changing
copy or UI.

## Stack
- Astro 7, static output, no adapter. `build.format: 'file'` and `trailingSlash: 'never'`:
  pages build to `/custom.html` and are served at `/custom`. Use `toRoutePath()` from
  `src/lib/routes.ts` rather than raw `Astro.url.pathname`.
- The API is a Hono app (`worker/index.ts`) run by a Node 22 server (`worker/server.ts`) on Postgres 17
  (`postgres` driver pinned to exactly 3.4.11 with a local fix in `patches/`, applied by `patch-package` on install;
  an upgrade must redo the patch). Schema in `worker/db/pg/`, applied at start. It answers `/api/*` (geo, sign-in,
  scans, workflows, the account, and since plan 3 orders, billing, invoices, quotes, the n8n connection, the Stripe
  webhook and the live stream `/api/stream`); files live on the `/data` volume and the retention and `pg_dump` jobs
  run in-process with croner. Payments go through Stripe Checkout (`worker/lib/stripe.ts`, webhook
  `worker/routes/stripe.ts`), invoices and credit notes through Holded (`worker/lib/holded.ts`, Holded is the store),
  background work through the jobs runner (`worker/lib/jobs.ts`). In production it runs in its own container behind nginx, which serves
  the static site and proxies `/api/*`; nothing else is deployed to Cloudflare. `npm run build:api`
  bundles it with esbuild into `dist-api/server.mjs` (+ `dist-api/migrations/`). Secrets are env vars
  in `.env.api` on the VPS only; steps in `docs/launch.md` "Accounts". `STATIC_DIR` (local and e2e
  only) makes the server also serve the built site.
- Portal pages are static Astro pages under `/account` and `/sign-in` (layout
  `src/layouts/Portal.astro`, islands in `src/islands/`), all `noindex` and out of the sitemap.
- Tests: `npm test` (unit plus API on in-process Postgres/PGlite), `npm run test:worker`,
  `npm run test:pg` (concurrency tests on a real Postgres: set `TEST_DATABASE_URL` to a server where
  the user can create databases), `npm run test:e2e` (site, against the static build),
  `npm run test:e2e:portal` (portal, against the `build:api` bundle with `STATIC_DIR=dist`, a fresh
  Postgres database per run via `TEST_DATABASE_URL`, `TEST_HOOKS`), `npm run prelaunch` (launch guard).
- Everything runs on one Hetzner VPS (Germany, EU servers): the nginx container (`Dockerfile`,
  `nginx.conf`), the API (`Dockerfile.api`) and Postgres, defined in `docker-compose.yml`, with `.github/`
  and `deploy/`, behind the shared Caddy and Cloudflare. Pushing `main` deploys it. `nginx.conf` answers
  `/api/geo` from the `CF-IPCountry` header and 301s the removed v1 URLs (same list as
  `public/_redirects`, which only the e2e redirect test reads). Do not
  edit `.github/` or the Dockerfile as part of site work. `deploy/verify-site.mjs` checks the
  live routes after a deploy.
- Staging: a permanent copy of the stack at `staging.datonum.com` (`docker-compose.staging.yml`, containers and volumes
  prefixed `datonum-staging-`), deployed by the same `deploy/github-deploy.sh` through `deploy/staging.sh`, run from the
  target commit. Change `docker-compose.yml` and `docker-compose.staging.yml` together: a test in
  `tests/deployment.test.mjs` fails on drift. Setup and use: `docs/launch.md` section 7.
- Launch and cutover steps: `docs/launch.md`.

## Orders, billing and n8n (plan 3)
- Feature flags: `PUBLIC_FEATURES` (site build, `src/config/features.ts`) and `FEATURES` (`.env.api`,
  `worker/lib/features.ts`), each a comma list of `orders,billing,n8n`, empty in shipped config. An off flag hides the
  portal part and its routes answer 404. Set both to the same list (`docs/launch.md` section 6); tests and the portal
  e2e turn them on themselves. Never commit a flag on.
- No polling. Nothing fetches on a timer, in the browser or on the server. Server changes reach the page over
  `GET /api/stream` (SSE, `src/lib/live.ts`); a page refetches only the resource an event names, or once after a
  reconnect. Jobs wake on `pg_notify`, an in-process kick after enqueue, a one-shot timer at the next due time, and at
  startup or LISTEN reconnect; timed order actions are jobs queued in `onTransition` (`worker/lib/orders.ts`). Every
  `setInterval(` and `setTimeout(` in `src/` carries `// timer-ok: <reason>` on its line
  (`tests/unit/no-polling.test.ts`); a portal e2e checks idle pages send no `/api/` request but the stream.
- API import rule: no module the API imports may import `src/config/features.ts` or `src/lib/portalView.ts` (they read
  `import.meta.env`, which the esbuild bundle lacks). Shared browser and API logic lives in pure modules
  (`src/lib/dollars.ts`, `spend.ts`, `orderView.ts`, `quoteView.ts`, `n8nView.ts`); `tests/worker/api-imports.test.ts`
  checks the graph.
- n8n guard: every fetch to a client's URL goes through `worker/lib/n8nGuard.ts` (own DNS check of every answer against
  private, local and the VPS's own addresses, pinned connection, https on 443 only, no redirects, size and time limits).
  Never call `fetch` on a client URL directly.
- Money in integer minor units (`bigint`), shown with `formatMinor`; the browser never sends a price; tax per line
  (`order_lines.tax_minor`), the same in Stripe and Holded. Emails go through the `email` job.
- `.env.api` names added by plan 3 (values only on the VPS, names in `.env.api.example`): `STRIPE_SECRET_KEY`,
  `STRIPE_WEBHOOK_SECRET`, `STRIPE_TAX_RATE_ES`, `HOLDED_API_KEY`, `HOLDED_SERIES_ID`, `HOLDED_CREDIT_SERIES_ID`
  (optional), `HOLDED_TREASURY_ID`, `N8N_KEY_SECRET`, `N8N_DENY_IPS`, `FEATURES`. Plan 3b adds `DATONUM_VAT_ID` (Ros's NIF-IVA, the VIES requester; without it checks run with no consultation number). `STRIPE_API_URL`, `HOLDED_API_URL`
  and `VIES_API_URL` are test-only, honoured only with `TEST_HOOKS=1`.
- Individuals (plan 3b): billing `kind` is `business` or `private`; a private buyer gives a full name, no company or VAT.
  `src/config/tax.ts` holds `PRIVATE_NON_EU_RULE` (`'spanish-vat'` shipped) and `PRIVATE_NON_EU_NOTE`, whose
  `[Gestor: …]` placeholder `npm run prelaunch` lists. Individuals consent (versioned) to start at once and may withdraw
  for 14 days from the day after payment, until delivery.
- VIES: checked on entry or change; a `vies-check` job chain (one-shot jobs, about 5 min, 30 min, 2 h, 12 h) retries an
  unanswered check. Payloads carry an HMAC of the number, never the number; account deletion deletes them. While VIES is
  unknown an order is refused.
- The never-live close is automatic: the end of the 14th day after delivery (Madrid time), a reminder on day 11, an email
  on close. The guarantee and the spend-proof check use the same deadline (`goLiveDeadline()`).
- Migrations are additive (the previous API image must run on the new schema). `0001_init.sql` is never edited.
  `0002_orders.sql` was edited in place on this branch; after its first deploy it never changes. New schema goes in the next
  free number: `0005_…` (latest: `0004_email_activity.sql`).
- Data: new fields go into `docs/data-catalogue.md` first (order files and the n8n connection are service data,
  sections I and J); legal copy states the retention the code enforces (`worker/lib/orderTimers.ts`, `worker/cron.ts`,
  `worker/lib/accounts.ts`).

## Back office and settings (plan 4)
- Settings are versioned in Postgres (`settings_versions`, highest version is live). `worker/lib/settings.ts`
  (`currentSettings(env)`) is the API's reader; `src/lib/settings.ts` is the only reader of `src/config/pricing.ts`, the
  seed and the defaults used when no row or no `SETTINGS_URL` exists. Public `GET /api/settings`; admin `GET` and
  `PUT /api/admin/settings` and `POST /api/admin/settings/deploy`. Bounds are validated on the server.
- The site is static, so settings reach it at build time: `scripts/fetch-settings.mjs` (run by the build) reads
  `SETTINGS_URL` (VPS `.env`, set only after the first plan-4 deploy; unset means the committed defaults) and writes
  `src/generated/settings.json` (git-ignored), which `src/config/siteSettings.ts` (`SITE_SETTINGS`) reads. That module is Vite-only and forbidden in the API graph (`tests/worker/api-imports.test.ts`).
  Legal `{{...}}` tokens (guarantee, delivery, inputs) are filled by `withLegalValues` in `src/config/legal.ts`.
  `dist/deployment.json` is the marker `{commit, settings}`.
- A Save stores the version, then dispatches `website.yml` through `GITHUB_DEPLOY_TOKEN` and `GITHUB_REPO`
  (`worker/lib/deploy.ts`); `deploy/github-deploy.sh` then does a settings-only rebuild of the website container when the
  API's version is newer than the site's marker. A bad token never fails a Save; the settings page shows the error. A commit
  deploy fails and rolls back when the new site's marker carries another settings version than the API serves (a build
  without `SETTINGS_URL`); an unreadable API version skips that check. The Save body carries `baseVersion` (the version the
  form was loaded from): another version is 409 `settings_changed` and nothing is saved.
  `GITHUB_API_URL` is test-only (`TEST_HOOKS=1`). New `.env.api` name: `GITHUB_DEPLOY_TOKEN`.
- Orders keep the terms they were sold under: `orders.guarantee_days`, `orders.terms_version`, `orders.inputs_min/max`,
  `order_lines.delivery_min/max` (and the line's frozen guarantee minimum). A Save never moves an open order. The order dialog
  and a quote's accept send `termsVersion` (the build's `SITE_SETTINGS.termsVersion`); in the transaction that freezes the
  terms the API answers 409 `terms_changed` when it is not the live Terms version (missing counts as 0).
- `/admin` pages (Orders, Scans and leads, Clients, a client page, Settings; `src/pages/admin/`, islands `Admin*.ts`) are
  `noindex`, out of the sitemap, and use query strings for deep links (`/admin?order=`, `/admin/client?id=`). Admin status
  comes on `GET /api/auth/me` (`isAdmin`). `worker/routes/adminCore.ts` is mounted outside the `orders` flag; the orders and
  refund screens follow `orders`. Admin live events (`type: 'admin'`): `order`, `scan`, `client`, `settings`. A failed job
  can be retried or marked handled (`jobs.handled_at`, `handled_note`); a handled job leaves "Needs me".
- Marketing: consent is optional and recorded on the user (`users.marketing_*`; checkbox in the scan email step and its
  Google and Microsoft links, and on the sign-in page; "Tips and offers" in the profile; "Don't email me tips and offers" in
  the order and quote dialogs). Eligible: not opted out, and consented or a paying client. `/unsubscribe` page and the
  one-click `POST /api/marketing/unsubscribe` (exempt from same-origin; a valid token is not rate-limited). Lead email is
  sent from the back office; sender and template are in Settings, and the server adds the unsubscribe footer and
  `List-Unsubscribe` headers. Unsubscribe requests that arrive by email (mailto:) are recorded by hand with "Record unsubscribe" on the client page.
- Email activity (batch 4, owner decision A1): `users.email_activity` (off by default), set only by the profile toggle and the
  revoke link (`/email-activity`, `POST /api/marketing/email-activity`, own HMAC purpose `email-activity:`). Every send goes
  through `mailerFor(env)`, which is `ActivityMailer` (`worker/lib/mailer.ts`): Brevo gets `contactPixelTrackingConsent` for
  every recipient (true only for the one recipient of a message, when their account has it on; a message with a cc is false for
  everyone and has no footer), and an email to such a person gets the footer line with the revoke link in place of the
  layout's `ACTIVITY_MARK`. Never call `BrevoMailer` directly.

## Design tokens
- Tokens live in `src/styles/tokens.css` (from the design canvas and DESIGN.md: navy, teal,
  brass, light and dark themes, radii 6/10/14/16, spacing) and shared rules in
  `src/styles/base.css`. Never write a literal hex value or a font-family name in a
  component: use the tokens. If a token is missing, add it to `tokens.css` from DESIGN.md.
- Teal is the only action colour; brass means cost and is never an action. No pills, no
  eyebrows, no glow. One primary button per view.
- Fonts are self-hosted subsetted woff2 in `public/fonts/` (DM Sans variable, DM Mono 400/500).
- WCAG AA contrast in both themes, keyboard-reachable controls, `prefers-reduced-motion`.
- Control edges (secondary buttons, fields, checkboxes, tabs) use `--ctl`, which guarantees ≥ 3:1 against `--bg`, `--bg2`,
  `--sf` and `--sf2` in both themes; checkboxes and radios are drawn in CSS and fall back to native under
  `forced-colors: active`.

## Copy rules (PRODUCT.md)
- Company voice "we", the reader is "you". US English, plain short sentences, no hype.
- Never: end-to-end, AI-powered, transform, optimize everything, trusted partner,
  automation agency, we build workflows, seamless. No "not X, it's Y" hooks.
- No invented proof: no savings percentages or averages, logos, testimonials or client
  results. Example or demo data is labelled "Example".
- Prices, delivery days, size limits, the payback guarantee (days and minimum spends) and the input limits come from the
  settings (see "Back office and settings (plan 4)"), never from a literal in copy. Components and the API read them
  through `src/lib/settings.ts`, the only reader of `src/config/pricing.ts` (which is the seed and the committed
  defaults). Copy that states them is built from the settings view in `src/lib/quoteView.ts` and the legal tokens.
- Currency: one switch, on the price card. `src/lib/currencyChoice.ts` holds the choice
  (localStorage `currency`, else `/api/geo`, else USD) on `<html data-currency>` and fires
  `datonum:currency`; the quote, the scan and every `[data-price-size]` element
  and `[data-price-zero]` (`src/scripts/prices.ts`) follow it. Render prices in USD on the
  server and mark them `data-price-pending`: an inline script in `Base.astro` puts a stored
  currency on `<html>` before paint, and `base.css` hides pending prices until they are rewritten.
- Open business decisions stay visible as bracketed placeholders (`[n]`, `[1]`, `[date]`).
  "Last updated: [date]" in the legal Markdown is filled in from `LEGAL_PUBLISHED`
  (`src/config/legal.ts`), set on launch day.

## Scanner and privacy
- `src/lib/scanner/` parses and scans n8n workflow exports in the browser (`parse.ts`,
  `scan.ts`, `estimate.ts`, `prices.ts`, `summary.ts`); `src/lib/scanView.ts` and the islands
  in `src/islands/` render it.
- Since the accounts work, the scan's email step is a 6-digit code step (`src/lib/codeInput.ts` is
  shared with the sign-in page). Before the code is confirmed (or with no session) only numbers leave
  the page: `POST /api/scans/anonymous` (class-A facts from `src/lib/scanner/features.ts`, loaded by dynamic import after the result shows; 30 per 10 minutes per network). After it the browser
  sends the sanitized workflows to `POST /api/workflows`; the API sanitizes and scans them again,
  stores them on the API's file volume and emails the full report. Provider sign-in from the scan block keeps the
  sanitized workflows in `sessionStorage` (`datonum:pending-scan`) until the page is back at `/?scan=report`.
- Privacy promise (scan note: "Only numbers about the workflow and its prompts leave your browser, never
  the text."): the workflow file stays in the browser during the free scan. Only numbers and
  allowlisted enums leave it (`POST /api/scans/anonymous`, `docs/data-catalogue.md` classes A to C; the API stores them in `scan_facts`). After the visitor confirms an email (code) or signs in,
  a sanitized copy (keys, webhook URLs and pinned data removed, by `sanitizeWorkflow()` in the
  browser and again in the API) is saved to their account. HubSpot gets only
  `leadSummary()` (workflow count, AI node count, sizes, matched rule ids) plus the form fields,
  through the Forms API (`src/lib/hubspot.ts`, env `PUBLIC_HUBSPOT_PORTAL_ID`,
  `PUBLIC_HUBSPOT_SCAN_FORM`, `PUBLIC_HUBSPOT_CUSTOM_FORM`). `/custom` still sends only counts,
  never files. Keep FAQ, Safety, `llms.txt`, `privacy.md` and the scan notes in line with this.
- Data catalogue: `docs/data-catalogue.md` lists everything collected (classes A to C) and why; nothing
  outside it is collected. New fields go there first. The privacy page states the purposes (service
  improvement, benchmarks, publishing aggregated findings; legitimate interest), retention per class and
  the right to object by email (by hand, `docs/launch.md` "Analytics objection"). Terms and the DPA allow
  de-identified and aggregated data.
- Content rule (public): never quote a client's prompt or describe a workflow so it can be recognized
  without written permission. A published figure needs at least 30 workflows from at least 5 accounts,
  or a rewritten example labelled "Example".
- Umami page counts are cookieless and run without consent (`Base.astro`, only when
  `PUBLIC_UMAMI_SRC` and `PUBLIC_UMAMI_WEBSITE_ID` are set; see `.env.example`).
- Cookie banner: vanilla-cookieconsent 3.1.0 (`src/scripts/consent.ts`, styled with v2 tokens in
  `src/styles/consent.css`), reopened by "Cookie settings" in the footer. Categories: necessary
  (theme, currency, the choice itself), analytics (Umami session recorder,
  `PUBLIC_UMAMI_RECORDER_SRC`), marketing (HubSpot tracking code on `PUBLIC_HUBSPOT_PORTAL_ID`,
  LinkedIn Insight Tag on `PUBLIC_LINKEDIN_PARTNER_ID`). Each tracker renders in `Base.astro`
  only when its env var is set, as `type="text/plain" data-category="…"`, and runs only after its
  category is accepted. HubSpot form posts carry `hutk` only with marketing consent
  (`src/lib/consentState.ts`). The library stays off for bots and automated browsers; e2e tests
  clear `navigator.webdriver` to see it (`tests/e2e/consent.spec.ts`).
- `PUBLIC_HUBSPOT_REGION=eu1` (the Datonum portal) posts forms to `api-eu1.hsforms.com` and loads
  the tracking code from `js-eu1.hs-scripts.com`; `na1` is the default.

## SEO plumbing
Head metadata, Open Graph and JSON-LD render in `src/layouts/Base.astro`; every page passes a
real `title` and `description`. Site identity is `src/data/site.ts`, schema builders
`src/data/structuredData.ts`. `/robots.txt` and `/llms.txt` are endpoints in `src/pages/`;
the sitemap comes from `@astrojs/sitemap`. Share card: `public/og.png`.

## Launch guard and tests
- `npm run prelaunch` lists every open placeholder in shipped copy (legal pages, site and portal copy, the API's
  emails in `worker/lib`, and `src/config`, where `PRIVATE_NON_EU_NOTE` lives); it must pass before launch.
- `npm test` (Vitest, `tests/unit/`, excludes the launch guard), `npm run test:e2e`
  (Playwright against `astro preview`, installed Chrome), `node --test
  tests/deployment.test.mjs` (deploy scripts, run by CI).

## Insights articles
None are published yet: the eight v1 articles were unpublished on 9 Dec 2026 and live in
`docs/insights-v1-drafts/` (not built; their URLs 301 to `/`). New ones cover the n8n AI cost
topic. Markdown files in `src/content/insights/`; the filename is the slug
(`ai-automation-roi.md` -> `/insights/ai-automation-roi`). Briefs and drafts live in the
Notion database "Insights — Articles" (under SEO Strategy). A file in that folder is
published on the next deploy; there is no draft flag. Frontmatter (`src/content.config.ts`):

```yaml
title: "..."
description: "..."        # max 160 chars; meta description and lead
publishedDate: 2026-10-20
updatedDate: 2026-11-02   # optional
metaTitle: "..."          # optional, max 50 chars, replaces the headline in <title>
```

`relatedService`, `relatedCaseStudy` and `relatedPackage` are v1 fields: still accepted,
never rendered. Start body headings at `##` (the title is the H1). Internal links go to
pages that exist (`/`, `/custom`, `/insights/...`). The copy rules above apply.

Article figures are plain HTML blocks in the Markdown, styled by
`src/styles/article-figures.css` (v2 tokens only, no images):
- `figure.fig.fig-strip`: `<li data-kind="rule|ai|human">` with `.fig-strip__n`,
  `.fig-strip__t`, `.fig-kind`. Five steps by default (`--fig-cols` to change).
- `figure.fig.fig-decide`: rows of `.fig-decide__n`, `.fig-decide__q` (with `<small>` for the
  branch rule) and `.fig-decide__out` holding `.fig-out[data-kind="rule|ai|human|manual"]`.
- `figure.fig.fig-bars`: `<li style="--v:NN%">` with `.fig-bars__l`,
  `.fig-bars__track > .fig-bars__bar`, `.fig-bars__v`.
Each figure has a `.fig__title` and a `figcaption`. Numbers are sourced (source and year in
the caption) or a labelled worked example, never invented. While the folder has no articles,
`/insights` is noindexed and left out of the sitemap.

Astro content layer API: `render(entry)` and `entry.id`, not `entry.render()` / `entry.slug`.

After publishing an article, run `npm run indexnow` (key file
`public/087946e69631a726e776769531d9618f.txt`).

`design/` holds the frozen v1 design export; it is history, not the v2 source of truth.
