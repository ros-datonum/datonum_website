# Datonum site v2, plan 2b: the account API on the VPS with Postgres, and data capture — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The plan-2 account API runs as a Docker container on Ros's VPS with its own Postgres, no paid Cloudflare plan, and every scan feeds the data catalogue (classes A–E) from day one.

**Architecture:** The Hono app in `worker/` keeps its routes and behaviour; the platform changes underneath it. A Node entry (`@hono/node-server`) builds `Env` from a Postgres adapter with the same small interface the routes already use (`prepare/bind/first/all/run/batch`) and a file adapter over a data directory. nginx in the site container proxies `/api/*` (except `/api/geo`) to `datonum-api` over a private Docker network; Postgres (`datonum-db`) sits on the same private network only. A shared feature extractor (`src/lib/scanner/features.ts`) runs in the browser for anonymous scans and in the API for saved workflows, and the API writes `scan_facts` and `funnel_events`.

**Tech Stack:** Node 22, Hono 5 + `@hono/node-server`, Postgres 17 (`postgres` driver), PGlite for fast tests, `croner`, Vitest (node), Playwright, Docker Compose, nginx.

**Spec:**
- Ros's decisions (10–11 Dec 2026): API on the VPS, no Workers Paid; Postgres; build a data moat — workflow structure, prompt structure and approach, business processes, similar workflows per scenario, prompt quality and its effect on the workflow and price; no opt-out toggle in the profile; content for posts and the blog.
- `docs/data-catalogue.md` — what is collected, privacy classes, usage rules (binding).
- Plan 2 and its rulings: `docs/plans/2026-12-09-site-v2-plan-2-accounts-and-portal.md`, `docs/plans/2026-12-09-site-v2-plan-2-rulings.md` — route behaviour stays as built.
- `PRODUCT.md`, `CLAUDE.md`, `docs/launch.md`, `src/content/legal/*`.

## Rulings made for this plan (Ros to confirm or overrule before execution)

| # | Ruling | Why | Cost if wrong |
|---|---|---|---|
| V1 | Postgres 17 in its own container `datonum-db`, not shared with n8n, LiteLLM or Umami | Analytics needs a database other tools can query; isolation from other services' upgrades and failures | One more container (~100–200 MB RAM) |
| V2 | One consolidated Postgres schema (`worker/db/pg/0001_init.sql`) replaces SQLite migrations 0001–0004 | Nothing is in production yet; a clean schema in the right dialect beats a translated history | None |
| V3 | Postgres adapter keeps the route-facing interface (`prepare(sql).bind().first/all/run`, `batch` = one transaction); SQL in routes is ported to Postgres syntax (`$n` placeholders by the adapter, `on conflict do nothing`, `returning id`) | Route logic and tests stay recognisable; reviews can diff behaviour | Some SQL edits in every route |
| V4 | Rate-limit reservations take `pg_advisory_xact_lock` on the key inside their transaction | Under Postgres READ COMMITTED a conditional insert alone can let two parallel requests through; SQLite serialised writes for us | A burst test against real Postgres guards it |
| V5 | Worker tests run on PGlite (in-process Postgres); the concurrency tests run against a real Postgres (`TEST_DATABASE_URL`, a local server in this workspace, a service container in CI) | PGlite is single-connection, so it can't prove the locks | CI needs a Postgres service (Ros's `.github` step) |
| V6 | Files (sanitized workflows) on the Docker volume behind the existing file interface | "Everything on the VPS" | Disk use; backups must include the volume |
| V7 | nginx proxies `/api/*` to `datonum-api:8787` on `datonum_internal`; `/api/geo` stays in nginx; the API rebuilds the public URL from `Host` + `X-Forwarded-Proto` and reads `CF-Connecting-IP`, `CF-IPCountry`, `CF-IPCity` set by nginx | No change to the shared Caddy; `sameOrigin()` keeps working behind the proxy | Header spoofing if the origin is reachable without Cloudflare — launch step locks Caddy to Cloudflare IPs |
| V8 | Anonymous scans send class-A features computed in the browser (no text); the scan note changes to "Only numbers about the workflow and its prompts leave your browser, never the text." | Moat data from every scan while keeping the free scan's trust promise | If Ros wants text from anonymous scans, the promise must go |
| V9 | No opt-out toggle; the privacy notice gives the purpose and "write to us to object"; an objection is handled by hand (unlink B, delete C, set `analytics_objected` on the user) | Ros's decision; GDPR still requires a way to object under legitimate interest | Manual work per objection (expected rare) |
| V10 | `POST /api/scans/anonymous` gets a per-network rate limit (30 per 10 minutes) using the same reservation | Moat data must not be polluted by scripts | Heavy legitimate users hit 429 on bursts |
| V11 | Retention cron, a daily `pg_dump` (7 kept, in the backup volume) run in the API container with `croner` | One place for jobs | Server backup to R2 must include the backup volume |
| V12 | Remove the Workers deploy (wrangler, `@cloudflare/*`, `deploy:preview`, `deploy:api`, `db:migrate:remote`, ASSETS fallback) | One platform | Restoring it means git history |
| V13 | Plan-2 parked items: conditional file-key update with cleanup (Task 1), `loadUser()` on first file pick (Task 8) | Same code | — |

## Global Constraints

- Branch `site-v2-accounts`. Never push to `main`. Ros merges.
- No secrets in Git. On the VPS only: `.env.api` (`DATABASE_URL`, `BREVO_API_KEY`, `CODE_PEPPER`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`) and `.env.db` (`POSTGRES_PASSWORD`). Examples in the repo hold names only.
- `TEST_HOOKS` and `BREVO_API_KEY=test` only in test and local-dev commands.
- Do not edit `.github/` or the existing `Dockerfile`. New `Dockerfile.api` allowed. Steps Ros must make in `.github/` go into `docs/launch.md` as exact snippets.
- Route behaviour is unchanged: the existing worker tests are the contract; only harness and SQL dialect change, not assertions (except where a test asserted SQLite-specific internals — list each such change in the report).
- Data capture follows `docs/data-catalogue.md` exactly: nothing outside it is collected; class-A payloads carry only numbers, booleans and allowlisted enums; no free text, URLs, names or ids except the peppered hashes it lists.
- Containers: Node 22 and Postgres 17, non-root, no published ports, healthchecks, `restart: unless-stopped`, logs capped at 2 × 1 MB; API root filesystem read-only except `/data` and a tmpfs `/tmp`.
- The site serves pages when the API or the database is down; `/api/*` then answers a JSON 503.
- Copy is US English, company voice, through the humanizer; legal changes keep the pages' formats.

## Review Focus

1. Parallel code requests against real Postgres respect every limit (1/30 s, 5/h, 10/day per address, 20/h per network). → Task 1 test `bursts on postgres`.
2. A same-origin POST behind nginx (plain HTTP to Node, `X-Forwarded-Proto: https`) passes, a cross-site one is refused, cookies stay `__Host-`/`Secure`. → Task 3 test `same-origin behind proxy`.
3. Nothing in a class-A payload can carry text: a crafted anonymous POST with a string in a numeric field, an unknown model name, a node name, a URL or an extra key is rejected and nothing is stored. → Task 4 test `class A rejects text`.
4. Prompt features computed in the browser and in the API agree for the same workflow, and the browser sends no prompt text (e2e records every request body). → Task 2 and Task 4.
5. Account deletion or an objection leaves class-A facts without `user_id`, deletes class-C text, and leaves no file under the user's prefix. → Task 4 test.

---

## File structure

```
src/lib/scanner/features.ts     workflow + prompt + outcome features (classes A, C-derived), versioned
worker/db/pg/0001_init.sql      consolidated Postgres schema incl. scan_facts, funnel_events
worker/platform/pg.ts           Postgres adapter (route-facing interface, $n placeholders, transactions)
worker/platform/files.ts        file adapter over DATA_DIR/files (safe keys, atomic writes)
worker/platform/migrate.ts      apply worker/db/pg/*.sql once, record in _migrations
worker/platform/backup.ts       daily pg_dump, keep 7
worker/platform/request.ts      public URL and client hints from proxy headers
worker/lib/facts.ts             validate and write scan_facts / funnel_events
worker/server.ts                Node entry: env check, adapters, migrations, cron, server, shutdown
Dockerfile.api, .env.api.example, .env.db.example
docker-compose.yml              + datonum-api, datonum-db, datonum_internal, volumes
nginx.conf                      + /api/ proxy
deploy/github-deploy.sh         roll out / roll back db-safe, api, site
tests/worker/env.ts             PGlite + temp files + call() helper
```

---

### Task 1: Postgres schema, adapter and atomic limits

**Files:** Create `worker/db/pg/0001_init.sql`, `worker/platform/pg.ts`, `worker/platform/migrate.ts`, `worker/platform/files.ts`, `tests/worker/platform.test.ts`, `tests/worker/pg-concurrency.test.ts`; Modify every SQL statement in `worker/` to Postgres syntax, `worker/env.ts` (own `Db`/`Files` interfaces), `worker/lib/codes.ts` (V4), `worker/routes/workflows.ts` (V13 conditional update); Delete `worker/db/migrations/`, `worker/db/schema.ts`.

**Interfaces:**
- `openPg(url | PGlite): Db` — `prepare(sql)` with `?`/`?n` placeholders mapped to `$n`; `.bind(...).first<T>(col?)`, `.all<T>()`, `.run() → { meta: { changes } }`; `batch(stmts)` in one transaction; `tx(fn)` for multi-step work.
- Schema: the plan-2 tables (users, sessions, identities, pending_identities, email_codes, rate_events with `bigserial id`, workflows, anon_scans dropped in favour of `scan_facts`) plus `scan_facts(id, created_at, source, features_v, scanner_v, prices_v, content_hash, instance_hash, user_id null, workflow_id null, country, facts jsonb)` and `funnel_events(id, at, user_id null, workflow_id null, order_id null, kind, props jsonb)`, indexes for every query the routes and cron run.
- `openFiles(root)` as before (safe keys, atomic writes, paginated list).

- [ ] **Step 1:** Tests: schema applies on PGlite and real Postgres; every route-level worker test passes unchanged on PGlite; **`bursts on postgres`** (real Postgres): 10 parallel code requests for one address → one 202; 30 from one network → 20; refunds never delete another request's event; `batch` all-or-nothing; file keys `../`, absolute, encoded separators, NUL refused; V13 replace race deletes the new file and returns 409 `conflict`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(api): Postgres schema and adapter, atomic limits`.

### Task 2: Feature extraction (shared browser/API)

**Files:** Create `src/lib/scanner/features.ts`, `tests/unit/features.test.ts`, fixtures as needed under `tests/fixtures/`.

**Interfaces:**
- `FEATURES_V = 1`; `extractFeatures(wf: N8nWorkflow, scan: ScanResult, ctx: { pricesV: string; scannerV: string }): ClassAFacts` — catalogue sections A, B and C; `classAFactsSchema` (a hand-written validator, no new dependency) used by the browser before sending and by the API on receipt.
- `promptFeatures(text: string): PromptFeatures` — catalogue section B (chars, est tokens, static share, variables, sections, role/task/constraints/examples/output-format/JSON-schema/reasoning flags, language guess from a small stop-word list).
- Model ids and node types map to allowlisted enums (`prices.ts` models, `n8n-nodes-base.*`/`@n8n/*` types, else `other`/`community`).

- [ ] **Step 1:** Tests on demo-1/2/3 before/after, `ai-with-secrets`, a RAG fixture and a community-node fixture: expected counts, trigger kind and interval, agent tools and memory window, prompt static share and flags; the output JSON contains no string outside the enums (walk every value); a prompt containing an email, a URL and a company name yields features only; same input → same output in Node and in the browser bundle (Playwright evaluates the built module).
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(scan): versioned workflow and prompt features`.

### Task 3: Node server behind nginx

**Files:** Create `worker/server.ts`, `worker/platform/request.ts`, `worker/platform/backup.ts`, `tests/worker/server.test.ts`; Modify `worker/index.ts` (export app and jobs; drop Workers default export and ASSETS fallback), `worker/lib/session.ts`, `worker/routes/geo.ts`.

**Interfaces:**
- `publicRequest(req)` (`https://${host}` when `X-Forwarded-Proto: https`), `clientHints(req) → { ip, country, city }`.
- `startServer({ port, dataDir, env })`: env check (missing `DATABASE_URL`, `CODE_PEPPER`, `SITE_URL`, `MAIL_FROM` → exit naming the variable only), migrations, `runRetention` at `17 3 * * *` UTC, `pg_dump` at `47 3 * * *` UTC keeping 7 in `/data/backups`, graceful SIGTERM.

- [ ] **Step 1:** Tests: **`same-origin behind proxy`**; place label from `CF-IPCity`/`CF-IPCountry`; geo from `CF-IPCountry`; env check; backup file written and pruned to 7 (pg_dump stubbed in unit tests, real in the Docker check); cron strings; SIGTERM closes the pool.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(api): Node server behind nginx`.

### Task 4: Data capture

**Files:** Create `worker/lib/facts.ts`, `tests/worker/facts.test.ts`; Modify `worker/routes/scans.ts`, `worker/routes/workflows.ts`, `worker/lib/accounts.ts`, `worker/cron.ts`, `src/islands/ScanBlock.ts`, `src/islands/Portal.ts`, `src/islands/Report.ts`, `src/lib/api.ts`, `tests/e2e/scan.spec.ts`, `tests/portal/*.spec.ts`.

**Interfaces:**
- `POST /api/scans/anonymous { facts: ClassAFacts[] }` (≤50 items, ≤256 KB, V10 limit) → 204; validated by `classAFactsSchema`; stored as `scan_facts` with `source='anonymous'`, `country` from `CF-IPCountry`, no user id.
- Saved workflows (`POST /api/workflows`, rescan) write `scan_facts` with `source` `upload`/`n8n`, `user_id`, `workflow_id`, recomputed in the API from the stored sanitized workflow.
- `funnel_events` kinds in plan 2: `scan_done`, `code_requested`, `code_confirmed`, `provider_signed_in`, `report_opened`, `dollars_used`, `use_case_set` — written by the existing routes or a small `POST /api/events { kind, workflowId? }` allowlisted to client-side kinds (`report_opened`, `dollars_used`).
- `PATCH /api/workflows/:id { useCase }` with the catalogue's enum ("What does this workflow do?" on the report page).
> **Superseded 11 Dec 2026:** the use-case question (`PATCH /api/workflows/:id { useCase }`, `use_case_set`, the report-page control) was removed in `edd61ac`; Datonum classifies workflows itself (data catalogue D, plan 5).

- Deletion and objection: `deleteAccount` sets `user_id`/`workflow_id` to null on `scan_facts` and `funnel_events` before deleting the user; `users.analytics_objected` stops new class-B/C writes for that account (set by hand, see launch doc).

- [ ] **Step 1:** Tests: **`class A rejects text`** (string in a numeric field, unknown model, node name, URL, extra key, oversize → 400, nothing stored); anonymous facts stored with country and without user; saved workflow facts match `extractFeatures` of the stored copy; the scan block sends facts once per result and no request body contains prompt text or node names (e2e captures bodies); use-case choice saved and appears as an event; deletion unlinks facts and events; objected account writes no new facts but the scan still works.
- [ ] **Step 2–4:** FAIL → implement → PASS (new report-page control per the existing design system; copy through the humanizer).
- [ ] **Step 5:** Commit `feat(data): capture scan facts and funnel events`.

### Task 5: Test harness on Node, remove Workers tooling

**Files:** Create `tests/worker/env.ts`; Modify `vitest.worker.config.ts`, `tests/worker/*.test.ts` (imports/setup only), `playwright.portal.config.ts` (start `worker/server.ts` with `STATIC_DIR=dist`, PGlite or a local Postgres, `TEST_HOOKS=1`, `BREVO_API_KEY=test`, temp `DATA_DIR`), `package.json`, tsconfigs; Delete `wrangler.jsonc` and the Workers packages and scripts (V12).

- [ ] **Step 1:** Harness ported; `npm test` (PGlite), `npm run test:pg` (real Postgres via `TEST_DATABASE_URL`), `npm run test:e2e:portal`, `npm run build`, worker tsc pass; `grep -ri "cloudflare\|wrangler" package.json worker tests` finds nothing but comments about Cloudflare headers.
- [ ] **Step 2:** Commit `test(api): Node harness; remove Workers tooling`.

### Task 6: Containers, compose and nginx

**Files:** Create `Dockerfile.api`, `.env.api.example`, `.env.db.example`; Modify `docker-compose.yml`, `nginx.conf`, `.gitignore`, `tests/deployment.test.mjs`.

- `datonum-db`: `postgres:17-alpine`, `env_file: .env.db`, volume `datonum-db-data`, network `datonum_internal` only, healthcheck `pg_isready`, log caps.
- `datonum-api`: build `Dockerfile.api` (Node 22 slim, `postgresql-client` for `pg_dump`, non-root), `env_file: .env.api`, `depends_on: datonum-db (healthy)`, volume `datonum-api-data:/data`, `datonum_internal` only, healthcheck `/api/health`, read-only root + tmpfs `/tmp`.
- `datonum-website` joins `datonum_internal` as well.
- nginx `/api/` block: variable upstream with resolver `127.0.0.11` (starts without the API), `client_max_body_size 9m`, headers (`Host`, `X-Forwarded-Proto https`, `CF-Connecting-IP`, `CF-IPCountry`, `CF-IPCity`), JSON 503 on 502/503/504; `location = /api/geo` unchanged and first.

- [ ] **Step 1:** Deployment tests for all of the above; `.env.*` ignored; examples hold names only.
- [ ] **Step 2:** Local Docker check when Docker is available: `docker compose up -d --build`; `/api/health` through the site → `{"ok":true,"db":true}`; stop `datonum-api` → `/` 200, `/api/health` JSON 503; stop `datonum-db` → `/api/health` 503 `db:false`. Otherwise note it in the report.
- [ ] **Step 3:** Commit `feat(deploy): API and Postgres containers behind nginx`.

### Task 7: Deploy script and rollback

**Files:** Modify `deploy/github-deploy.sh`, `deploy/verify-site.mjs`, `deploy/README.md`, `deploy/github-actions.md`, `tests/deployment.test.mjs`.

- [ ] **Step 1:** Tests: the script starts `datonum-db` if needed (never recreates or removes its volume), takes a `pg_dump` before migrating, builds and starts `datonum-api`, waits for health, then rolls out the site; a failed API health re-tags the previous API image and restarts it (migrations are additive, so the old image runs on the new schema); `verify-site.mjs` checks `/api/health`.
- [ ] **Step 2–4:** FAIL → implement → PASS (`bash -n` clean).
- [ ] **Step 5:** Commit `feat(deploy): roll out and roll back API and database safely`.

### Task 8: Legal, copy, docs

**Files:** Modify `src/content/legal/privacy.md`, `src/content/legal/dpa.md`, `src/content/legal/terms.md`, FAQ and Safety components, `src/pages/llms.txt.ts`, `src/islands/ScanBlock.ts` (scan note V8; V13 `loadUser()` on first file pick), `docs/launch.md`, `CLAUDE.md`, `tests/unit/launch-guard.test.ts` if new promises appear; Update the design-canvas `PRODUCT.md` content rule (controller does this, not the implementer).

- [ ] **Step 1:** Privacy: processors (Hetzner Online GmbH, Germany, servers in the EU — hosting, database, files; Cloudflare — network and security in front of the site); new purposes from the catalogue (service improvement, benchmarks, publishing aggregated findings) under legitimate interest; what anonymous scans send (numbers about the workflow and its prompts, never text); class-C text use after redaction; right to object by email (V9); retention per class. Terms and DPA: Datonum may create and use de-identified and aggregated data from the service. FAQ/Safety/llms.txt/scan note match. All through the humanizer.
- [ ] **Step 2:** `docs/launch.md` "Accounts on the VPS": `.env.api`/`.env.db` creation (`openssl rand -base64 32` for `CODE_PEPPER` and the DB password), first `docker compose up`, Brevo DNS, Google/Microsoft OAuth apps (`xms_edov`), Cloudflare "Add visitor location headers" and rate-limit rules, Caddy limited to Cloudflare IPs, server backup to R2 includes `datonum-db-data`, `datonum-api-data`, the `/data/backups` dumps; `.github` snippets for Ros (Postgres service + `npm test` + `npm run test:pg`, build `Dockerfile.api`); how to handle an objection (SQL to unlink and delete); merge only when `/api/health` returns `{"ok":true,"db":true}`.
- [ ] **Step 3:** `CLAUDE.md`: stack, tests, privacy promise, data catalogue pointer and content rule.
- [ ] **Step 4:** Run everything: `npm test`, `npm run test:pg`, `npm run build`, `npm run test:e2e`, `npm run test:e2e:portal`, `node --test tests/deployment.test.mjs`, `npm run prelaunch` (only LEGAL_PUBLISHED and plan-3 phrases).
- [ ] **Step 5:** Commit `docs: API on the VPS, data use in the legal pages`.
