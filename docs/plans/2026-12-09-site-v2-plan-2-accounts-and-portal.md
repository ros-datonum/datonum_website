# Datonum site v2, plan 2 of 4: accounts and client portal — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Visitors who scan a workflow confirm their email with a 6-digit code (or Google/Microsoft), get the full report in a client portal and by email, and keep their workflows, reports and profile in an account.

**Architecture:** One Cloudflare Worker (Hono) answers everything under `/api/*`: on the live site it runs as a Cloudflare route `datonum.com/api/*` in front of the nginx container on the VPS, and the same Worker still serves static assets in the optional all-Cloudflare deploy. Data lives in D1 (SQLite, Drizzle ORM) and R2 (EU jurisdiction). Portal pages are static Astro pages (`noindex`) whose islands call the API. The scanner library stays pure TypeScript and runs both in the browser and in the Worker, so the server re-scans every saved workflow instead of trusting the browser.

**Tech Stack:** Astro 7, TypeScript, Hono, Drizzle ORM (D1 dialect), Cloudflare Workers + D1 + R2 + Cron Triggers, `arctic` (Google and Microsoft OAuth), Brevo transactional email API, Vitest + `@cloudflare/vitest-pool-workers`, Playwright.

**Spec:**
- `PRODUCT.md` (project doc): product truth, offer, voice.
- Design canvas https://claude.ai/artifact/2ku4AWNUJCyJyco54NAMje, boards **Auth**, **Portal** (pages Workflows, Report, Profile), **Portal-Empty**, **Portal-Report-Dollars**, **Emails** (emails 1 and 2), **Scan-States**.
- `claude/datonum-design-system-DESIGN-2026-12.md`: tokens and components.
- Legal pages in the repo: `src/content/legal/{privacy,cookies,dpa,terms}.md`.

**Previous and later plans:** plan 1 (`2026-12-05-site-v2-plan-1-marketing-and-scan.md`) shipped the marketing site and free scan. Plan 3 adds orders, Stripe, Holded, inputs, delivery, the guarantee claim and the n8n API connection. Plan 4 builds the back-office screens.

## Rulings made for this plan (Ros to confirm or overrule before execution)

| # | Ruling | Why | Cost if wrong |
|---|---|---|---|
| R1 | Backend on a Cloudflare Worker routed at `datonum.com/api/*`, D1 + R2; static pages stay on the VPS nginx container | The legal pages already name Cloudflare for database and file storage; plan 1 planned D1; Nov 2026 aim to take load off the VPS; the route works whatever serves the static pages | Moving to the VPS later: Hono runs on Node and Drizzle has a SQLite driver, so it's a port of storage adapters and deploy, not a rewrite |
| R2 | Own sessions + `arctic` for OAuth, no auth framework | Small surface, fits Worker CPU limits, every rule (code TTL, attempts, 30-day sessions) is ours and tested | More code to own than with a library; about 400 lines |
| R3 | Email through Brevo, behind a `Mailer` interface | Ros's choice is pending; HubSpot can't send app emails without the Transactional add-on on Marketing Hub Pro | Swapping provider = one adapter file |
| R4 | Sanitized workflow JSON in R2, scan result and metadata in D1 | D1 rows are capped; a 5 MB export can exceed it | None material |
| R5 | Orders, Invoices and billing, and n8n connection show the Portal-Empty states or stay hidden behind `FEATURES` flags until plan 3 | Plan 2 ships alone without dead buttons | — |
| R6 | "Download PDF" on the report = print stylesheet + `window.print()` | PDF rendering in a Worker is heavy; browsers save to PDF | A server PDF later (plan 3 needs `report.pdf` only from Ros's side) |
| R7 | Branch `site-v2-accounts`, cut from `site-v2` | `site-v2` isn't merged; plan 2 stacks on it | Rebase if `site-v2` changes |

## Global Constraints

- Branch `site-v2-accounts`. Never push to `main` (it deploys). Ros merges; nothing merges without his say-so.
- No secrets in Git. Worker secrets via `wrangler secret put`: `BREVO_API_KEY`, `CODE_PEPPER`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`. Public values stay in `wrangler.jsonc` `vars`.
- Copy is US English, company voice "we", verbatim from the boards. Board placeholders: "[n] working days" comes from `DELIVERY_DAYS`; prices and discounts from `src/config/pricing.ts`. Never: end-to-end, AI-powered, transform, seamless, trusted partner. Example figures are labelled "Example".
- Design: tokens from DESIGN.md, DM Sans + DM Mono self-hosted, light and dark themes, no pills, no eyebrows, no glow, radii 6/10/14/16 px. Blocks separated by tonal layers, hairlines and shadows.
- Sign-in: 6-digit code by email, valid 10 minutes, single use; or Google; or Microsoft. No passwords anywhere. A sign-in lasts 30 days per device.
- Emails are sent from `Datonum <hello@datonum.com>`, plain-text style, one action per email.
- Every portal page and `/sign-in` is `noindex` and stays out of the sitemap.
- A workflow file never leaves the browser before the visitor confirms an email or signs in. Before saving, the browser sends only `sanitizeWorkflow()` output, and the Worker sanitizes again and re-runs `scanWorkflow()`.
- Personal data: store the minimum. No IP addresses at rest; session rows keep a device label ("Chrome on macOS") and Cloudflare city/country.
- `npm test` stays green; `npm run prelaunch` guard phrases are removed only by the task that makes them true.

## Review Focus

1. A Microsoft sign-in whose `email` claim is not verified (work account in a tenant that lets users set any email) must not sign into an existing account with that address; it gets a new account only after an email code. → Task 4 test `microsoft unverified email does not link`.
2. Repeated code requests for someone else's address must not flood their inbox: 30 s between sends, 5 codes per hour per address, 20 per hour per network. → Task 3 tests.
3. A workflow with keys pasted into nodes (`tests/fixtures/with-secrets.json`, `ai-with-secrets.json`) saved through a hand-crafted API call (skipping the browser) must come out of R2 without any secret. → Task 7 test `server re-sanitizes`.
4. The emailed report link opened on another device without a session must lead through sign-in and land on that report. → Task 5 e2e `return to report after sign-in`.
5. After "Sign out of all devices" or account deletion, an old session cookie gets 401, and deletion leaves no R2 object under the user's prefix. → Task 9 tests.

---

## File structure

```
worker/
  index.ts                 Hono app: mounts routes, falls back to ASSETS when bound; exports scheduled()
  env.ts                   Env bindings and vars type
  db/schema.ts             Drizzle tables
  db/migrations/           SQL migrations (drizzle-kit generate)
  lib/http.ts              json/error helpers, same-origin check for state-changing requests
  lib/session.ts           create/read/renew/revoke sessions, cookie
  lib/codes.ts             email codes: issue, verify, rate limits
  lib/oauth.ts             arctic Google/Microsoft clients, state+PKCE cookie
  lib/mailer.ts            Mailer interface, BrevoMailer, MemoryMailer (tests)
  lib/emails.ts            email 1 and 2 builders (subject, preheader, html, text)
  lib/storage.ts           R2 keys and helpers per user
  routes/auth.ts           /api/auth/*
  routes/me.ts             /api/me, profile, sessions, sign-in methods, delete
  routes/workflows.ts      /api/workflows, /api/scans/anonymous
  routes/geo.ts            /api/geo (moved from the plan-1 Worker)
  cron.ts                  retention jobs
src/
  config/features.ts       FEATURES = { orders: false, billing: false, n8n: false }
  lib/api.ts               typed fetch client for the islands
  lib/authView.ts          Auth board copy and state machine
  lib/portalView.ts        workflow table rows, selection totals, empty states
  islands/SignIn.ts        /sign-in
  islands/Portal.ts        /account/*
  pages/sign-in.astro
  pages/account/index.astro      Workflows
  pages/account/report.astro     Full report (?id=)
  pages/account/orders.astro     empty state until plan 3
  pages/account/billing.astro    empty state until plan 3
  pages/account/profile.astro
  layouts/Portal.astro           sidebar nav, user chip, sign out
tests/worker/*.test.ts     Worker tests (pool-workers, D1/R2 in Miniflare)
```

---

### Task 1: Worker foundation: Hono, D1, R2, test harness, route deploy

**Files:**
- Modify: `worker/index.ts`, `wrangler.jsonc`, `package.json`, `vitest.config.ts`
- Create: `worker/env.ts`, `worker/db/schema.ts`, `worker/db/migrations/0001_init.sql`, `worker/lib/http.ts`, `worker/routes/geo.ts`, `vitest.worker.config.ts`, `tests/worker/health.test.ts`

**Interfaces:**
- Produces: `type Env = { DB: D1Database; FILES: R2Bucket; ASSETS?: Fetcher; SITE_URL: string; MAIL_FROM: string; ADMIN_EMAILS: string; BREVO_API_KEY: string; CODE_PEPPER: string; GOOGLE_CLIENT_ID: string; GOOGLE_CLIENT_SECRET: string; MICROSOFT_CLIENT_ID: string; MICROSOFT_CLIENT_SECRET: string }`
- Produces: `app: Hono<{ Bindings: Env; Variables: { user: User | null } }>` exported from `worker/index.ts`; `json(c, body, status?)`, `fail(c, status, code, message)`; middleware `sameOrigin()` rejecting POST/PATCH/DELETE whose `Origin` isn't `SITE_URL` with 403.
- Tables (all ids are random 16-byte base32 text; times are epoch ms integers): `users(id, email unique lowercased, name, company, created_at, last_seen_at, product_updates bool, measurement_emails bool)`, `sessions(id_hash pk, user_id, created_at, expires_at, device, place)`, `identities(provider, subject, user_id, email, pk(provider, subject))`, `email_codes(id, email, purpose, code_hash, expires_at, attempts, used_at, created_at)`, `rate_events(key, at)`, `workflows(id, user_id, key, name, source, file_name, nodes, ai_nodes, size, hotspots, result_json, runs_per_month, agent_model, r2_key, scanned_at, created_at, unique(user_id, key))`, `anon_scans(id, at, workflows, hotspots, sizes, ai_nodes)`.

- [ ] **Step 1:** Write `tests/worker/health.test.ts`: `GET /api/health` → 200 `{ ok: true, db: true }` (runs `select 1` on D1); `GET /api/geo` with `cf.country = 'GB'` → `{ country: 'GB' }`; `POST /api/health` with `Origin: https://evil.example` → 403; unknown `/api/nope` → 404 JSON `{ error: 'not_found' }`.
- [ ] **Step 2:** Run `npm run test:worker` → FAIL (no harness).
- [ ] **Step 3:** Add `hono`, `drizzle-orm`, `drizzle-kit`, `@cloudflare/vitest-pool-workers`; `vitest.worker.config.ts` with the pool and migrations applied from `worker/db/migrations`; `npm test` runs both projects. `wrangler.jsonc`: keep the assets config; add `d1_databases` (`DB`, `datonum`), `r2_buckets` (`FILES`, `datonum-files`, `jurisdiction: "eu"`), `triggers.crons ["17 3 * * *"]`, `vars`, and an `env.route` block with `routes: [{ "pattern": "datonum.com/api/*", "zone_name": "datonum.com" }]` and no assets. Scripts: `test:worker`, `db:generate`, `db:migrate:remote`, `deploy:api` (`wrangler deploy --env route`).
- [ ] **Step 4:** Move `/api/geo` into `routes/geo.ts`; the Hono app falls back to `env.ASSETS.fetch` when `ASSETS` exists, otherwise 404 JSON.
- [ ] **Step 5:** Run `npm test` and `npm run build` → all pass, including plan-1 `geo.test.ts`.
- [ ] **Step 6:** Commit `feat(api): Hono worker with D1, R2 and route deploy`.

### Task 2: Mailer and the first two emails

**Files:**
- Create: `worker/lib/mailer.ts`, `worker/lib/emails.ts`, `tests/worker/emails.test.ts`

**Interfaces:**
- Produces: `interface Mailer { send(m: { to: string; subject: string; html: string; text: string; tags: string[]; attachments?: { name: string; contentBase64: string }[] }): Promise<{ id: string }> }`; `BrevoMailer(apiKey, from)` posts to `https://api.brevo.com/v3/smtp/email`; `MemoryMailer` keeps `sent[]`; `mailerFor(env): Mailer` returns `MemoryMailer` when `BREVO_API_KEY === 'test'`.
- Produces: `signInCodeEmail(code: string): Email`, `fullReportEmail(p: { fileName: string; hotspots: number; size: Size; price: string; reportUrl: string }): Email` where `Email = { subject; preheader; html; text }`.

- [ ] **Step 1:** Tests: `signInCodeEmail('482913')` → subject `Your Datonum sign-in code: 482 913`, text contains `It works for 10 minutes and only once.` and `You didn’t ask for a code? Ignore this email. Nobody can sign in without it.`; `fullReportEmail({ fileName: 'support-inbox.json', hotspots: 4, size: 'M', price: '$690', reportUrl })` → subject `Full report: 4 cost hotspots in support-inbox`, preheader `Size M. The fix is $690.`, contains `Open the report` linking `reportUrl` and the footer line from the Emails board; one hotspot → `1 cost hotspot`; HTML escapes a file name containing `<script>`; `BrevoMailer` sends `sender`, `to`, `subject`, `htmlContent`, `textContent`, `tags` and the `api-key` header (assert on a stubbed `fetch`) and throws `MailError` on non-2xx.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement; copy verbatim from the Emails board, emails 1 and 2; HTML is a single-column table layout with system fonts, navy text, one teal button, no images. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(api): mailer and sign-in, report emails`.

### Task 3: Sign-in by email code and sessions

**Files:**
- Create: `worker/lib/codes.ts`, `worker/lib/session.ts`, `worker/routes/auth.ts`, `tests/worker/auth-code.test.ts`

**Interfaces:**
- `POST /api/auth/code { email, purpose: 'sign-in' | 'change-email' }` → 202 `{ resendAfter: 30 }`; 429 `{ error: 'too_many', retryAfter }`; 400 `{ error: 'bad_email' }`.
- `POST /api/auth/verify { email, code }` → 200 `{ user, created: boolean }` + `Set-Cookie`; 400 `{ error: 'wrong_code' }` | `{ error: 'expired' }`.
- `POST /api/auth/sign-out` → 204, clears cookie. Middleware `loadUser()` sets `c.var.user`; `requireUser()` → 401 `{ error: 'signed_out' }`.
- `createSession(env, userId, req): Promise<string /*Set-Cookie*/>`; cookie `__Host-dn_session`, HttpOnly, Secure, SameSite=Lax, Path=/, Max-Age 2592000; DB stores `sha256(token)`; renewed to 30 days when under 15 left.
- `normalizeEmail(s)`: trim, lowercase; rejects anything without one `@` and a dot in the domain, or over 254 chars.

- [ ] **Step 1:** Tests: code sent through `MemoryMailer`, 6 digits, stored only as `HMAC-SHA256(CODE_PEPPER, email:code)`; verify with right code → cookie set, user created once, second verify with same code → `wrong_code`; `Ros@Acme.io ` and `ros@acme.io` reach the same user; code after 10 min → `expired`; 5 wrong attempts → the code is dead even with the right digits next; second request within 30 s → 429 with `retryAfter`; 6th request in an hour for one address → 429; 21st request in an hour from one `CF-Connecting-IP` (hashed with the pepper into `rate_events.key`, never stored raw) → 429; a new code invalidates older unused ones; session row stores device label from the user agent and `cf.city, cf.country`; expired session → 401; sign-out → session row gone.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement; codes from `crypto.getRandomValues`, compared in constant time; `rate_events` older than 1 h pruned on write. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(auth): email code sign-in and sessions`.

### Task 4: Google and Microsoft sign-in

**Files:**
- Create: `worker/lib/oauth.ts`, `tests/worker/auth-oauth.test.ts`; Modify: `worker/routes/auth.ts`

**Interfaces:**
- `GET /api/auth/{google|microsoft}/start?return=/account/report?id=…` → 302 to the provider, sets `__Host-dn_oauth` (state, PKCE verifier, return path, 10 min).
- `GET /api/auth/{google|microsoft}/callback` → 302 to the return path (only same-site paths starting with `/account` or `/`; anything else → `/account`), session cookie set.
- `POST /api/me/identities/{provider}/connect` (redirect flow with `link=1`) and `DELETE /api/me/identities/:provider`.
- Microsoft: tenant `common`, scopes `openid email profile`.

- [ ] **Step 1:** Tests with a stubbed token endpoint and ID token: Google `email_verified: true` with an existing user's email → signs into that user and adds an identity; unknown email → new user; `return=https://evil.example` → redirects to `/account`; state mismatch → 400 page; **`microsoft unverified email does not link`**: Microsoft token for a work tenant without `xms_edov: true` and an email matching an existing user → no session for that user; the response sends the visitor to `/sign-in?email=…&verify=1` to confirm by code, then the identity links; personal Microsoft account (`tid` `9188040d-6c67-4c5b-b112-36a304b66dad`) counts as verified; connecting an identity already linked to another user → 409 `identity_in_use`.
- [ ] **Step 2–4:** FAIL → implement with `arctic` → PASS.
- [ ] **Step 5:** Commit `feat(auth): Google and Microsoft sign-in`.

### Task 5: Sign-in page and header link

**Files:**
- Create: `src/pages/sign-in.astro`, `src/islands/SignIn.ts`, `src/lib/authView.ts`, `src/lib/api.ts`, `tests/unit/authView.test.ts`, `tests/e2e/sign-in.spec.ts`; Modify: `src/components/v2/Header.astro`

**Interfaces:**
- `authStep(state, event)` pure state machine: `email → sending → code → verifying → done | wrong | expired`; copy constants from the Auth board, states 1–3.
- `api.ts`: `requestCode(email)`, `verifyCode(email, code)`, `me()`, typed errors.

- [ ] **Step 1:** Unit tests for the state machine and copy (`We sent a 6-digit code to ${email}. It works for 10 minutes.`; wrong code text; resend countdown `resend in 0:24` format `m:ss`). E2E against `wrangler dev` with `MemoryMailer` exposing the last code at a test-only route enabled by `vars.TEST_HOOKS = '1'`: sign in by code → lands on `/account`; **`return to report after sign-in`**: open `/account/report?id=X` signed out → redirected to `/sign-in?return=…` → after the code, lands on the report; "Use a different email" goes back to state 1; header shows "Sign in" when signed out and the account link when signed in; code input accepts paste of `482 913` and auto-submits at 6 digits; keyboard-only flow works.
- [ ] **Step 2–4:** FAIL → implement → PASS (both themes, 390 px).
- [ ] **Step 5:** Commit `feat(portal): sign-in page`.

### Task 6: Scan email step becomes the code step; saving scans; report email

**Files:**
- Modify: `src/islands/ScanBlock.ts`, `src/lib/scanView.ts`, `src/lib/hubspot.ts`, `src/components/v2/ScanBlock.astro`, `tests/e2e/scan.spec.ts`, `tests/unit/scanView.test.ts`
- Create: `worker/routes/workflows.ts` (POST part), `tests/worker/scans.test.ts`

**Interfaces:**
- `POST /api/scans/anonymous { workflows, hotspots, sizes, aiNodes }` → 204; numbers only, nothing else accepted (400 on extra keys). Sent once per scan result.
- `POST /api/workflows { items: { fileName, workflow /*sanitized*/ }[], source: 'upload' }` (requires session) → `{ saved: WorkflowRow[], replaced: string[] }`; then the Worker sends email 2 for the first saved workflow with hotspots, linking `/account/report?id=`.
- Consumes from plan 1: `sanitizeWorkflow`, `scanWorkflow`, `workflowKey`, `quote`, `leadSummary`, `submitScanLead`.

- [ ] **Step 1:** Tests: scan block shows Auth board state 4 (`Enter the code we sent to ${email} to open the full report.`, buttons `Open the report`, `or Google · Microsoft`); with a live session it skips the email step and saves straight away; HubSpot lead is posted only after the code is verified, with the same allowlisted fields as plan 1; anonymous summary posted once per result with only the four numbers; `reportNote` still says "comes to your email" and the email is really sent (assert `MemoryMailer.sent`); a second upload with the same workflow key replaces the earlier row instead of adding one; OAuth from the scan block returns to the home page with the report open (state kept in `sessionStorage`, cleared after use).
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(scan): confirm email by code, save scans, email the report`.

### Task 7: Portal shell and Workflows page

**Files:**
- Create: `src/layouts/Portal.astro`, `src/pages/account/{index,orders,billing}.astro`, `src/islands/Portal.ts`, `src/lib/portalView.ts`, `src/config/features.ts`, `tests/unit/portalView.test.ts`, `tests/e2e/portal.spec.ts`
- Modify: `worker/routes/workflows.ts` (GET, DELETE, rescan), `tests/worker/scans.test.ts`

**Interfaces:**
- `GET /api/workflows` → `WorkflowRow[]` (`id, name, fileName, source, nodes, aiNodes, size, hotspots, price: Record<Currency, number|null>, scannedAt, duplicateOf: string|null`); `DELETE /api/workflows/:id` → 204 and deletes the R2 object; `POST /api/workflows/:id/rescan` → row.
- `rowsFor(rows, currency)`, `selectionLine(selected, quote)` → `"2 selected · $1,380 · volume discount starts at 3 workflows"`, using `quote()` and `DISCOUNTS`.

- [ ] **Step 1:** Tests: **`server re-sanitizes`**: POST a raw `with-secrets.json` workflow (not sanitized) → stored R2 object has no `sk-`, bearer tokens, webhook paths or pinned data, and the stored result equals `scanWorkflow(sanitizeWorkflow(wf))`; rows from the same `key` uploaded under two names show `Same workflow as {name}. Remove this upload`; an empty account shows the three Portal-Empty states (Workflows with "Upload files"; Orders and Invoices empty) and hides "Connect n8n" while `FEATURES.n8n` is false; selection line copy for 2, 3 and 5 workflows; "Order N fixes" is hidden while `FEATURES.orders` is false; Upload files in the portal parses and scans in the browser and saves through the same endpoint; a user can't read or delete another user's workflow (404); 200 workflows max per account → 409 `too_many_workflows`.
- [ ] **Step 2–4:** FAIL → implement (sidebar nav per Portal board; Orders and Invoices pages render Portal-Empty copy) → PASS.
- [ ] **Step 5:** Commit `feat(portal): workflows page`.

### Task 8: Full report page, with the dollar estimate

**Files:**
- Create: `src/pages/account/report.astro`, `tests/e2e/report.spec.ts`, `src/styles/print.css`
- Modify: `src/islands/Portal.ts`, `src/lib/portalView.ts`, `worker/routes/workflows.ts` (`PATCH /api/workflows/:id { runsPerMonth, agentModel }`)

**Interfaces:**
- Consumes: `hotspotCards`, `layoutMap`, `nodeList` (plan 1 `scanView.ts`), `estimateCosts` (`scanner/estimate.ts`).
- `dollarRows(entry, estimate)` → per hotspot `{ title, found, change, now, after }`, plus totals and `paybackWeeks(price, savedPerMonth)` (rounded to whole weeks; `null` when savings ≤ 0).

- [ ] **Step 1:** Tests: report page renders the Portal board report (node map, numbered hotspot cards with "Why it adds to your bill" and "What to change", fix card with size, price, "[n]" replaced by `DELIVERY_DAYS`, guarantee line only for S and M); "Want numbers in dollars?" accepts runs per month and agent model, saves them, and renders the Portal-Report-Dollars view with the estimate caveat verbatim; payback sentence `The fix costs $690, so it would pay back in about 4 weeks at this volume.` for demo-1 numbers; no savings → sentence omitted; print stylesheet hides nav and buttons; "Order fix" hidden while `FEATURES.orders` is false; "Connect n8n" hidden while `FEATURES.n8n` is false.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(portal): full report and dollar estimate`.

### Task 9: Profile, sessions and account deletion

**Files:**
- Create: `worker/routes/me.ts`, `src/pages/account/profile.astro`, `tests/worker/me.test.ts`, `tests/e2e/profile.spec.ts`

**Interfaces:**
- `GET/PATCH /api/me` (`name`, `company`, `productUpdates`, `measurementEmails`); `POST /api/me/email { newEmail }` sends a `change-email` code to the new address, `POST /api/me/email/verify { newEmail, code }` switches it (409 if taken); `GET /api/me/sessions` → `{ id, device, place, lastSeen, current }[]`; `DELETE /api/me/sessions` (all, including current); `DELETE /api/me` → deletes user, sessions, identities, workflows, R2 prefix `u/{userId}/`; signs out.

- [ ] **Step 1:** Tests: profile edits persist; email change needs the code sent to the new address, and the old address keeps working until then; sessions list marks this device; **sign out of all devices** → a second session's cookie gets 401; **delete account** → no rows for the user and `FILES.list({ prefix: 'u/{id}/' })` empty, cookie cleared, signing in again creates a new empty account; "Order updates" shows as always on; disconnecting Google leaves email code sign-in working; profile copy verbatim from the Portal board.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(portal): profile, sessions and account deletion`.

### Task 10: Retention jobs

**Files:**
- Create: `worker/cron.ts`, `tests/worker/cron.test.ts`

**Interfaces:**
- `scheduled()` runs `pruneCodes`, `pruneSessions`, `deleteDormantAccounts(now)`.

- [ ] **Step 1:** Tests: codes older than 1 day and expired sessions are removed; an account whose `last_seen_at` is over 12 months old is deleted the same way as Task 9 (privacy page: "deleted 12 months after your last sign-in"); an account seen 11 months ago stays; anonymous scan rows older than 24 months are removed.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(api): retention jobs`.

### Task 11: Legal pages, copy guard and launch steps

**Files:**
- Modify: `src/content/legal/privacy.md`, `src/content/legal/cookies.md`, `src/content/legal/dpa.md`, `tests/unit/launch-guard.test.ts`, `docs/launch.md`, `.env.example`, `CLAUDE.md`, `src/pages/llms.txt.ts`, `src/components/v2/Steps.astro` (only if its "to your inbox" line isn't true after Task 6)

- [ ] **Step 1:** Guard: remove `your account`, `comes to your email` and `to your inbox` from `PROMISES` (kept: `n8n API`, which plan 3 removes). Add a test that every `/account/*` page and `/sign-in` carries `noindex` and is absent from the sitemap.
- [ ] **Step 2:** Privacy: "Who processes data for us" row for the email provider (Brevo, EU) if Ros confirmed it, else leave the placeholder; Cloudflare row says "Hosting of the account service, database (D1) and file storage (R2, EU jurisdiction)". Cookies: add `__Host-dn_session` (necessary, 30 days, keeps you signed in) and `__Host-dn_oauth` (necessary, 10 minutes, protects Google/Microsoft sign-in). DPA §5: email provider name.
- [ ] **Step 3a:** `CLAUDE.md`: Stack (the Worker now serves `/api/*` as a route in front of nginx, D1, R2, cron) and the privacy promise (the file stays in the browser until the visitor confirms an email or signs in; then only the sanitized workflow is saved).
- [ ] **Step 3:** `docs/launch.md` §"Accounts": create D1 and R2 (EU), run migrations, set secrets, deploy `npm run deploy:api`; Brevo: verify `datonum.com` sender (SPF include, DKIM, DMARC records), create the API key; Google Cloud OAuth client (redirect `https://datonum.com/api/auth/google/callback`); Microsoft Entra app registration (multi-tenant + personal accounts, redirect `…/microsoft/callback`, optional claim `xms_edov`); check that Cloudflare routes `/api/*` before nginx (`curl -sI https://datonum.com/api/health`).
- [ ] **Step 4:** Run `npm test`, `npm run test:e2e`, `npm run build`, `npm run prelaunch` → only the plan-3 phrase (`n8n API`), the email provider (if unconfirmed) and `LEGAL_PUBLISHED` remain.
- [ ] **Step 5:** Commit `docs(legal): accounts, cookies and launch steps`.
