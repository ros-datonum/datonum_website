# Datonum site v2, plan 2b: move the account API from Cloudflare Workers to the VPS — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The plan-2 account API (sign-in, scans, workflows, portal, retention) runs as a Docker container on Ros's VPS next to the nginx site, with SQLite and files on a Docker volume, so no paid Cloudflare plan is needed.

**Architecture:** The Hono app in `worker/` stays as it is; only the platform changes. A Node entry (`@hono/node-server`) builds the same `Env` from small adapters: a D1-compatible wrapper over `better-sqlite3` and an R2-compatible wrapper over a data directory. nginx in the existing site container proxies `/api/*` (except `/api/geo`, which nginx keeps answering) to the `datonum-api` container over a private Docker network; the API is never published to Caddy or the host. Migrations run at API start; the retention job and a daily SQLite backup run in-process.

**Tech Stack:** Node 22, Hono 5 + `@hono/node-server`, `better-sqlite3`, `croner`, Vitest (node environment), Playwright, Docker Compose, nginx.

**Spec:**
- Ros's decision (10 Dec 2026): "переносимо на VPS, не хочу ще однієї підписки" — everything on the VPS, no Workers Paid.
- Plan 2: `docs/plans/2026-12-09-site-v2-plan-2-accounts-and-portal.md` and its rulings `docs/plans/2026-12-09-site-v2-plan-2-rulings.md` — all behaviour stays as built; this plan changes the platform only.
- `PRODUCT.md`, `CLAUDE.md`, `docs/launch.md`, the legal pages in `src/content/legal/`.

## Rulings made for this plan (Ros to confirm or overrule before execution)

| # | Ruling | Why | Cost if wrong |
|---|---|---|---|
| V1 | `better-sqlite3` behind a D1-shaped adapter (`prepare/bind/first/all/run/batch`, `meta.changes`, `meta.last_row_id`) | Every query in `worker/` is D1 API over SQLite SQL; the adapter keeps route code and the hand-written migrations unchanged | A native module in the image; prebuilt binaries exist for node:22 slim |
| V2 | Files on the Docker volume behind an R2-shaped adapter (`put/get/delete/list` with prefix, cursor, limit) | "Everything on the VPS"; route code keeps `env.FILES` | Disk use on the VPS; backups must include the volume |
| V3 | nginx proxies `/api/*` to `datonum-api:8787` on a private network `datonum_internal`; `/api/geo` stays in nginx | No change to the shared Caddy (ai_stack_infra); the API is never reachable from outside | One more hop; nginx config grows |
| V4 | The API trusts `X-Forwarded-Proto`, `Host`, `CF-Connecting-IP`, `CF-IPCountry` and `CF-IPCity` only as set by nginx, and rebuilds the request URL as `https://<host>` from them | `sameOrigin()` compares `Origin` with the request's own origin; behind nginx the raw URL is `http://datonum-api:8787` | If the VPS origin is reachable without Cloudflare, the IP header can be spoofed — launch step: Caddy accepts datonum.com only from Cloudflare IPs |
| V5 | Migrations are forward-only and additive; the API applies pending `worker/db/migrations/*.sql` at start inside a transaction and records them in `_migrations` | A rolled-back API image must still run on the newer schema | A destructive migration would need a manual plan |
| V6 | Retention cron (`17 3 * * *` UTC) and a daily SQLite backup (7 kept, in the volume) run in-process with `croner` | One container, no host cron | Ros's server backup to R2 must include the volume; launch step |
| V7 | Remove the Workers deploy (wrangler, `@cloudflare/*`, `deploy:preview`, `deploy:api`, `db:migrate:remote`, ASSETS fallback); keep `public/_redirects` only if the deployment tests need it | One platform, no dead config that misleads | Re-adding Workers later means restoring the config from git history |
| V8 | The plan-2 parked items go into Task 1 and Task 6 (conditional R2-key update with cleanup; `loadUser()` on first file pick) | They touch the same code | — |

## Global Constraints

- Branch `site-v2-accounts` (plan 2 is not merged yet). Never push to `main`. Ros merges; nothing merges without his say-so.
- No secrets in Git. Secrets live only in `.env.api` on the VPS (not in the repo, `.gitignore`d): `BREVO_API_KEY`, `CODE_PEPPER`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`. Non-secret settings (`SITE_URL`, `MAIL_FROM`, `DATA_DIR`, `PORT`) may sit in `docker-compose.yml`.
- `TEST_HOOKS` and `BREVO_API_KEY=test` exist only in test and local-dev commands, never in compose or `.env.api` examples.
- Do not edit `.github/` or the existing `Dockerfile` (CLAUDE.md). A new `Dockerfile.api` is allowed. Changes Ros must make in `.github/` are written into `docs/launch.md` as exact steps.
- Behaviour of every `/api/*` route is unchanged: the existing worker tests are the contract and keep their assertions; only harness imports and setup change.
- The API container: Node 22, non-root user, read-only root filesystem except the data volume, no published port, healthcheck on `/api/health`, `restart: unless-stopped`, logs capped like the site container (2 × 1 MB).
- The site container must start and serve pages when the API container is down (only `/api/*` fails, with a JSON 503 from nginx).
- Data survives redeploys and rollbacks: SQLite and files live on the named volume `datonum-api-data`.
- `npm test`, `npm run build`, `npm run test:e2e`, `npm run test:e2e:portal`, `node --test tests/deployment.test.mjs` stay green.

## Review Focus

1. Origin and scheme behind the proxy: a same-origin POST from `https://datonum.com` passes, a cross-site one is refused, and session cookies keep `Secure`/`__Host-` — with the request arriving at Node as plain HTTP from nginx. → Task 2 test `same-origin behind proxy`.
2. File keys can't escape the data directory (`../`, absolute paths, encoded separators, NUL). → Task 1 tests.
3. SQLite under concurrent requests: WAL mode, `busy_timeout`, `batch()` atomic (all or nothing), the rate-limit reservation still atomic with parallel requests. → Task 1 and Task 3 (the plan-2 burst tests must pass on SQLite).
4. nginx starts and serves the site while `datonum-api` is down or not yet resolvable; `/api/*` returns a JSON 503, not HTML. → Task 4 deployment tests.
5. A deploy that adds a migration and then rolls the API image back leaves a working API and no data loss. → Task 5 test of the deploy script logic and launch step.

---

## File structure

```
worker/
  platform/sqlite.ts     D1-shaped adapter over better-sqlite3 (WAL, busy_timeout)
  platform/files.ts      R2-shaped adapter over DATA_DIR/files (safe keys)
  platform/migrate.ts    apply worker/db/migrations/*.sql in order, record in _migrations
  platform/backup.ts     daily SQLite online backup, keep 7
  platform/request.ts    rebuild public URL and client hints from proxy headers
  server.ts              Node entry: env, adapters, migrations, cron, @hono/node-server, shutdown
Dockerfile.api           multi-stage build of the API image
docker-compose.yml       + datonum-api service, datonum_internal network, datonum-api-data volume
nginx.conf               + /api/ proxy (geo stays)
deploy/github-deploy.sh  build/roll out/roll back both services
vitest.worker.config.ts  node environment; test env from tests/worker/env.ts
tests/worker/env.ts      in-memory SQLite + temp-dir files + test vars, `app.request` helper
```

---

### Task 1: Storage adapters (SQLite and files)

**Files:** Create `worker/platform/sqlite.ts`, `worker/platform/files.ts`, `worker/platform/migrate.ts`, `tests/worker/platform.test.ts`; Modify `worker/env.ts` (types no longer from `@cloudflare/workers-types`: own `Db` and `Files` interfaces covering exactly the methods the code uses), `worker/routes/workflows.ts` (V8: conditional R2-key update).

**Interfaces:**
- `openDb(path: string): Db` — `Db.prepare(sql).bind(...v).first<T>(col?) / all<T>() / run()` with `{ results, meta: { changes, last_row_id } }`; `Db.batch(stmts)` runs in one `BEGIN IMMEDIATE … COMMIT` transaction and returns per-statement results; PRAGMAs `journal_mode=WAL`, `busy_timeout=5000`, `foreign_keys=ON`.
- `openFiles(root: string): Files` — `put(key, body: string | ArrayBuffer | Uint8Array, opts?)`, `get(key) → { text(), arrayBuffer(), size } | null`, `delete(key | key[])`, `list({ prefix, cursor, limit }) → { objects: { key, size }[], truncated, cursor }`; keys map to files under `root` via a checked join; writes are atomic (temp file + rename).
- `applyMigrations(db: Db, dir: string): string[]` — names applied this run.

- [ ] **Step 1:** Tests: every SQL statement shape used in `worker/` works through the adapter (select with `first('col')`, insert returning `last_row_id`, update `changes`, `insert … select … where` reservation); `batch` rolls back entirely when one statement fails (UNIQUE); `foreign_keys` enforced; file keys `../x`, `/etc/passwd`, `a/../../b`, `a%2F..%2Fb`, `a\u0000b` are refused with an error and nothing is written outside root; `list` paginates 1,200 objects with cursor; `put` then crash-like partial write leaves no half file (temp + rename); migrations 0001–0004 apply once, a second run applies none; V8: a replace whose row vanished (or whose `r2_key` changed) between select and update deletes the new object and returns 409 `conflict` — tested through the route.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(api): SQLite and file storage adapters for the VPS`.

### Task 2: Node server entry and proxy-aware requests

**Files:** Create `worker/server.ts`, `worker/platform/request.ts`, `worker/platform/backup.ts`, `tests/worker/server.test.ts`; Modify `worker/index.ts` (export the Hono app and `runRetention`; drop the Workers default export and ASSETS fallback), `worker/lib/session.ts` and `worker/routes/geo.ts` (place and country from headers instead of `request.cf`).

**Interfaces:**
- `publicRequest(req: Request): Request` — new URL `https://${host}${path}` when `X-Forwarded-Proto` is `https`; `clientHints(req) → { ip, country, city }` from `CF-Connecting-IP`, `CF-IPCountry`, `CF-IPCity`.
- `startServer({ port, dataDir, env })` — opens adapters under `dataDir` (`db/datonum.sqlite`, `files/`, `backups/`), applies migrations, schedules `runRetention` at `17 3 * * *` UTC and `backupDb` at `47 3 * * *` UTC (keeps 7), serves the app, closes the DB on SIGTERM.
- Env validation at start: missing `CODE_PEPPER`, `SITE_URL` or `MAIL_FROM` → exit with a clear message (no secret values printed).

- [ ] **Step 1:** Tests: **`same-origin behind proxy`** — a POST to `http://datonum-api:8787/api/auth/code` with `Host: datonum.com`, `X-Forwarded-Proto: https`, `Origin: https://datonum.com` passes `sameOrigin`, and with `Origin: https://evil.example` gets 403; session `Set-Cookie` keeps `__Host-dn_session; Secure`; place label from `CF-IPCity`/`CF-IPCountry`; `/api/geo` reads `CF-IPCountry`; missing secrets → start fails with the variable name only; backup writes a readable copy and prunes to 7; scheduled jobs registered with the right cron strings; SIGTERM closes the DB.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(api): Node server entry behind nginx`.

### Task 3: Test harness on Node, remove Workers tooling

**Files:** Create `tests/worker/env.ts`; Modify `vitest.worker.config.ts`, every `tests/worker/*.test.ts` (imports and setup only), `playwright.portal.config.ts` (start `worker/server.ts` with `STATIC_DIR=dist`, `TEST_HOOKS=1`, `BREVO_API_KEY=test`, temp `DATA_DIR`), `worker/server.ts` (serve `STATIC_DIR` only when set, for e2e), `package.json`, `tsconfig` files; Delete `wrangler.jsonc`, `@cloudflare/vitest-plugin`, `@cloudflare/workers-types`, `wrangler`, scripts `deploy:preview`, `deploy:api`, `db:migrate:remote` (V7).

**Interfaces:**
- `makeEnv(overrides?) → Env` with in-memory SQLite (migrations applied) and a temp files root; `call(path, init?) → Promise<Response>` that runs `app.request(path, init, env)` with default proxy headers (`Host: datonum.com`, `X-Forwarded-Proto: https`, `CF-Connecting-IP`).

- [ ] **Step 1:** Port the harness; no assertion in any existing worker test changes (diff of `tests/worker/*.test.ts` touches only imports/setup — the reviewer checks this). Concurrency tests (code bursts, parallel verify) still pass on SQLite.
- [ ] **Step 2:** `npm test`, `npm run test:e2e:portal`, `npm run build`, `npx tsc -p worker/tsconfig.json` → all pass; `grep -r "cloudflare\|wrangler" package.json worker tests` returns nothing.
- [ ] **Step 3:** Commit `test(api): run the API tests on Node; remove Workers tooling`.

### Task 4: Container, compose and nginx

**Files:** Create `Dockerfile.api`, `.env.api.example` (variable names only, no values); Modify `docker-compose.yml`, `nginx.conf`, `.gitignore` (`.env.api`), `tests/deployment.test.mjs`.

**Interfaces:**
- `datonum-api` service: `build: { context: ., dockerfile: Dockerfile.api }`, `env_file: .env.api`, `environment: SITE_URL, MAIL_FROM, DATA_DIR=/data, PORT=8787`, volume `datonum-api-data:/data`, network `datonum_internal` only, `expose: ["8787"]`, healthcheck `wget -qO- http://127.0.0.1:8787/api/health`, `read_only: true` with `/data` writable and a tmpfs `/tmp`, user `node`, log caps.
- `datonum-website` joins `datonum_internal` too (keeps `ai_stack_public_proxy`).
- nginx: `location /api/ { … }` using a variable upstream with Docker's resolver `127.0.0.11` so nginx starts without the API; `client_max_body_size 9m`; `proxy_set_header Host $host; X-Forwarded-Proto https; CF-Connecting-IP $http_cf_connecting_ip; CF-IPCountry $http_cf_ipcountry; CF-IPCity $http_cf_ipcity`; `proxy_intercept_errors` → JSON 503 `{ "error": "unavailable" }` on 502/503/504; `location = /api/geo` unchanged and before `/api/`.

- [ ] **Step 1:** Deployment tests: compose has the service, network, volume, no published ports, healthcheck, log caps, env_file; nginx has the `/api/` block with the variable upstream, body size, headers and JSON 503; `/api/geo` precedes it; `.env.api` is ignored and the example has no values.
- [ ] **Step 2:** In CI-like local check: `docker compose build`, `docker compose up -d`, then `curl` through the site container: `GET /api/health` → 200 JSON, page `/` → 200 HTML; stop `datonum-api` → `/` still 200 and `/api/health` → JSON 503. Record commands and output in the report (skip with a clear note if Docker isn't available in the session).
- [ ] **Step 3:** Commit `feat(deploy): API container next to the site, proxied by nginx`.

### Task 5: Deploy script and rollback for both services

**Files:** Modify `deploy/github-deploy.sh`, `deploy/verify-site.mjs` (`/api/health` check after deploy), `deploy/README.md`, `deploy/github-actions.md`, `tests/deployment.test.mjs`.

- [ ] **Step 1:** Tests (shell logic via the existing deployment test patterns): the script builds `datonum-api` and `datonum-website` for the target commit, starts the API first and waits for its healthcheck, then the site; on a failed API healthcheck it re-tags and restarts the previous API image and leaves the site untouched; rollback tags exist for both; the API's data volume is never removed; `verify-site.mjs` fails when `/api/health` isn't 200 JSON.
- [ ] **Step 2–4:** FAIL → implement → PASS (`bash -n` clean).
- [ ] **Step 5:** Commit `feat(deploy): roll out and roll back the API with the site`.

### Task 6: Docs, legal and the remaining parked item

**Files:** Modify `docs/launch.md` (replace the Workers "Accounts" section), `CLAUDE.md`, `src/content/legal/privacy.md`, `src/content/legal/dpa.md`, `src/pages/llms.txt.ts` (only if it names Cloudflare storage), `src/islands/ScanBlock.ts` (V8: `loadUser()` on first file pick, not on connect), `tests/e2e/scan.spec.ts`.

- [ ] **Step 1:** Scan block: no `/api/auth/me` request on page load for a visitor who hasn't picked a file (e2e records requests); signed-in copy still appears once a file is picked.
- [ ] **Step 2:** Legal: hosting, database and file storage now "Hetzner Online GmbH, Germany (servers in the EU)"; Cloudflare stays as the network and security layer in front of the site; no D1/R2 mentions remain. Run changed lines through `anthropic-skills:humanizer`.
- [ ] **Step 3:** `docs/launch.md` "Accounts" on the VPS: create `.env.api` on the server from `.env.api.example` (generate `CODE_PEPPER` with `openssl rand -base64 32`); Brevo sender DNS; Google and Microsoft OAuth apps (redirect URIs, `xms_edov`); Cloudflare: "Add visitor location headers" managed transform on, rate-limit rules for `/api/auth/code` and `/api/scans/anonymous` where the plan allows; Caddy (ai_stack_infra) must accept datonum.com only from Cloudflare IPs or use Authenticated Origin Pulls (V4); the server backup to R2 must include the `datonum-api-data` volume (V6); `.github` steps for Ros: build `Dockerfile.api` in the check job and run `npm test` (exact YAML snippet); merge only when `curl -s https://datonum.com/api/health` returns `{"ok":true,"db":true}` after the first deploy.
- [ ] **Step 4:** `CLAUDE.md` Stack and tests sections describe the VPS API; no Workers/wrangler instructions remain.
- [ ] **Step 5:** Run `npm test`, `npm run build`, `npm run test:e2e`, `npm run test:e2e:portal`, `node --test tests/deployment.test.mjs`, `npm run prelaunch` (only LEGAL_PUBLISHED and the plan-3 phrases remain).
- [ ] **Step 6:** Commit `docs: account API on the VPS`.
