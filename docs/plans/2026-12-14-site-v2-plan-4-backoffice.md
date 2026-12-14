# Datonum site v2, plan 4: the back office — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ros runs every order, refund, lead, client and setting from `/admin`, with settings that apply to the API at once and reach the static site through an automatic rebuild, and a lead email that only reaches people who may receive it.

**Architecture:** Settings live in Postgres as versions, read through one cached loader on the API and one public endpoint; every shared view module takes settings as a parameter instead of importing constants, the static build fetches the settings once (`scripts/fetch-settings.mjs`) and the deploy script gains a settings-only rebuild path. The `/admin` pages are static Astro pages with islands like the portal, fed by the existing admin API plus new read routes, refreshed only by `admin` stream events. Marketing consent is stored on `users` with its wording version; the lead email goes through the existing Mailer, extended with headers, reply-to and sender.

**Tech Stack:** Astro 7, TypeScript, Hono on Node 22, Postgres 17 (postgres.js 3.4.11 patched), PGlite in tests, Vitest, Playwright, Brevo, GitHub REST API (`workflow_dispatch`), bash deploy script with `node --test`.

**Spec:** `docs/plans/2026-12-14-site-v2-plan-4-backoffice-design.md` (approved by Ros 14 Dec 2026) — read it first; it holds Ros's decisions and the controller rulings. Design canvas https://claude.ai/artifact/2ku4AWNUJCyJyco54NAMje boards **Backoffice** (pages orders, scans, clients, settings) and **Backoffice-Refund**. Code map with line numbers: `.superpowers/plan4-codemap.md` (git-ignored; the controller hands relevant sections to each task).

Branch: `site-v2-plan4`, cut from `site-v2` at a1bd336. PR into `site-v2`.

## Rulings made while writing this plan (from the code map)

| # | Ruling | Why | Cost if wrong |
|---|---|---|---|
| W1 | Delivery days are a range per size `{ min, max }` (S 5–5, M 10–10, L 14–21); `max` drives due dates as `upper()` does today | Matches today's `'14–21'` string and every place that prints a range | Settings form shows two fields per size |
| W2 | The guarantee minimum spend stays one number for USD, EUR and GBP ("or the same in EUR or GBP") | Current policy, Terms §9 | None |
| W3 | `coveredLines` reads the line's frozen `order_lines.guarantee_min_minor`, never current settings | A Save must not move an open guarantee (anti-goal) | None |
| W4 | Terms change when any value the Terms render changes: guarantee (days, minimum spends, covered sizes), delivery days (§8), inputs min/max (§2) | Terms §2, §8, §9 print them | None |
| W5 | Claim window stays "30 days after the period"; spend-proof keep time = guarantee days + 60 days after go-live (150 for 90, as today) | Keeps today's numbers at 90 | None |
| W6 | "Open in Holded": one link per distinct `orders.holded_contact_id` of the account | No contact id on `billing`; one account can have several | None |
| W7 | Deep links use query strings: `/admin?order=<id>`, `/admin/client?id=<id>` | nginx `try_files` and `worker/platform/static.ts` serve no dynamic segment | None |
| W8 | Anonymous scans keep `settings_v` null; saved and n8n scans stamp the server's current settings version | The browser's facts schema is strict and its limits lag until the rebuild | One column stays null for anonymous rows |
| W9 | Upload limit setting is 1–8 MB | nginx `client_max_body_size 9m` and `MAX_API_BODY` | None |
| W10 | The settings-only rebuild rewrites `$state/<sha>/previous-image` to the image running just before the rebuild | A failed public verify after it then rolls back to the same commit's pre-settings site, not the previous commit | A later rollback of the same commit restores the pre-settings site |
| W11 | The size-limits block carries `workflows` (default 10): above it the copy offers a custom quote. It is copy only; `MAX_ORDER_WORKFLOWS = 50` stays the technical cap | Today's copy says 10, the code allows 50; changing behaviour is out of scope | Copy and cap still differ, as today |
| W12 | `productUpdates` in the profile becomes "may get marketing email" (`marketingEligible`); turning it on records consent with the profile wording, off records the opt-out | One setting, as the design says | None |
| W13 | `users.marketing_last_sent_at` (time only) backs the 24-hour confirmation; it is not a sent-email log | Design: confirm a second send within 24 h; Ros: no sent log | One column |

## Global Constraints

- Branch `site-v2-plan4`; never push `main` (it deploys); PR into `site-v2`, the controller merges it. Feature flags stay off in committed config.
- Do not edit `.github/` or the website `Dockerfile`. `deploy/`, `scripts/`, `nginx.conf` may change only where a task says so, with tests.
- No polling: nothing fetches on a timer; every `setInterval(`/`setTimeout(` line in `src/` carries `// timer-ok: <reason>`. Pages refresh from `admin` stream events, a reconnect, or the admin's own action.
- Tokens only (`src/styles/tokens.css`); no literal hex or font-family in a component; light and dark themes; WCAG AA; keyboard-reachable; one primary button per view; no pills, no eyebrows, no glow. Back-office copy is US English; it is internal and needs no humanizer, except the strings listed per task as client-facing.
- Client-facing copy (consent checkbox, unsubscribe page, order-dialog opt-out, default lead template, privacy and terms changes, any client email change) goes through the humanizer (Skill `anthropic-skills:humanizer`) by the controller before dispatch and is handed to the implementer as a copy file used verbatim. Client copy says "individual", never "private person".
- Money in integer minor units; settings prices are whole major units as in `src/config/pricing.ts` today.
- Migrations additive: everything new goes in `worker/db/pg/0003_backoffice.sql` (Task 1); `0001` and `0002` are not edited. The previous API image must run on the new schema (every new column nullable or with a default).
- API import rule: no module in the API graph imports `src/config/features.ts`, `src/lib/portalView.ts` or the new `src/config/siteSettings.ts` (`tests/worker/api-imports.test.ts` gains the last).
- New fields go into `docs/data-catalogue.md` in the task that adds them. Legal copy states what the code enforces.
- `/admin` pages are `noindex`, out of the sitemap and llms.txt. Admin API answers 404 to non-admins (existing `adminOnly`).
- Secrets only in `.env.api` on the VPS: new names `GITHUB_DEPLOY_TOKEN`; public values in `docker-compose.yml environment:` (`GITHUB_REPO=ros-datonum/datonum_website`); `SETTINGS_URL` in the VPS `.env` (site build). Test-only base `GITHUB_API_URL`, honoured only with `TEST_HOOKS=1`.
- Settings bounds (server validation, Task 1): prices 1–100,000 whole (EUR/GBP may be null = currency not offered for that size); size limits `S < M < L`, `S ≥ 1`, `L ≤ 100`, `workflows` 2–50; delivery `1 ≤ min ≤ max ≤ 90`; guarantee days 30–365, min spend 0–1,000,000 or null (null = that size has no guarantee); inputs `1 ≤ min ≤ max ≤ 200`, `maxFileMb` 1–8; sender name 1–60 chars, sender email `@datonum.com`; subject 1–150; text 1–5,000; template variables only `{firstName}`, `{workflow}`, `{hotspots}`, `{savingPerMonth}`, `{size}`, `{price}`.

## Review Focus

1. A Save that changes a price while a client has an unpaid order or an open Checkout: the order and its Stripe session keep the amount stored at creation; only orders created after the Save use the new price. Pinned in Task 2.
2. An order paid under a 90-day guarantee after the period was changed to 60 or 120: claim opening, measurement weeks, claim window close, spend-proof deletion and every email use the order's own period. Pinned in Task 3.
3. A one-click unsubscribe POST from a mail provider (no `Origin`, form body `List-Unsubscribe=One-Click`) succeeds; afterwards the lead's Email button is gone and a send is refused by the server. Pinned in Task 11.
4. A rebuild that cannot reach `/api/settings`, or whose build fails, leaves the running site serving its old pages, and the Settings page shows the error while the API already uses the new values. Pinned in Tasks 4–6.
5. A signed-in non-admin opening `/admin` sees not-found, gets no admin data and no `admin` stream event; a signed-out visitor goes to sign-in and back. Pinned in Task 7.

---

### Task 1: Settings core, schema and public endpoint

**Files:**
- Create: `src/lib/settings.ts`, `worker/db/pg/0003_backoffice.sql`, `worker/lib/settings.ts`, `worker/routes/settings.ts`, `tests/unit/settings.test.ts`, `tests/worker/settings.test.ts`
- Modify: `src/config/pricing.ts` (becomes the seed only, comment says so), `worker/index.ts` (mount `/api/settings` without flag), `worker/routes/admin.ts` → move settings admin routes into a new flag-free router `worker/routes/adminCore.ts` (Task 7 grows it; here only `GET/PUT /api/admin/settings`), `worker/lib/bus.ts` (`AdminEvent.change` adds `'settings'`), `docs/data-catalogue.md` (new section K "Settings and back office": settings versions; and the new `users`, `orders`, `workflows`, `scan_facts`, `pending_identities` columns with purpose and retention)

**Interfaces:**
- Produces (`src/lib/settings.ts`, pure, imported by browser and API):
  ```ts
  export type Size = 'S' | 'M' | 'L';
  export interface Settings {
    version: number;                 // 0 = built-in defaults (no saved row)
    savedAt: number | null;
    termsVersion: number;            // version of the last save that changed terms content; 0 = defaults
    termsUpdatedAt: number | null;
    prices: Record<Size, { USD: number; EUR: number | null; GBP: number | null }>;
    sizeLimits: { S: number; M: number; L: number; workflows: number };
    delivery: Record<Size, { min: number; max: number }>;
    guarantee: { days: number; minSpend: Record<Size, number | null> };
    inputs: { min: number; max: number; maxFileMb: number };
    marketing: { senderName: string; senderEmail: string; subject: string; text: string };
  }
  export type PublicSettings = Omit<Settings, 'marketing'>;
  export type SettingsInput = Omit<Settings, 'version' | 'savedAt' | 'termsVersion' | 'termsUpdatedAt'>;
  export const DEFAULT_SETTINGS: Settings;               // prices, delivery and min spend from src/config/pricing.ts; sizeLimits 2/6/15/10; 90 days; inputs 10–20, 8 MB; sender "Datonum" <hello@datonum.com>; subject and text from the controller's humanized copy file
  export const TEMPLATE_VARS: readonly string[];         // the six names
  export function validateSettings(input: unknown): { ok: true; value: SettingsInput } | { ok: false; errors: Record<string, string> };
  export function termsChanged(a: SettingsInput, b: SettingsInput): boolean;   // W4
  export function publicSettings(s: Settings): PublicSettings;
  export function sizeFor(points: number, limits: Settings['sizeLimits']): Size | 'custom' | null; // 0 → null
  export function deliveryText(d: { min: number; max: number }): string;      // '5' or '14–21'
  ```
- Produces (`worker/lib/settings.ts`): `currentSettings(env: Env): Promise<Settings>` (in-memory cache, loaded once, replaced on save); `saveSettings(env, input: SettingsInput, by: string): Promise<Settings>` (one tx: insert version, set `terms_changed` via `termsChanged`, publishAdmin `{type:'admin', change:'settings'}` after commit); `resetSettingsCache(): void` (tests).
- Produces routes: `GET /api/settings` → `PublicSettings` (no auth, no flag, sameOrigin unaffected as GET); `GET /api/admin/settings` → `{ settings: Settings, deploy: DeployState | null }` (deploy is Task 6; return `null` here); `PUT /api/admin/settings` body `SettingsInput` → 200 `{ settings }` or 400 `{ error: 'invalid_settings', fields: Record<string,string> }`.
- Schema (`0003_backoffice.sql`, the only migration of plan 4; later tasks use these columns):
  - `settings_versions (version serial primary key, data jsonb not null, saved_at bigint not null, saved_by text not null, terms_changed boolean not null, deploy_requested_at bigint, deploy_error text)`
  - `users`: `marketing_consent_at bigint`, `marketing_consent_version text`, `marketing_opted_out_at bigint`, `marketing_last_sent_at bigint`, `admin_note text`
  - `pending_identities`: `marketing boolean not null default false`
  - `orders`: `guarantee_days integer not null default 90`, `terms_version integer not null default 0`
  - `workflows`: `settings_v integer`; `scan_facts`: `settings_v integer`

- [ ] **Step 1: Unit tests** `tests/unit/settings.test.ts`: `DEFAULT_SETTINGS` equals today's values (`prices.L.GBP === 1299`, `delivery.L` `{min:14,max:21}`, `guarantee.days === 90`, `minSpend.L === null`, `inputs` 10/20/8, `sizeLimits` 2/6/15/10); `validateSettings` rejects each bound in Global Constraints with a field key (`'prices.S.USD'`, `'sizeLimits'`, `'delivery.M'`, `'guarantee.days'`, `'inputs.maxFileMb'`, `'marketing.senderEmail'`, `'marketing.text'` for `{unknown}`); `termsChanged` true for guarantee days, `minSpend.S`, `delivery.L.max`, `inputs.min`; false for a price or a size limit; `sizeFor(0)` null, `sizeFor(2)` 'S', `sizeFor(3)` 'M', `sizeFor(16)` 'custom' with defaults; `deliveryText({min:14,max:21}) === '14–21'`, `deliveryText({min:5,max:5}) === '5'`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/settings.test.ts` — FAIL (module missing).
- [ ] **Step 3: Implement** `src/lib/settings.ts`; `src/config/pricing.ts` keeps its exports (still used until Tasks 2–4 move consumers) with a header comment "Seed for DEFAULT_SETTINGS; read settings, not these constants".
- [ ] **Step 4: Run** unit test — PASS.
- [ ] **Step 5: Worker tests** `tests/worker/settings.test.ts`: migration applies on PGlite and the previous schema test still passes; `GET /api/settings` with `FEATURES` all off → 200, version 0, no `marketing` key; admin `PUT` with a bad price → 400 `invalid_settings` with `fields['prices.S.USD']`; valid PUT → version 1, `GET /api/settings` returns the new price without restart; a second PUT changing only a price → `terms_changed=false`, `termsVersion` stays 1's value; a PUT changing `guarantee.days` → `termsVersion` = new version, `termsUpdatedAt` = its `saved_at`; non-admin PUT → 404; an admin stream subscriber gets `{type:'admin',change:'settings'}`.
- [ ] **Step 6: Run** `npx vitest run -c vitest.worker.config.ts tests/worker/settings.test.ts` — FAIL, then implement the migration, `worker/lib/settings.ts`, routes and mounts, then PASS.
- [ ] **Step 7: Run** `npm test` — all PASS. **Commit** `feat(settings): versioned settings, public endpoint and schema for plan 4`.

### Task 2: Server and shared views read settings (prices, sizes, delivery, inputs)

**Files:**
- Modify: `src/lib/quoteView.ts` (constants → functions of `Settings`: `availableCurrencies(prices)`, `sizeCopy(s)`, `deliveryLine(s)`, `guaranteeCopy(s)` replacing `GUARANTEE`, `hasGuarantee(size, s)`, `guaranteeMinSpend(size, s)`, `guaranteeCovered(size, spend, s)`, `guaranteeIfLine`, `guaranteeFromLabel`; the 90 literal comes from `s.guarantee.days`), `src/lib/orderView.ts` (`deliveryDaysText(sizes, s)`, `MAX_UPLOAD_BYTES` → `maxUploadBytes(s)`, `INPUTS_NEEDED` → `inputsNeeded(s)`, copy literals "10–20" from it), `src/lib/scanner/scan.ts` (`scanWorkflow(wf, limits = DEFAULT_SETTINGS.sizeLimits)` using `sizeFor`), `src/lib/scanner/features.ts` and `summary.ts` (prices passed in), `src/lib/scanView.ts`, `src/lib/n8nView.ts`, `worker/lib/pricing.ts` (`quoteWith`, `orderableRows` read `currentSettings`), `worker/lib/workdays.ts` (`dueDays` uses `delivery[size].max`), `worker/routes/workflows.ts` (rescan/save pass current limits; insert `settings_v`; `priceText` from settings), `worker/lib/n8n.ts` (same; `PICK_MIN/PICK_MAX` → settings inputs), `worker/lib/facts.ts` (`factStatement` takes `settingsV: number | null`), `worker/lib/uploads.ts`, `worker/routes/files.ts`, `worker/routes/n8n.ts` (upload limit from settings), `worker/routes/admin.ts` (quote currency via `availableCurrencies(settings.prices)`), `worker/lib/emails.ts` and `worker/lib/orderEmails.ts` (copy that names delivery days, inputs or the guarantee label takes values from settings passed by the email job), browser islands that import these (`InputsDialog.ts`, `Report.ts`, `ScanBlock.ts`, `OrderDialog.ts`, `Orders.ts`) pass `SITE_SETTINGS` — but `SITE_SETTINGS` arrives in Task 4: in this task the browser passes `DEFAULT_SETTINGS`, Task 4 swaps the import.
- Test: extend `tests/unit/quoteView.test.ts`, `tests/unit/orderView.test.ts`, `tests/unit/scan*.test.ts`; `tests/worker/pricing.test.ts`, `tests/worker/workflows.test.ts`, `tests/worker/files.test.ts`

**Interfaces:**
- Consumes: Task 1 `Settings`, `DEFAULT_SETTINGS`, `sizeFor`, `deliveryText`, `currentSettings(env)`.
- Produces: the function names above (exact names are the implementer's within this list; the reviewer checks no shared module reads `src/config/pricing.ts` except `src/lib/settings.ts`); `factStatement(env, now, input & { settingsV: number | null })`.

- [ ] **Step 1: Failing tests:**
  - unit: `sizeCopy(custom)` with `sizeLimits {S:3,M:8,L:20}` prints ranges `0–3`, `4–8`, `9–20`; `guaranteeCopy({…days:60})` title contains `60-day`; `deliveryDaysText(['L'], s)` with `L {min:20,max:30}` → `20–30`; `inputsNeeded(s)` `{min:5,max:15}` flows into the inputs copy; `scanWorkflow` of a fixture with 3 AI points is `S` under `{S:3,…}` and `M` under defaults.
  - worker: after an admin PUT raising `prices.S.USD` to 249, a new server quote for an S workflow is 24900 minor; **an order created before the PUT keeps its stored total and its Checkout session amount** (Review Focus 1: create order, PUT, then `startCheckout` → Stripe fake receives the old amount); saved workflow rows and their `scan_facts` carry `settings_v` = current version; anonymous facts keep `settings_v` null (W8); an upload above `maxFileMb` from settings is 413; with `delivery.S {min:7,max:7}` the due date of a new S order is 7 working days after inputs.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** No shared module keeps module-level copy built from config; pass settings explicitly. Existing order rows are never re-priced.
- [ ] **Step 4: Run** `npm test` and `npm run test:worker` — PASS; `tests/worker/api-imports.test.ts` PASS.
- [ ] **Step 5: Commit** `feat(settings): prices, sizes, delivery and input limits from settings`.

### Task 3: Guarantee period per order

**Files:**
- Modify: `src/lib/orderView.ts` (`CLAIM_OPENS_DAYS/CLAIM_CLOSES_DAYS/CLAIM_FULL_WEEKS/GUARANTEE_DAYS` → `claimOpensDays(o)`, `claimClosesDays(o) = days + 30`, `claimFullWeeks(o) = ceil(days/7)`; `ClaimOrder` gains `guaranteeDays`; `coveredLines` reads each line's `guaranteeMinMinor` (W3); copy "for the 90 days", "of 90", result card "well inside the N days" from the order), `worker/lib/orders.ts` (order creation stores `guarantee_days = settings.guarantee.days` and `terms_version = settings.termsVersion`; `SPEND_PROOF_KEEP_MS` → per order `(guarantee_days + 60) days` (W5)), `worker/lib/orderTimers.ts`, `worker/lib/refund.ts` (`claimWindow`, `claimFacts` per order), `worker/routes/orders.ts` (claim route, `savedMinor` over `claimFullWeeks`), `worker/lib/accounts.ts` and `worker/cron.ts` (per-row SQL: `o.live_at >= now - (o.guarantee_days + 30) * 86400000`), `worker/lib/emails.ts` (every "90" in §8 of the code map comes from the order's `guaranteeDays`), `worker/routes/admin.ts` (order detail returns `guaranteeDays`, `termsVersion`), order detail for the owner (`GET /api/orders/:id`) returns `guaranteeDays`
- Modify (legal, copy from the controller's humanized file): `src/content/legal/privacy.md` (:67, :74 "120 days after go-live" → "30 days after the guarantee period ends"); Terms §9 wording is moved to settings placeholders in Task 4.
- Test: `tests/unit/orderView.test.ts` (claim), `tests/worker/claims.test.ts` or the existing claim tests, `tests/worker/refund.test.ts`, `tests/worker/accounts.test.ts`, `tests/worker/cron.test.ts`, `tests/worker/orderTimers.test.ts`

**Interfaces:**
- Consumes: Task 1 schema columns `orders.guarantee_days`, `orders.terms_version`; Task 2 `currentSettings`.
- Produces: the admin order detail shows "Terms version N of <date>" (the date from `settings_versions.saved_at`, or `LEGAL_PUBLISHED` for version 0); the values of every version stay in `settings_versions`, so the Terms an order accepted can be reconstructed. `Order.guaranteeDays: number`, `Order.termsVersion: number` on the order model (`worker/lib/orders.ts` loader and `OrderDetail` in `src/lib/orderView.ts`); `claimOpensDays`, `claimClosesDays`, `claimFullWeeks` (each `(o: { guaranteeDays: number }) => number`).

- [ ] **Step 1: Failing tests** (Review Focus 2), each with an order paid at 90 days and then a settings PUT to 60, and one paid at 120:
  - unit `claimEligibility`: 90-day order is `too-early` on day 89 and eligible on day 90 after a PUT to 60; window closes after day 120 for it and after day 150 for the 120-day order; `savingChecked` needs 13 weeks for 90, 18 for 120 (ceil(120/7)=18).
  - unit `coveredLines`: a line frozen at `guaranteeMinMinor` 30000 stays covered at spend 300 after a PUT raising `minSpend.S` to 500.
  - worker: new orders store `guarantee_days` from settings and `terms_version`; `delete-spend-proof` job due at `live_at + (days+60) days` for 90 and 120; account-deletion block (`claimWindowOpen`) and the dormant query respect each order's period (a 120-day order live 130 days ago still blocks; a 90-day order live 130 days ago does not); claim-filed and never-live emails print the order's period.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Existing rows get 90 from the column default.
- [ ] **Step 4: Run** `npm test`, `npm run test:worker` — PASS. Run `npm run test:pg` if `TEST_DATABASE_URL` is set (per-row SQL on real Postgres).
- [ ] **Step 5: Commit** `feat(guarantee): guarantee period stored per order and read from settings`.

### Task 4: Static site built from settings; Terms version

**Files:**
- Create: `scripts/fetch-settings.mjs`, `src/config/siteSettings.ts`, `tests/unit/fetch-settings.test.ts`
- Modify: `package.json` (`"build": "node scripts/fetch-settings.mjs && astro build"`), `.gitignore` (`src/generated/`), `scripts/write-deployment-marker.mjs` (marker `{ commit, settings }`, settings = version from `src/generated/settings.json`, else 0), every static consumer listed in code map §7 "Static pages / browser" and §8 literals (`Pricing.astro`, `Steps.astro`, `PricingQuote.ts`, `src/scripts/prices.ts`, `Report.ts`, `ScanBlock.ts`, `scanView.ts`, `structuredData.ts`, `llms.txt.ts`, `Faq.astro`, `Safety.astro`, `custom.astro`, `portalView.ts`, islands that got `DEFAULT_SETTINGS` in Task 2), `src/config/legal.ts` (`withLegalDate` → `withLegalValues(html, settings, published)`: fills value tokens and "Last updated" = later of `LEGAL_PUBLISHED` and `settings.termsUpdatedAt`, both rendered by `formatLegalDate`), `src/content/legal/terms.md` (§2, §8, §9 numbers → tokens), `src/content/legal/data-terms.md` ("10–20"), `tests/unit/support/launchGuard.ts` (allow the value tokens), `tests/worker/api-imports.test.ts` (forbid `src/config/siteSettings.ts`), `.env.example` (`SETTINGS_URL`, comment: VPS only, set after the first plan-4 deploy)
- Test: `tests/unit/legal*.test.ts`, site e2e `tests/e2e/*` (pricing, llms, terms)

**Interfaces:**
- Consumes: Task 1 `PublicSettings`, `DEFAULT_SETTINGS`, `validateSettings`; Task 2 functions.
- Produces: `SITE_SETTINGS: PublicSettings` from `src/config/siteSettings.ts` (Vite-only: `import.meta.glob('../generated/settings.json', { eager: true })`, falls back to `publicSettings(DEFAULT_SETTINGS)`); `src/generated/settings.json` written by the script; legal tokens `{{guaranteeDays}}`, `{{claimWindowEndDay}}` (days+30), `{{minSpendS}}`, `{{minSpendM}}`, `{{guaranteedSizes}}`, `{{deliveryS}}`, `{{deliveryM}}`, `{{deliveryL}}`, `{{inputsRange}}` (the implementer may rename within this pattern; the reviewer checks every number listed in code map §8 "Legal markdown" is a token).

- [ ] **Step 1: Failing tests:**
  - `fetch-settings.test.ts` (node, with a local HTTP server): no `SETTINGS_URL` (env and `.env` both absent) → writes `publicSettings(DEFAULT_SETTINGS)` and exits 0; `SETTINGS_URL` in a `.env` file in cwd (the script parses `.env` itself; Astro does not load it for plain Node) → writes the served JSON; server 500, timeout (10 s cap) or invalid settings (`validateSettings` fails) → exits non-zero and leaves no generated file (Review Focus 4).
  - unit: `withLegalValues` with `guarantee.days 60` renders "60 days" and "within 30 days after day 60" in §9, and "Last updated" uses `termsUpdatedAt` when later than `LEGAL_PUBLISHED`; with `LEGAL_PUBLISHED` null and `termsUpdatedAt` null the `[date]` placeholder stays (launch guard still lists it).
  - unit: no file under `src/` other than `src/lib/settings.ts` imports `src/config/pricing.ts` (grep test).
  - site e2e: with the default generated file the Pricing block, llms.txt and JSON-LD show today's prices (existing assertions stay green); one e2e build with a generated file of `prices.S.USD = 249` is not required — the unit tests above cover the substitution.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Marker script output e.g. `{"commit":"abc","settings":3}`.
- [ ] **Step 4: Run** `npm test`, `npm run build`, `npm run test:e2e`, `npm run prelaunch` (expected list unchanged: the gestor placeholder and `LEGAL_PUBLISHED`) — PASS.
- [ ] **Step 5: Commit** `feat(site): build prices, sizes, delivery and the Terms from settings`.

### Task 5: Deploy script — settings-only rebuild

**Files:**
- Modify: `deploy/github-deploy.sh`, `tests/deployment.test.mjs`, `tests/fixtures/fake-docker.cjs`, `deploy/verify-site.mjs` (accept and check an optional `--settings <n>`; keep tolerating extra marker keys), `docs/launch.md` (new subsection "Settings and site rebuilds": set `SETTINGS_URL=https://datonum.com/api/settings` in the VPS `.env` only after the first plan-4 deploy is live; `GITHUB_DEPLOY_TOKEN` creation: fine-grained token, repository `ros-datonum/datonum_website`, permission Actions: read and write, nothing else, expiry one year, stored in `.env.api` and the password manager; how to see a rebuild in GitHub Actions)

**Interfaces:**
- Consumes: Task 4 marker `{ commit, settings }`; Task 1 `GET /api/settings` (`version`).
- Produces: in `github-deploy.sh`, `probe <sha> [settings]` that parses the marker (matches `"commit":"<sha>"`, and `"settings":<n>` when given); a branch at the short-circuit (today :177-184): when website and API both run the target and the API is healthy, read `version` from the API (`docker exec datonum-api node -e` fetch of `http://127.0.0.1:8787/api/settings`) and `settings` from the website marker; equal → `DEPLOY_RESULT=deployed` as today; different → write the running website image id to `$state/<sha>/previous-image` (W10), `docker compose build --no-cache --build-arg DEPLOY_SHA=$target datonum-website`, activate, `probe "$target" "$version"`, `DEPLOY_RESULT=deployed`; a failed build leaves the running container untouched and exits non-zero without `DEPLOY_RESULT=deployed`; a failed activation or probe restores the previous image (existing rollback helper) and exits non-zero.

- [ ] **Step 1: Failing tests** in `tests/deployment.test.mjs` (fake-docker world gains `api.settings` and `web.settings`; `exec datonum-website … deployment.json` prints `{"commit":"<rev>","settings":<n>}`):
  - commit live, settings equal → no build call, `DEPLOY_RESULT=deployed` (today's ":372 already deployed" test, updated).
  - commit live, API settings 4 vs site 3 → exactly one website build with `--no-cache`, no API build, no db dump, probe expects settings 4, `previous-image` rewritten to the pre-rebuild image, `DEPLOY_RESULT=deployed`.
  - same but build fails → website container unchanged, no `DEPLOY_RESULT=deployed`, exit ≠ 0.
  - same but probe fails → previous image restored, exit ≠ 0.
  - a normal new-commit deploy still builds API then website, unchanged order; `verify-site` with `--settings 4` fails on a marker with settings 3.
- [ ] **Step 2: Run** `node --test tests/deployment.test.mjs` — FAIL.
- [ ] **Step 3: Implement**; `bash -n deploy/github-deploy.sh`.
- [ ] **Step 4: Run** `node --test tests/deployment.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(deploy): rebuild the site when settings change on a live commit`.

### Task 6: Save triggers the rebuild

**Files:**
- Create: `worker/lib/deploy.ts`, `tests/worker/deploy.test.ts`
- Modify: `worker/env.ts`, `worker/server.ts` (`GITHUB_DEPLOY_TOKEN`, `GITHUB_REPO`; outbound `github` base, test override `GITHUB_API_URL` with `TEST_HOOKS=1` only), `worker/lib/outbound.ts`, `.env.api.example`, `docker-compose.yml` (`GITHUB_REPO` in `environment:`), `tests/deployment.test.mjs` (compose placement assertion), `tests/worker/env.ts`, `tests/portal/stubs.mjs` (GitHub dispatch stub, records calls), `scripts/e2e-api.mjs`, `worker/routes/adminCore.ts` (PUT triggers dispatch after commit; `POST /api/admin/settings/deploy` retries), `worker/lib/settings.ts`

**Interfaces:**
- Consumes: Task 1 `saveSettings`, `settings_versions.deploy_requested_at/deploy_error`.
- Produces: `type DeployState = { version: number; requestedAt: number | null; error: string | null; runsUrl: string }`; `requestSiteDeploy(env, version): Promise<DeployState>` — `POST {github}/repos/{GITHUB_REPO}/actions/workflows/website.yml/dispatches` with `{ ref: 'main' }`, headers `Authorization: Bearer`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, 10 s timeout; 204 → `deploy_requested_at`; any other answer or no token → `deploy_error` = short code (`no_token`, `http_<status>`, `network`), never the token or response body; publishAdmin `settings`. `runsUrl = https://github.com/{GITHUB_REPO}/actions/workflows/website.yml`. PUT answer `{ settings, deploy: DeployState }`; GET returns the latest version's `deploy`.

- [ ] **Step 1: Failing tests:** PUT with the stub → one dispatch call with `ref: main` and the bearer header, `deploy.requestedAt` set; stub 401 → 200 with `deploy.error === 'http_401'` and the new settings already served by `GET /api/settings` (Review Focus 4); no token → `no_token`; retry route dispatches again and clears the error; the token never appears in any API response or log line captured by the test.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `npm run test:worker`, `node --test tests/deployment.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(settings): Save requests a site rebuild through GitHub Actions`.

### Task 7: Admin foundation — access, shell, live events

**Files:**
- Create: `src/layouts/Admin.astro`, `src/islands/AdminShell.ts` (`<admin-app>`), `src/lib/adminView.ts` (nav, counts, shared formatting), `src/lib/adminApi.ts` (fetch helpers for `/api/admin/*`; reuses `call`/`post` from `src/lib/api.ts` — export them), `src/styles/admin.css`, `src/pages/admin/index.astro` (Orders host, empty until Task 8), `src/pages/admin/scans.astro`, `src/pages/admin/clients.astro`, `src/pages/admin/client.astro`, `src/pages/admin/settings.astro` (hosts only), `src/pages/admin/not-found.astro` is not needed — the shell renders the 404 view in place
- Modify: `worker/routes/auth.ts` (`GET /api/auth/me` → `{ user, isAdmin }`), `src/lib/api.ts` (`me()` type), `worker/index.ts` (mount `adminCore` before the `orders` flag; `adminCore` gets `GET /api/admin/counts`), `worker/lib/bus.ts` (`AdminEvent.change` adds `'scan' | 'client'`), publish sites: `worker/routes/workflows.ts` (save, rescan, delete), `worker/routes/scans.ts` (anonymous stored), `worker/routes/events.ts` (`report_opened`), `worker/lib/n8n.ts` (sync saved), `worker/routes/auth.ts` (account created via verify or callback), `worker/routes/me.ts` (profile/consent change), `worker/routes/billing.ts` (billing saved) — payload `{type:'admin', change, userId?}` ids only; `astro.config.mjs` (sitemap filter excludes `/admin`), `tests/unit/noindex.test.ts` (admin pages), `tests/portal/live.spec.ts` (idle list adds `/admin`, `/admin/scans`, `/admin/clients`, `/admin/settings`)
- Test: `tests/worker/admin-access.test.ts`, `tests/worker/stream.test.ts`, `tests/portal/admin-shell.spec.ts`

**Interfaces:**
- Consumes: `isAdminEmail`, `publishAdmin`, `connectLive`/`onLive`/`dispatchLive` (`src/lib/live.ts`), Portal shell pattern (`src/islands/Portal.ts`, `src/layouts/Portal.astro`).
- Produces: `GET /api/admin/counts` → `{ orders: { active, needsMe, measuring, done, refunded, all }, scans: number, clients: number }` (orders counts only when the `orders` flag is on, else `null`; "needs me" per Task 8's `needsMeSql`, defined here as a stub returning 0 and filled by Task 8); `<admin-app>` exposes nothing global — page islands use `onLive` and `adminApi`; nav ids `'orders' | 'scans' | 'clients' | 'settings'`; Orders nav item hidden when `isAdminFeatures.orders` is false (read from `PUBLIC_FEATURES` in the page, like the portal).
- Behaviour: signed out → `signInUrl('/admin…')` and back; signed in, `isAdmin` false → in-place "Page not found" view, no `/api/admin/*` request, no stream opened; admin → shell, one stream, counts loaded once and reloaded on `admin` events and reconnect. Desktop grid as the board (side nav 256 px); under 860 px the nav collapses to a top bar and lists stack.

- [ ] **Step 1: Failing tests:** worker: `/api/auth/me` returns `isAdmin` true only for `ADMIN_EMAILS`; with `FEATURES` empty, `GET /api/admin/settings` and `/api/admin/counts` answer 200 to an admin and 404 to a non-admin, `/api/admin/orders` 404 to both; saving a workflow, an anonymous scan, a `report_opened` event and a new account each emit one `admin` event with `change` `scan`/`scan`/`scan`/`client` and no email in the payload; a non-admin stream never receives `admin` events (Review Focus 5). Portal e2e `admin-shell.spec.ts`: a non-admin sees "Page not found" and the network log has no `/api/admin/` call; signed-out → sign-in → back on `/admin`; admin sees the four nav items with counts; light and dark screenshots have no console errors.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `npm test`, `npm run test:worker`, `npm run test:e2e:portal` — PASS (known flake `n8n.spec.ts:329` may be re-run once).
- [ ] **Step 5: Commit** `feat(admin): back-office shell, admin status and live admin events`.

### Task 8: Orders — list, panel and quotes

**Files:**
- Create: `src/islands/AdminOrders.ts` (`<admin-orders>`: tabs, table, panel), `src/islands/AdminQuoteDialog.ts`, `tests/unit/adminOrders.test.ts`, `tests/portal/admin-orders.spec.ts`
- Modify: `worker/routes/admin.ts` (list query: add `sizes` (array of line sizes, 'custom' for quote lines), `totalMinor`, `inputsReceivedAt`, `claimOpen`, `failedRefund`, `failedJob`, `withdrawalToSettle`, `needsMe` boolean and `needsMeWhy: string[]`; `?tab=active|needs_me|measuring|done|refunded|all` replaces `?status=` (keep `status` accepted); limit 200 → paged `?before=<createdAt>,<number>` 100 per page; quotes list `GET /api/admin/quotes?userId=`), `worker/routes/adminCore.ts` (`counts` uses the same `needsMeSql`), `src/lib/adminView.ts` (status labels, allowed admin transitions mirrored from `ALLOWED` for display only), `src/pages/admin/index.astro`, `src/styles/admin.css`
- Test: `tests/worker/admin.test.ts` (list), unit and e2e above

**Interfaces:**
- Consumes: every route in code map §2; `onLive` events `admin` (any change → reload list counts; `change:'order'` with `orderId` → refresh that row and the open panel only).
- Produces: `needsMeSql` (exported from `worker/lib/adminQueries.ts`, new): true when any of — `status='data_requested' and inputs_received_at is not null`; `status='data_requested' and inputs_received_at is null and paid_at < now - 60 days`; an open claim; a refund with `steps->'failed'` and no `retriedBy`; a failed job linked to the order (`payload->>'orderId'` or via `refundId`); `withdrawn_at is not null and status='cancelled' and inputs_received_at is not null` with no non-failed `withdrawal` refund; `status='delivered'` past `goLiveDeadline` with the close job failed. Each sets a `needsMeWhy` code: `inputs_in`, `day_60`, `claim`, `refund_failed`, `job_failed`, `withdrawal`, `close_failed`.
- Panel (board "Order #1042"): header (number, paid date, due date), client (name, email, country, currency, link to `/admin/client?id=`), workflows with size and hotspots, payment (total, Holded invoice number), status control showing only allowed targets with the note field when the server needs one, the board's status rail as read-only history (`events`), files from the client (download links), "Send a reminder" (only when `data_requested` and no inputs), deliverables upload (fixed `.json`, report `.pdf`), testing (tested on / equal on), measurement (week before, runs, weeks list, editable), spend proof (checked, monthly spend, provider), hours, fixes (rule × fix code × applied), due date and internal note (`PATCH`), refunds with their steps and a "Retry" on a failed one, claim (message, eligibility facts, "Close without refund" with note), "Record a withdrawal received by email" (date), "Refund order" (opens Task 9's dialog). Every control: inline error from the API code, busy state, focus kept on redraw (same `data-focus-key` approach as `Orders.ts`).
- Deep link `/admin?order=<id>` opens the panel (W7). "New quote" button opens `AdminQuoteDialog` (fields of `POST /api/admin/quotes`; currency options from `SITE_SETTINGS`/server answer).

- [ ] **Step 1: Failing tests:** worker: each `needsMeWhy` code appears for a fixture in that state and the `needs_me` tab returns exactly those orders; paging returns stable order across pages; counts equal the tab lengths. Unit (`adminView`): allowed targets for each status match the server's `ALLOWED ∩ ADMIN_TARGETS`. E2E: paid order appears under Needs me after the client uploads inputs (stream, no reload); admin moves it to In progress, uploads both deliverables, enters testing, moves to Delivered — client portal shows Delivered; reminder button sends (last-mail hook); an API error (deliver without files) shows the `missing_deliverables` message; a new quote created from the dialog reaches the client (last-mail); `/admin?order=<id>` opens the panel; the page makes no idle requests.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `npm test`, `npm run test:worker`, `npm run test:e2e:portal` — PASS.
- [ ] **Step 5: Commit** `feat(admin): orders list, order panel and custom quotes`.

### Task 9: Refund dialog and carry D1

**Files:**
- Create: `src/islands/AdminRefundDialog.ts`, `tests/portal/admin-refund.spec.ts`
- Modify: `worker/lib/refund.ts` (`refundRest` loop skips oversized held rows: `failedWithCreditNote(db, orderId, skip: string[] = [])` adds `id <> all($skip)`; the loop accumulates skipped ids and continues), `tests/worker/refund.test.ts` (D1 branch), `src/islands/AdminOrders.ts` (opens the dialog), `src/styles/admin.css`

**Interfaces:**
- Consumes: `POST /api/admin/orders/:id/refund` (`reason`, `amountMinor?`, `note?`, `newCreditNote?: true`; 409 `failed_refund_has_credit_note` with `refundId`), `POST /api/admin/refunds/:id/retry`, order detail (`claims`, `refunds`, totals).
- Produces: dialog per Backoffice-Refund: title "Refund order #N", order summary line, reasons Guarantee (default amount from `defaultRefund` shown by the server's claim facts: covered gross capped at what is left), Partial (amount field, ≤ remaining), Other (cancelled before work started, or a mistake) — mapped to API reasons `guarantee`, `partial`, `other`; the three steps listed with the invoice number; internal note; primary button "Refund <amount>". On 409 `failed_refund_has_credit_note`: the dialog explains a failed refund already holds a credit note and offers "Retry that refund" (retry route) or "Refund with a new credit note" (`newCreditNote: true`, requires a second confirm). Errors inline; on success the dialog closes and the panel refreshes from the stream.

- [ ] **Step 1: Failing tests:** worker D1: two failed held refunds, the earlier larger than what is left and the later smaller → `refundRest` skips the first, retries the second, returns the rest; no infinite loop (test with a 2 s timeout). E2E: guarantee refund of a claim → three steps complete, client gets the refund email, order shows Refunded; partial refund above remaining → `exceeds_remaining` message; failed Stripe refund (stub) → retry from the panel succeeds without a second credit note (Holded fake counts one).
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `npm run test:worker`, `npm run test:e2e:portal` — PASS.
- [ ] **Step 5: Commit** `feat(admin): refund dialog; refundRest continues past oversized held refunds (D1)`.

### Task 10: Scans and leads

**Files:**
- Create: `worker/routes/adminScans.ts` (mounted in `adminCore`), `src/islands/AdminScans.ts`, `tests/worker/admin-scans.test.ts`, `tests/portal/admin-scans.spec.ts`
- Modify: `src/pages/admin/scans.astro`, `src/lib/adminView.ts`, `src/lib/adminApi.ts`, `src/styles/admin.css`

**Interfaces:**
- Produces: `GET /api/admin/scans?before=<cursor>` → `{ rows: ScanRow[], next: string | null }`, 50 per page, newest first by first-scan time, merging two kinds:
  ```ts
  type ScanRow =
    | { kind: 'account'; userId: string; email: string; firstScanAt: number; workflows: number; hotspots: number; sizes: string[];
        reportOpened: boolean | null /* null = analytics objected */; orderNumbers: number[]; daysSinceFirstScan: number;
        marketing: 'consented' | 'client' | 'opted_out' | 'none'; canEmail: boolean; lastEmailedAt: number | null }
    | { kind: 'anonymous'; id: string; at: number; workflows: 1; hotspots: number; size: string | null; country: string | null };
  ```
  Account rows from `workflows` grouped by `user_id` (hotspots summed, sizes per workflow), `report_opened` from `funnel_events`, orders via `order_lines.workflow_id`; anonymous rows from `scan_facts where source='anonymous'` (`facts->'outcome'->'hotspots'` length, `facts->'workflow'->>'size'`), one row each, never grouped (design). `marketing` and `canEmail` from Task 11's `marketingState`/`marketingEligible` (Task 11 runs before this task).
- Page per board: columns Email, Workflows, Hotspots, Sizes, Report, Order, action; "No email yet" for anonymous; "Not ordered · N days"; "Email" button only when `canEmail`, else a muted "No consent" or "Unsubscribed"; clicking an account row's email opens `/admin/client?id=`. "Email" opens Task 12's dialog (button present here, dialog wired in Task 12). Loads once, reloads on `admin` `scan`/`client` events and reconnect; "Load more" by cursor.

- [ ] **Step 1: Failing tests:** worker: an account with two workflows and one order shows `orderNumbers`, summed hotspots and both sizes; an objected account shows `reportOpened: null`; anonymous rows appear one per fact row with no user data; cursor paging has no duplicates across a page boundary with equal timestamps; non-admin 404. E2E: a scan by a new visitor (anonymous) then a confirmed email appear live; the Email button shows only for a consenting lead.
- [ ] **Step 2–4:** FAIL → implement → `npm run test:worker`, `npm run test:e2e:portal` PASS.
- [ ] **Step 5: Commit** `feat(admin): scans and leads`.

### Task 11: Marketing consent and unsubscribe

**Files:**
- Create: `worker/lib/marketing.ts`, `worker/routes/marketing.ts`, `src/pages/unsubscribe.astro` (noindex, out of sitemap), `src/islands/Unsubscribe.ts`, `tests/worker/marketing.test.ts`, `tests/portal/consent.spec.ts`
- Modify: `worker/routes/auth.ts` (`/api/auth/verify` reads optional `marketing: true`, applied only when `created`; `/api/auth/:provider/start?mc=1` seals `m: true` in `OauthState`; callback applies it when the account is created; the unverified-email path stores it in `pending_identities.marketing` and `completePending` applies it), `worker/lib/oauth.ts` (`OauthState.m?: boolean`), `src/islands/ScanBlock.ts` (checkbox on the email step; passes `marketing` to `verifyCode` and `mc=1` to provider links), `src/islands/SignIn.ts` + `src/pages/sign-in.astro` (same checkbox under the email field; the server ignores it for an existing account), `src/lib/api.ts` (`verifyCode(email, code, marketing?)`), `worker/routes/me.ts` (W12: `productUpdates` read = `marketingEligible`; PATCH on → consent with version `'profile-2026-12-14'`, off → opt-out), `src/lib/profileView.ts` (copy of the toggle, humanized file), `src/islands/OrderDialog.ts` + `src/lib/orderView.ts` (`ORDER_COPY.marketingOptOut`: one unticked checkbox "Don't email me tips and offers" next to the terms; `POST /api/orders` accepts `marketingOptOut: true` and sets `marketing_opted_out_at`), `worker/routes/orders.ts`, `worker/lib/mailer.ts` (`MailMessage` gains `from?: string`, `replyTo?: string`, `headers?: Record<string,string>`; Brevo payload `sender` from `from`, `replyTo: {email,name}`, `headers`; `MemoryMailer` keeps them), `worker/routes/test-hooks.ts` (`/api/test/last-mail` returns `from`, `replyTo`, `headers`), `worker/index.ts` (`sameOrigin` exempt `/api/marketing/unsubscribe`), `astro.config.mjs`, `tests/unit/noindex.test.ts`, `src/content/legal/privacy.md` (marketing email row: consent or existing client, opt-out any time, what we keep: consent time and wording version, opt-out time, last send time; retention: until the account is deleted), `docs/data-catalogue.md` (section K rows)

**Interfaces:**
- Produces (`worker/lib/marketing.ts`):
  ```ts
  export const CONSENT_VERSION = '2026-12-14';     // the scan and sign-in wording
  export type MarketingState = 'consented' | 'client' | 'opted_out' | 'none';
  export function marketingState(u: { consentAt: number|null; optedOutAt: number|null }, hasPaidOrder: boolean): MarketingState;
  // opted out wins when optedOutAt > consentAt; a later consent (profile) re-enables
  export function marketingEligible(state: MarketingState): boolean;  // consented | client
  export function unsubscribeToken(env: Env, userId: string): string; // HMAC-SHA256(CODE_PEPPER, 'unsubscribe:' + userId), hex
  export function unsubscribeUrl(env: Env, userId: string): string;   // `${SITE_URL}/unsubscribe?u=…&t=…`
  export async function setConsent(db, userId, version: string, now: number): Promise<void>;
  export async function optOut(db, userId, now: number): Promise<void>;   // publishAdmin client after commit
  export async function loadMarketing(db, userId): Promise<{ state: MarketingState; lastSentAt: number | null }>;
  ```
- `POST /api/marketing/unsubscribe` (no auth, no Origin needed): `u` and `t` from the query or a JSON/form body; a bad token → 404; valid → `optOut`, 200 `{ ok: true }` (JSON) or 200 empty for `List-Unsubscribe=One-Click` form posts; idempotent; rate-limited per network like other public posts.
- `/unsubscribe` page: reads `u`,`t`, shows one button "Unsubscribe" (no auto-POST on load: link scanners must not opt people out), then the confirmation; copy from the humanized file.

- [ ] **Step 1: Failing tests:** worker: verify with `marketing:true` for a new email stores consent and version; for an existing account changes nothing; provider start with `mc=1` → callback creating the account stores consent; unverified provider path carries it through `pending_identities`; profile toggle on/off moves state; an order with `marketingOptOut` opts a client out; `marketingState` truth table (client without consent = `client`; opted out after consent = `opted_out`; consent after opt-out = `consented`); unsubscribe with a wrong token 404, right token from a POST with no Origin and body `List-Unsubscribe=One-Click` → opted out (Review Focus 3); Brevo payload carries `headers`, `replyTo`, `sender` (fake fetch). E2E: scan → tick the box → confirm code → admin Scans shows "consented"; unsubscribe page button opts out and the Email button disappears from the admin row without reload.
- [ ] **Step 2–4:** FAIL → implement → `npm test`, `npm run test:worker`, `npm run test:e2e:portal`, `npm run test:e2e` PASS.
- [ ] **Step 5: Commit** `feat(marketing): consent at sign-up, client opt-out and one-click unsubscribe`.

### Task 12: Lead email

**Files:**
- Create: `worker/lib/leadEmail.ts`, `src/islands/AdminLeadEmailDialog.ts`, `tests/worker/lead-email.test.ts`, `tests/portal/admin-lead-email.spec.ts`
- Modify: `worker/routes/adminScans.ts` (`GET /api/admin/leads/:userId/email` → prefilled draft; `POST /api/admin/leads/:userId/email`), `worker/lib/emails.ts` (export `layout`, `p`, `small` for the lead email, add an unsubscribe footer block used only by marketing email), `src/islands/AdminScans.ts` (Task 13 reuses the dialog on the client page)

**Interfaces:**
- Consumes: Task 1 `currentSettings().marketing`, `TEMPLATE_VARS`; Task 11 `loadMarketing`, `unsubscribeUrl`, `MailMessage.from/replyTo/headers`.
- Produces: `fillTemplate(text: string, vars: Record<string,string>): string` (pure, in `src/lib/settings.ts`, used by Settings preview too); draft vars from the account: `firstName` (first word of `users.name`, else empty and the template's greeting line falls back to "Hi,"), `workflow` (name of the workflow with the most hotspots), `hotspots` (its count), `savingPerMonth` (the estimate the report shows for it, formatted in the account's billing currency else USD), `size`, `price` (current settings price for that size and currency); `POST` body `{ subject, text, confirmRepeat?: true }` → re-checks `marketingEligible` (403 `not_eligible` if not), 409 `sent_recently` with `lastSentAt` when `marketing_last_sent_at` is within 24 h and no `confirmRepeat`, else sends one email: from `"{senderName} <{senderEmail}>"`, reply-to `ADMIN_EMAILS` first address, plain text plus a minimal HTML (`layout` + paragraphs), footer "You get this because …" + unsubscribe link (copy file), headers `List-Unsubscribe: <https://…/api/marketing/unsubscribe?u=…&t=…>, <mailto:…?subject=unsubscribe>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`; sets `marketing_last_sent_at`; sent directly through the Mailer (not the email job: the admin needs the result now; a Mailer error → 502 `send_failed`, nothing recorded).
- Dialog: To (read only), Subject, Text, a note "An unsubscribe link is added at the end", Send; on `sent_recently` asks "You emailed them on <date>. Send again?" and resends with `confirmRepeat`.

- [ ] **Step 1: Failing tests:** worker: draft fills every variable; send to an opted-out lead → 403 and no mail; a second send within 24 h → 409 then succeeds with `confirmRepeat`; the sent message has the footer with a working unsubscribe URL (following it with a POST opts out), the two headers, the configured sender and reply-to; editing the template in settings changes the next draft. E2E: admin sends from the Scans row, the last-mail hook shows the subject and the unsubscribe line.
- [ ] **Step 2–4:** FAIL → implement → PASS (`npm run test:worker`, `npm run test:e2e:portal`).
- [ ] **Step 5: Commit** `feat(admin): lead email from the back office`.

### Task 13: Clients

**Files:**
- Create: `worker/routes/adminClients.ts` (in `adminCore`), `src/islands/AdminClients.ts`, `src/islands/AdminClient.ts`, `tests/worker/admin-clients.test.ts`, `tests/portal/admin-clients.spec.ts`
- Modify: `src/pages/admin/clients.astro`, `src/pages/admin/client.astro`, `src/lib/adminApi.ts`, `src/lib/adminView.ts`, `src/styles/admin.css`

**Interfaces:**
- Produces:
  - `GET /api/admin/clients?filter=clients|all&q=&before=` → `{ rows: { userId; email; name; company; createdAt; lastSeenAt; paidOrders; paidTotals: Record<currency, minor>; marketing: MarketingState }[], next }`, 50 per page; `clients` = at least one paid order; `q` matches email or company or billing name, case-insensitive.
  - `GET /api/admin/clients/:userId` → `{ user: {…, createdAt, lastSeenAt, adminNote}, signIn: { providers: string[], emailCode: boolean }, billing: BillingRow | null (kind, name, VAT and VIES state, city, country), n8n: { baseUrl, connectedAt, lastSyncAt } | null, spend: { monthlyMinor, provider, checkedAt? } | null (latest order with spend proof), totals: { paid: Record<currency,minor>, refunded: Record<currency,minor> }, holdedContacts: string[] (W6), marketing: { state, consentAt, consentVersion, optedOutAt, lastSentAt }, orders: [...], workflows: [...], invoices: [{ number, date, status, totalMinor, currency, orderId }], creditNotes: [{ number, refundId, amountMinor, at }], quotes: [...] }`; PDF links reuse the owner invoice/credit-note download through new admin routes `GET /api/admin/invoices/:orderId.pdf` and `GET /api/admin/credit-notes/:refundId.pdf` (Holded `pdf`).
  - `PATCH /api/admin/clients/:userId` `{ note ≤ 2000 }` → `users.admin_note`; publishAdmin `client`.
- Pages per board: list (Clients / All, search), client page sections Contact, Sign-in (methods and last seen), Billing, n8n, Model spend for the guarantee, Paid, Refunded, Notes (editable), Open in Holded (one link per contact: `https://app.holded.com/contacts/<id>`), Marketing state, and tabs Orders (link to `/admin?order=`), Scans, Invoices, Quotes ("New quote" prefilled with the email). "Emails sent" is not built (Ros). "Email" button as in Task 12 when eligible.

- [ ] **Step 1: Failing tests:** worker: totals per currency exclude failed refunds; two Holded contacts both listed; a deleted workflow's order still listed; search by company; note PATCH emits `client`; non-admin 404. E2E: open a client from Scans, edit the note (persists after reload), invoice PDF downloads, "Open in Holded" link has the contact id.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(admin): clients list and client page`.

### Task 14: Settings page

**Files:**
- Create: `src/islands/AdminSettings.ts`, `tests/portal/admin-settings.spec.ts`
- Modify: `src/pages/admin/settings.astro`, `src/lib/adminApi.ts`, `src/styles/admin.css`

**Interfaces:**
- Consumes: `GET/PUT /api/admin/settings`, `POST /api/admin/settings/deploy`, `validateSettings` (client-side pre-check with the same messages), `fillTemplate` (preview), `deliveryText`.
- Produces: page per board minus "Volume discount": Prices by size (USD/EUR/GBP × S/M/L, empty EUR/GBP = not offered), Size limits (AI nodes S/M/L, workflows), Delivery (working days min–max per size), Guarantee (days, minimum monthly spend S/M/L, empty = no guarantee on that size), Input limits (past inputs min–max, MB per file), Emails (sender name and address, lead template subject and text with the variable list and a preview using example values labelled "Example"). Above the form: "Version N · saved <date> by <email>" and the site status from `deploy` ("Site update started <time>" with a link to the runs page, or the error with "Try again"). A notice when the change touches the Terms ("This changes the Terms. New orders accept the new version.") computed with `termsChanged`. Discard resets; Save → PUT; field errors under each field; the page reloads on `admin` `settings` events (another tab's save) only when the form has no unsaved edits, else shows "Settings changed in another tab" with Reload.

- [ ] **Step 1: Failing tests (e2e):** change S USD price → Save → `GET /api/settings` shows it, the GitHub stub recorded one dispatch, the page shows "Site update started"; GitHub stub failing → error and Try again dispatches again (Review Focus 4); invalid value → field error, nothing saved; changing guarantee days shows the Terms notice; a new order quote after the save uses the new price; idle page sends no requests.
- [ ] **Step 2–4:** FAIL → implement → PASS (`npm run test:e2e:portal`).
- [ ] **Step 5: Commit** `feat(admin): settings page`.

### Task 15: Documentation, launch steps and final checks

**Files:**
- Modify: `CLAUDE.md` (back office section: `/admin`, settings flow, `src/lib/settings.ts` is the only reader of `src/config/pricing.ts`, marketing consent rules, new env names, the settings-only deploy path), `docs/launch.md` (Task 5 subsection checked; launch checks: `GITHUB_DEPLOY_TOKEN` set and one Save rebuilds the site; one-click unsubscribe tested from a real mailbox; the privacy and Terms text of plan 4 approved by Ros), `docs/data-catalogue.md` (final check that every Task 1 column is listed), the plan 4 rulings doc `docs/plans/2026-12-14-site-v2-plan-4-rulings.md` (written by the controller from the ledger at the end; not an implementer task)
- Test: full suite

- [ ] **Step 1:** Run `npm test`, `npm run test:worker`, `npm run test:pg` (when available), `npm run test:e2e`, `npm run test:e2e:portal`, `node --test tests/deployment.test.mjs`, `npm run build`, `npm run build:api`, `npm run prelaunch` — all PASS; prelaunch lists only the known placeholders.
- [ ] **Step 2: Commit** `docs: plan 4 back office in CLAUDE.md, launch steps and data catalogue`.

## Execution order and models

Order: 1, 2, 3, 4, 5, 6, 7, 11, 8, 9, 10, 12, 13, 14, 15 (Task 11 before 10 so Scans can show consent state directly; Task 7 before every screen). Models: strongest for 2, 3, 5, 11; standard for 1, 4, 6, 7, 8, 9, 10, 12, 13, 14; cheap for 15.
