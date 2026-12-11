# Datonum site v2, plan 3 of 4: orders, payment, invoices, delivery and the n8n connection (VPS revision) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A signed-in client orders fixes for scanned workflows, pays by card through Stripe, gets a Holded invoice, sends past inputs, receives the fixed workflow, confirms it is live, sees the measured saving, and can claim the payback guarantee; agencies can connect n8n through its API instead of uploading files. The portal updates live without polling, and every step feeds the data catalogue (sections E and F).

**Architecture:** Builds on the plan-2b API: the Hono app in `worker/` run by the Node 22 server (`worker/server.ts`, bundled by `npm run build:api`), Postgres 17 through the adapter in `worker/platform/pg.ts`, files on the `/data` volume through `worker/platform/files.ts`, nginx in front proxying `/api/*`. New tables arrive in one additive migration, `worker/db/pg/0002_orders.sql`. Prices are computed only on the server from stored scans and `src/config/pricing.ts`, in minor units. Stripe Checkout (hosted) takes the payment; the return page confirms the session once server-side and a signature-verified webhook is the source of truth, both through one idempotent `markPaid`. Work that can fail on a third party (Holded, email, refunds) and every timed order action go through a `jobs` table; the single runner wakes on `pg_notify` after commit, on a one-shot timer set to the earliest due job, and at startup — no periodic sweep. Changes reach the browser over one Server-Sent Events stream per session (`GET /api/stream`) fed by an in-process event bus; the browser refetches a resource only when an event names it or after a reconnect. Holded issues the legal invoice and credit notes. The n8n connection fetches from the VPS through a guard that resolves DNS itself, refuses private addresses and pins the checked address. Ros operates orders through an admin API; plan 4 puts the back-office screens on top of it.

**Tech Stack:** as plan 2b (Node 22, Hono 5 + `@hono/node-server`, Postgres 17 via `postgres`, PGlite for tests, croner for the two daily housekeeping runs only, Vitest, Playwright with `page.clock`, Docker Compose, nginx), plus Postgres `LISTEN/NOTIFY` (`sql.listen`), `hono/streaming` (`streamSSE`), browser `EventSource`, `stripe` (Node SDK, `Stripe.createFetchHttpClient`, `webhooks.constructEvent`, `checkout.sessions.retrieve`), Holded Invoice API, EU VIES REST API, n8n public REST API (`/api/v1`), `node:https`, `node:dns`, `node:net` (`BlockList`), `node:crypto` (AES-256-GCM, HKDF).

**Spec:**
- `PRODUCT.md` (project doc), Offer section: sizes, prices, delivery, guarantee, VAT, 60-day rule, custom quotes.
- Terms of Service `src/content/legal/terms.md` §5–§10 — binding for every rule below. Privacy `src/content/legal/privacy.md` ("How long we keep it") and DPA `src/content/legal/dpa.md` §5, §7 — binding for retention.
- `docs/data-catalogue.md` — sections D, E, F (binding: nothing outside it is collected; new fields go there first). Catalogue D: workflows are classified by us (classifier in plan 5); the "What does this workflow do?" question is removed.
- Ros's standing rule (11 Dec 2026): no polling by default; everything asynchronous, including UI updates.
- Design canvas https://claude.ai/artifact/2ku4AWNUJCyJyco54NAMje, boards **Portal** (Orders, Invoices and billing, n8n connection), **Portal-Dialogs**, **Portal-Payment**, **Portal-Delivery**, **Portal-Report-Dollars**, **Emails** (emails 3–9), **Backoffice** and **Backoffice-Refund** (admin API behaviour only).
- Plan 2 (`docs/plans/2026-12-09-site-v2-plan-2-accounts-and-portal.md`), plan 2b (`docs/plans/2026-12-10-site-v2-plan-2b-api-on-vps.md`) and its rulings (`docs/plans/2026-12-10-site-v2-plan-2b-rulings.md`) — their interfaces are consumed here.
- Superseded base: `docs/plans/2026-12-09-site-v2-plan-3-orders-and-delivery.md` (Workers/D1/R2 version). Product decisions R1–R9 below carry over from it.

## Product rulings carried over from the 9 Dec plan (Ros to confirm or overrule before execution)

| # | Ruling | Why | Cost if wrong |
|---|---|---|---|
| R1 | Our own billing form and VAT logic before Checkout; Stripe Tax not used | VAT depends on a VIES check we must store for the invoice; Stripe Tax adds a per-transaction fee for 3 simple cases | Switching to Stripe Tax later touches Task 6 only |
| R2 | Volume discount applied as discounted unit amounts on each line, with "volume discount −10%" in the line description, identical in Stripe and Holded | No per-order coupons in Stripe; the invoice matches the payment line by line | Cosmetic |
| R3 | Holded is the invoice of record; Stripe receipts stay on | Verifactu compliance; Stripe can't issue Spanish invoices | — |
| R4 | Ros sets In progress, Delivered and Done by hand (admin API); the client sets Measuring by clicking "It's live" | Matches the Backoffice board ("Set the status by hand") | — |
| R5 | Working days are Mon–Fri, no holiday calendar, counted on Europe/Madrid calendar dates | Simple, visible due dates; Ros can override the due date | A due date may fall on a holiday |
| R6 | The 60-day no-inputs rule closes nothing automatically: Ros gets an email about the order on day 60 (a scheduled job, R27, instead of a daily digest), and he refunds through the admin API | A refund is money leaving; keep a human on it | Ros must act on the email |
| R7 | The guarantee's spend proof is an optional provider-invoice upload in the order dialog; Ros marks it checked with the monthly spend it shows | Terms §9 needs "a provider invoice when you ordered" | — |
| R8 | n8n URLs must be `https`, a public hostname, no IP literals, no redirects followed. **Strengthened by R14** for the VPS | The API fetches a URL the client typed (SSRF) | Self-hosted n8n on a raw IP can't connect; they upload files instead |
| R9 | Refund time in copy: "within 5 working days" | The board has "[5]"; Stripe refunds are instant on our side | One constant, `REFUND_DAYS` |

The platform rulings for this revision (R10–R31) are in the table at the end.

## Global Constraints

- Branch `site-v2-orders`, cut from `site-v2-accounts` after its current work is committed. Never push to `main`. Ros merges.
- Migrations: new tables and columns only in `worker/db/pg/0002_orders.sql`. Never edit `0001_init.sql`. 0002 may change in place on this branch until it is first deployed; after that, only new files (`0003_...`). Every migration is additive: the previous API image must run on the new schema (the deploy script's rollback depends on it).
- **No polling.** No code fetches data on a timer: no `setInterval` or self-repeating `setTimeout` around a request in the browser, no periodic database sweep for work on the server. Server changes reach the browser over `GET /api/stream`; the browser refetches only when an event names a resource, or once after a stream reconnect. Background work wakes on `pg_notify`, on a one-shot timer set to a known due time, at startup and on a LISTEN reconnect. Allowed timers: one-shot timeouts, the 25 s SSE heartbeat, stream reconnect backoff, UI countdowns and animations that fetch nothing (marked `// timer-ok: <reason>`), and plan 2b's two daily housekeeping runs (retention 03:17 UTC, backup 03:47 UTC).
- No plan-3 code reads or writes `workflows.use_case`, `useCase` or the `use_case_set` event (R31).
- No secrets in Git. New names in `.env.api` on the VPS only (names, no values, in `.env.api.example`): `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_TAX_RATE_ES`, `HOLDED_API_KEY`, `HOLDED_SERIES_ID`, `HOLDED_TREASURY_ID`, `N8N_KEY_SECRET` (32 random bytes, base64), `N8N_DENY_IPS` (the VPS's own public IPv4 and IPv6, comma-separated), `FEATURES`, and the optional `JOBS_SAFETY_SWEEP_MIN` (unset = off). `ADMIN_EMAILS` stays in `docker-compose.yml` `environment:`. Test-only `STRIPE_API_URL`, `HOLDED_API_URL`, `VIES_API_URL` are honoured only when `TEST_HOOKS === '1'`.
- Missing Stripe/Holded/n8n variables never stop the server (`REQUIRED_ENV` unchanged); the routes that need them answer 503 `{"error":"unavailable"}`.
- The browser never sends a price. Every amount comes from `serverQuote()`, in the order's currency, frozen on the order at creation.
- Amounts are integers in minor units (cents/pence) in `bigint` columns (the adapter returns them as JS numbers) and in Stripe; `formatPrice` only at display. Times are `bigint` epoch ms (ruling AD2); due dates are `text` `YYYY-MM-DD`.
- VAT (terms §6): businesses outside the EU → no Spanish VAT, invoice note `Operación no sujeta al IVA — Art. 69.Uno.1.° Ley 37/1992`; EU businesses with a VIES-valid VAT number → no Spanish VAT, note `Inversión del sujeto pasivo`; businesses in Spain, and EU businesses without a valid number → IVA 21%. Business clients only: company name is required.
- Order statuses, in order: `paid`, `data_requested`, `in_progress`, `delivered`, `measuring`, `done`; plus `refunded` and `cancelled`. A quote not yet paid is `pending_payment`. Active = not `done`/`refunded`/`cancelled`/`pending_payment`.
- FEATURES flags stay off in shipped config until launch: the site reads `PUBLIC_FEATURES` at build time (comma list of `orders,billing,n8n`; empty by default), the API reads `FEATURES` from `.env.api`. No task sets a flag to true in committed code; tests and the portal e2e set both variables.
- Request bodies stay within nginx `client_max_body_size 9m` and the Hono `bodyLimit` (`MAX_API_BODY`, 9 MiB): uploads are one file per request, at most 8 MiB per file (`MAX_UPLOAD_BYTES`).
- Copy verbatim from the boards; "[n] working days" from `DELIVERY_DAYS`; "[Exact terms to confirm]" replaced by the guarantee copy from `src/lib/quoteView.ts` (`guaranteeIfLine`, `guaranteeCovered`, `GUARANTEE`); "[5] working days" from `REFUND_DAYS`. New copy is US English, company voice, through the humanizer.
- Data capture follows `docs/data-catalogue.md`: funnel events carry only ids, size, price, currency, discount, counts and the enums the catalogue lists; section F rows are class B, linked to the order with `on delete set null`, unlinked on account deletion and objection; an account with `users.analytics_objected` gets no new events or outcome rows. Service data (orders, files, measurements, claims) is never gated by the objection.
- Stream events carry ids, statuses and counts only — never names, amounts, file contents or anything another user could use; they go only to the owner's sessions (admin events only to `ADMIN_EMAILS` sessions) and are published after the transaction that caused them commits.
- Retention (privacy page): past inputs (uploaded or read from n8n executions) deleted 30 days after the order is done, refunded or cancelled; the n8n API key deleted on disconnect or when the order ends, whichever comes later; order and billing records kept 6 years (invoices live in Holded); deliverables kept until the workflow or account is deleted; spend-proof files deleted 30 days after the claim window closes or the order is refunded or cancelled (R18).
- Every status change is written to `order_events` (actor, when, from, to, note), published on the stream, and emails the client where the Emails board says so.
- Do not edit `.github/` or `Dockerfile`/`Dockerfile.api` beyond what a task names; CI steps for Ros go into `docs/launch.md` as snippets.

## Review Focus

1. A payment confirmed by the return page and by the webhook (in either order, twice each, or while a second API process runs jobs) must create one paid order, one Holded invoice and one email 3. → Task 6 test `confirm and webhook race`; Task 7 test `webhook is idempotent`; Task 2 test `one runner on postgres`.
2. A client tampering with the order request (another user's workflow id, a custom-size workflow, a price field, a stated spend to unlock the guarantee on L) or with the confirm call (another order's session id, an unpaid session, a session for a different amount) must get 400/404, never a cheaper or unpaid "paid" order. → Task 5 test `server prices only`; Task 6 test `confirm checks the session`.
3. An n8n hostname that resolves to a private, loopback, link-local, CGNAT, Docker bridge, ULA or the VPS's own address — including one that answers public first and private on the second lookup — must be refused or stay pinned to the checked address, and the API key must never leave the process for it. → Task 14 tests `rebinding stays pinned` and `key never sent to refused host`.
4. A stream event must reach only its owner's open sessions (and admin events only admins), and a signed-out or expired session's stream must end at once. → Task 3 tests `events reach only the owner` and `signed-out stream ends`.
5. Account deletion or an analytics objection with orders on file must keep the tax records and an open order's service data, unlink every funnel and outcome row, and delete the order files under the user's prefix. → Task 12 tests `deletion keeps tax records` and `objection unlinks outcomes`.

---

## File structure

```
docs/data-catalogue.md          + E props, F tables, D spend band (Task 1, before any code that writes them)
worker/db/pg/0002_orders.sql    billing, orders, order_lines, order_events, order_files, measurements, claims, refunds,
                                quotes, jobs, stripe_events, paid_sessions, n8n_connections, order_outcomes, fix_outcomes,
                                FK on funnel_events.order_id
worker/platform/pg.ts           + Db.tryLock(), Db.listen()
worker/lib/features.ts          apiFeatures(), requireFeature()
worker/lib/jobs.ts              enqueue() (+ pg_notify), startJobRunner(), handlers registry
worker/lib/bus.ts               in-process event bus: publish(), publishAdmin(), subscribe(), endSessions()
worker/routes/stream.ts         GET /api/stream (SSE)
worker/lib/outbound.ts          outboundFetch(env), base URLs (test overrides only with TEST_HOOKS)
worker/lib/tax.ts               taxTreatment(), normalizeVatId(), checkVies()
worker/lib/pricing.ts           serverQuote(), toMinor(), lineAmount()
worker/lib/orders.ts            statuses, transition(), markPaid(), loadOwnOrder()
worker/lib/outcomes.ts          section F writers (order_outcomes, fix_outcomes), spendBand()
worker/lib/stripe.ts            stripeFor(env), createCheckout(), retrieveSession(), refund(), verifyWebhook()
worker/lib/holded.ts            holdedFor(env): contact upsert, invoice, pay, credit note, pdf
worker/lib/workdays.ts          addWorkdays(), madridDate()
worker/lib/refund.ts            runRefund()
worker/lib/orderTimers.ts       scheduled order jobs (reminder, day-60 notice, input and proof deletion, unpaid removal)
worker/lib/n8nGuard.ts          parseN8nUrl(), isBlockedAddress(), resolvePublic(), pinnedRequest()
worker/lib/n8n.ts               sealKey()/openKey(), guarded client, sync job
worker/lib/emails.ts            + emails 3–9, admin notices
worker/routes/billing.ts        /api/billing
worker/routes/orders.ts         /api/orders/*, /api/invoices/*, /api/quotes/*
worker/routes/stripe.ts         /api/stripe/webhook
worker/routes/files.ts          order uploads and downloads
worker/routes/admin.ts          /api/admin/*  (plan 4 UI)
worker/routes/n8n.ts            /api/n8n/*
worker/cron.ts                  + 6-year order prune and id-table prunes in runRetention (03:17)
worker/server.ts                + job runner start/stop, bus close on shutdown, new env names
nginx.conf                      + location = /api/stream
src/config/features.ts          flags from PUBLIC_FEATURES
src/lib/live.ts                 connectLive(): one EventSource, reconnect, one refetch on reconnect
src/lib/spend.ts                estimatedMonthlySpend() shared by Report.ts and the API
src/lib/orderView.ts            timeline, status copy, payback and claim math for display
src/pages/account/orders.astro, billing.astro, n8n.astro   (replace plan-2 empty states)
src/islands/OrderDialog.ts, InputsDialog.ts
tests/unit/no-polling.test.ts   static guard: no data timers in src/
tests/worker/*.test.ts          API tests (PGlite); tests/worker/pg-concurrency.test.ts + jobs on real Postgres
tests/portal/*.spec.ts          portal e2e against the build:api bundle; tests/portal/stubs.mjs (Stripe/Holded/VIES stub server)
```

---

### Task 1: Catalogue first, schema 0002 and the database primitives

**Files:**
- Modify: `docs/data-catalogue.md` (sections D, E, F; objection rule)
- Create: `worker/db/pg/0002_orders.sql`, `tests/worker/schema-orders.test.ts`
- Modify: `worker/platform/pg.ts` (`tryLock`, `listen`), `tests/worker/platform.test.ts`, `tests/worker/pg-concurrency.test.ts`

**Interfaces:**
- The use-case question (UI, `PATCH /api/workflows/:id { useCase }`, `use_case_set`, the `workflows.use_case` column) was removed on `site-v2-accounts` in `edd61ac`, before this branch is cut (R31).
- Produces (catalogue, before any writer exists):
  - E: event kinds `order_dialog_opened`, `checkout_started`, `paid`, `inputs_sent`, `delivered`, `live`, `done`, `refunded`, `claim_filed`, `custom_quote_requested`, `custom_quote_accepted`; props `orderId`, `quoteId`, `lines`, `s`, `m`, `l` (counts per size), `netMinor`, `currency`, `discountPct`, `files`, `items`, `source` (`upload`|`n8n`), `reason` (`guarantee`|`partial`|`cancelled`|`no_inputs`|`other`), `guaranteeOffered` (bool), `via` (`webhook`|`return`, on `paid`). The `useCase` prop is removed from the list.
  - F: tables `order_outcomes` and `fix_outcomes` with exactly the columns below; fix codes `memory-window`, `tool-description-trim`, `model-downgrade`, `prompt-caching`, `batching`, `trigger-debounce`, `dedupe`, `output-cap`, `routing`, `other`.
  - D: spend band enum `under_300`, `300_999`, `1000_2999`, `3000_plus` and the provider enum `openai`, `anthropic`, `google`, `other`.
  - Objection rule gains: `order_outcomes.order_id` and `fix_outcomes.order_id` set to null.
  - Not built in plan 3 (stays in the catalogue for plan 4): tokens per AI node, error rate, duration, corrections requested, the one-question rating, section G aggregates.
- Produces (schema, `0002_orders.sql`; all ids `text` from `randomId()` unless `bigserial`; all money `bigint` minor units):
  - `billing(user_id pk → users on delete cascade, company_name not null, vat_id, vies_valid boolean null, vies_checked_at, billing_email not null, country char(2) not null, address_line1, address_line2, city, postcode, region, currency check in ('USD','EUR','GBP'), updated_at)`
  - `orders(id pk, number bigint generated always as identity (start 1001) unique, user_id → users on delete set null, status check (the 9 statuses), currency, subtotal_minor, discount_pct int, net_minor, tax_kind check in ('not-subject','reverse-charge','spanish-vat'), tax_rate_pct int, tax_minor, total_minor, billing_snapshot jsonb not null, quote_id, uses_n8n boolean default false, stripe_session_id unique, stripe_payment_intent, holded_contact_id, holded_invoice_id, holded_invoice_number, accepted_terms_at, created_at, paid_at, inputs_requested_at, inputs_received_at, due_date text, delivered_at, live_at, measure_until, done_at, refunded_at, cancelled_at, guarantee_void text, spend_proof_checked boolean, spend_proof_monthly_minor, spend_provider, tested_on int, admin_note)`; indexes `(user_id, created_at)`, `(status, paid_at)`.
  - `order_lines(id bigserial, order_id → orders cascade, workflow_id → workflows on delete set null, kind check in ('fix','custom'), name, size check in ('S','M','L','custom'), unit_minor, discount_pct, amount_minor, guarantee_min_minor null, guarantee_offered boolean not null, spend_basis check in ('estimate','n8n','stated') null, spend_monthly_minor null)`
  - `order_events(id bigserial, order_id → orders cascade, at, actor check in ('client','admin','system','stripe'), from_status, to_status, note)`
  - `order_files(id pk, order_id → orders cascade, kind check in ('input','fixed','report','spend_proof'), name, file_key, size bigint, items int, created_at, deleted_at)`
  - `measurements(order_id pk → orders cascade, week_before_minor, runs_before int, weeks jsonb not null, entered_at)`
  - `claims(id pk, order_id → orders cascade, at, message, status check in ('open','refunded','rejected'))`
  - `refunds(id pk, order_id → orders cascade, amount_minor, reason, note, steps jsonb not null default '{}', stripe_refund_id, holded_credit_note_id, created_at, finished_at)`
  - `quotes(id pk, user_id → users cascade, title, workflows int, ai_nodes int, amount_minor, currency, delivery_days int, valid_until, created_at, accepted_order_id)`
  - `jobs(id bigserial, kind, payload jsonb, dedupe_key text unique null, status check in ('queued','done','failed','cancelled'), run_at, attempts int default 0, locked_until, last_error, created_at, done_at)`; index `(status, run_at)`.
  - `stripe_events(id text pk, type, received_at, order_id)`; `paid_sessions(session_id text pk, order_id not null, via check in ('webhook','return'), at)`
  - `n8n_connections(user_id pk → users cascade, base_url, key_sealed, connected_at, last_sync_at, disconnect_requested_at)`
  - `order_outcomes(id bigserial, order_id → orders on delete set null, at, size_s int, size_m int, size_l int, currency, net_minor, hours_spent numeric(6,2), inputs_tested int, inputs_equal int, week_before_minor, runs_before int, weeks_after jsonb, saved_minor, guarantee_offered boolean, claimed boolean, refunded boolean, spend_band, spend_provider, country char(2))`
  - `fix_outcomes(id bigserial, order_id → orders on delete set null, at, rule_id, fix_code check (the 10 codes), applied boolean not null)`
  - `alter table funnel_events add constraint funnel_events_order_fk foreign key (order_id) references orders (id) on delete set null` and `create index funnel_events_order_idx on funnel_events (order_id)`.
- Produces (adapter):
  - `Db.tryLock<T>(key: number, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }>` — reserves one connection (`sql.reserve()`), `pg_try_advisory_lock(key)`, runs `fn` (which uses the normal pool), always `pg_advisory_unlock` and releases. PGlite: same semantics on its single connection.
  - `Db.listen(channel: string, onNotify: (payload: string) => void, onListen: () => void): Promise<{ unlisten(): Promise<void> }>` — `sql.listen(channel, onNotify, onListen)` on a real server (the driver keeps its own connection, re-listens after a drop and calls `onListen` on every (re)connect); PGlite `listen` with `onListen` called once.
- Constants: `JOBS_LOCK = 4_720_261_211`.

- [ ] **Step 1:** Edit `docs/data-catalogue.md` with the D/E/F additions above (one commit on its own, so review sees the catalogue before the code). Commit `docs(data): order events and delivery outcomes in the catalogue`.
- [ ] **Step 2:** Write tests: 0002 applies after 0001 on PGlite and real Postgres; applying twice is a no-op; every existing worker test still passes on 0001+0002 (old image on new schema); `orders.user_id` set null when the user row goes; `order_outcomes.order_id` set null when the order goes; `funnel_events.order_id` FK set null; `amount_minor` round-trips `429_900_000` as a number; `tryLock` returns `{ ran: false }` while another connection holds the key (real Postgres, in `pg-concurrency.test.ts`) and releases after `fn` throws; `listen`: a `pg_notify` inside a committed transaction is delivered once, inside a rolled-back one never; `onListen` runs again after the listen connection is terminated (`pg_terminate_backend`, real Postgres).
- [ ] **Step 3:** Run `npm run test:worker -- schema-orders platform` and `npm run test:pg`. Expected: FAIL (no table, no `tryLock`/`listen`).
- [ ] **Step 4:** Write `0002_orders.sql`, `tryLock`, `listen`.
- [ ] **Step 5:** Run the same commands. Expected: PASS.
- [ ] **Step 6:** Commit `feat(db): orders schema (0002), advisory try-lock and listen`.

### Task 2: Event-driven job runner, feature gates and configuration

**Files:**
- Create: `worker/lib/jobs.ts`, `worker/lib/features.ts`, `worker/lib/outbound.ts`, `tests/worker/jobs.test.ts`, `tests/worker/features.test.ts`
- Modify: `worker/env.ts`, `worker/server.ts` (`buildEnv`, runner start/stop), `worker/index.ts`, `worker/lib/facts.ts` (`recordEvent` gains `orderId`; `CLIENT_EVENT_KINDS` gains `order_dialog_opened`, `custom_quote_requested`), `.env.api.example`, `src/config/features.ts`, `src/lib/featureList.ts` (new), `tests/worker/env.ts`, `tests/worker/server.test.ts`, `tests/worker/pg-concurrency.test.ts`, `playwright.portal.config.ts` / `scripts/e2e-api.mjs` (both feature variables on, stub URLs)

**Interfaces:**
- Consumes: `Db.tryLock`, `Db.listen`, `JOBS_LOCK` (Task 1).
- Produces:
  - `Env` gains `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_TAX_RATE_ES`, `HOLDED_API_KEY`, `HOLDED_SERIES_ID`, `HOLDED_TREASURY_ID`, `N8N_KEY_SECRET`, `N8N_DENY_IPS: string[]`, `FEATURES: { orders: boolean; billing: boolean; n8n: boolean }`, `OUTBOUND: { stripe: string; holded: string; vies: string; fetch: typeof fetch }` (base URLs; the `*_API_URL` overrides only with `TEST_HOOKS === '1'`), `JOBS_SAFETY_SWEEP_MIN: number | null`.
  - `apiFeatures(source): Env['FEATURES']` (parses `FEATURES`, unknown names ignored); `requireFeature(name): MiddlewareHandler` → 404 `not_found` when off. Site: `FEATURES` in `src/config/features.ts` = the same parser over `import.meta.env.PUBLIC_FEATURES ?? ''`.
  - `type JobKind = 'holded-invoice' | 'email' | 'refund' | 'order-timer' | 'n8n-sync'`.
  - `enqueue(db: Db, kind: JobKind, payload: object, o?: { runAt?: number; dedupeKey?: string }): Promise<void>` — call it with the transaction's `db`; inserts (`on conflict (dedupe_key) do nothing`) and runs `select pg_notify('jobs', id::text)` in the same transaction, so the wake-up is delivered on commit and dropped on rollback. `cancelJobs(db, dedupeKeyPrefix)` sets matching queued jobs `cancelled`.
  - `startJobRunner(env, o?: { now?: () => number }): { wake(): void; stop(): Promise<void> }` — wakes on: a `jobs` notification, a one-shot timer at the earliest of `min(run_at)` of queued jobs and `min(locked_until)` of leased queued jobs (clamped to 2,147,483,647 ms, then re-armed), startup, and every `onListen` (re)connect. A wake while a run is in progress sets one "again" flag. Each run: `env.DB.tryLock(JOBS_LOCK, runDueJobs)`; if the lock is held elsewhere, re-arm the timer from the database and stop.
  - `runDueJobs(env, now): Promise<{ done: number; failed: number }>` — claim in one short transaction: `update jobs set locked_until = now + LEASE_MS, attempts = attempts + 1 where id in (select id from jobs where status = 'queued' and run_at <= now and (locked_until is null or locked_until < now) order by run_at limit 20 for update skip locked) returning *`; handlers run outside the transaction with `JOB_TIMEOUT_MS = 120_000`; success → `done`; failure → `run_at = now + BACKOFF_MIN[attempts-1]` minutes with `BACKOFF_MIN = [1, 5, 30, 120]`, after the 4th failure `failed`, one email to `ADMIN_EMAILS` naming job id and kind, and an `admin` stream event (Task 3); `last_error` holds the error class name only. Loops until no due job is left. `LEASE_MS = 10 * 60_000`.
  - `registerJob(kind, handler: (env, payload) => Promise<void>)`.
  - Optional safety sweep (R11 option, default off; Ros decided 11 Dec to keep it off): when `JOBS_SAFETY_SWEEP_MIN` is set, a croner schedule `*/{n} * * * *` calls `wake()`.
  - `recordEvent(env, { kind, userId, workflowId?, orderId?, props? })`.

- [ ] **Step 1:** Tests: a job enqueued in a committed transaction runs once and is `done` without any timer firing; an enqueue in a rolled-back transaction leaves no job and no wake; a job with `runAt = now + 3 days` runs when fake time reaches it and not before (one timer armed, no queries in between); a throwing handler is retried at +1, +5, +30, +120 min then `failed` with one admin email; a job whose lease expired (crashed run) is picked up at startup; a startup with due jobs runs them without a notification; a second `onListen` call (reconnect) triggers one full run; **`no periodic query`**: with no jobs and fake time advanced 24 h, the spy `Db` sees no query after the startup run; **`one runner on postgres`** (real Postgres): two runners on two pools both get the notification → each job handled once, one `tryLock` wins; `dedupeKey` makes a second enqueue a no-op; `FEATURES='orders,n8n'` → `{ orders: true, billing: false, n8n: true }`; `requireFeature('orders')` → 404 when off; `STRIPE_API_URL` ignored without `TEST_HOOKS`; `JOBS_SAFETY_SWEEP_MIN` unset → no croner schedule for jobs, `5` → `*/5 * * * *`; `jobsEnabled` off (TEST_HOOKS) still starts the runner (it is request-driven work, not housekeeping) but not the daily runs; `.env.api.example` lists every new name with an empty value; `src/config/features.ts` defaults to all false.
- [ ] **Step 2:** Run `npm run test:worker -- jobs features server` and `npm run test:pg`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same. Expected: PASS.
- [ ] **Step 5:** Commit `feat(api): event-driven job runner, feature gates and order configuration`.

### Task 3: Live updates — event bus, `/api/stream`, nginx, client and the no-polling guard

**Files:**
- Create: `worker/lib/bus.ts`, `worker/routes/stream.ts`, `src/lib/live.ts`, `tests/worker/stream.test.ts`, `tests/unit/live.test.ts`, `tests/unit/no-polling.test.ts`, `tests/portal/live.spec.ts`
- Modify: `worker/index.ts` (mount `/api/stream`), `worker/server.ts` (`bus.closeAll()` first on shutdown), `worker/routes/me.ts` and `worker/lib/session.ts` (sign-out, sign-out everywhere, account deletion call `endSessions`), `worker/routes/workflows.ts` (publish `workflows` on save/delete/rescan), `src/islands/Portal.ts` (opens the stream once per page), `src/islands/SignIn.ts` and the Steps animation (add `// timer-ok:` markers), `nginx.conf`, `tests/deployment.test.mjs`

**Interfaces:**
- `type LiveEvent =
  | { type: 'order'; orderId: string; status: OrderStatus; change: 'status' | 'files' | 'invoice' | 'refund' | 'claim' | 'due' }
  | { type: 'workflows'; change: 'saved' | 'deleted' | 'rescanned'; count: number }
  | { type: 'n8n'; phase: 'started' | 'progress' | 'done' | 'failed'; done?: number; total?: number; added?: number; changed?: number; noAi?: number }
  | { type: 'billing'; change: 'saved' }
  | { type: 'admin'; change: 'order_paid' | 'inputs_received' | 'claim_filed' | 'job_failed' | 'quote_accepted'; orderId?: string; jobId?: number }
  | { type: 'signed_out' }`.
- `bus.ts`: `publish(userId: string, e: LiveEvent): void`; `publishAdmin(e): void` (delivered to subscribers whose session email is in `ADMIN_EMAILS`); `subscribe(s: { userId; sessionHash; isAdmin }, send: (e: LiveEvent) => void): () => void`; `endSessions(userId: string, sessionHash?: string): void` (sends `signed_out` and closes those streams); `closeAll(): void`. Callers publish only after their transaction resolves.
- `GET /api/stream` (`requireUser`): `streamSSE` with headers `Content-Type: text/event-stream`, `Cache-Control: no-store`, `X-Accel-Buffering: no`; first frame `retry: 5000` and `event: hello` (`data: {}`); each `LiveEvent` as `event: {type}` + JSON `data`; heartbeat comment `: hb` every `HEARTBEAT_MS = 25_000`; closes at the session's `expires_at`; at most `MAX_STREAMS_PER_USER = 5` (the 6th → 429 JSON); unsubscribes on abort.
- Multi-process extension (not built; one API process): `publish` would `pg_notify('live', json)` (payloads are ids only, far under the 8,000-byte limit) and each process would `listen('live')` and hand events to its local subscribers.
- nginx, before `location /api/`:
  ```nginx
  location = /api/stream {
      set $api_upstream http://datonum-api:8787;
      proxy_pass $api_upstream;
      proxy_http_version 1.1;
      proxy_set_header Connection '';
      proxy_buffering off;
      proxy_cache off;
      proxy_read_timeout 1h;
      # same Host, X-Forwarded-Proto and CF-* headers as /api/
      error_page 502 503 504 = @api_unavailable;
  }
  ```
  Cloudflare passes `text/event-stream` unbuffered but drops a connection idle for 100 s; the 25 s heartbeat keeps it open. Caddy flushes `text/event-stream` at once (no change in `ai_stack_infra`).
- `src/lib/live.ts`: `connectLive(o: { onEvent(e: LiveEvent): void; onReconnect(): void }): () => void` — one `EventSource('/api/stream')`; after any error, the next `hello` calls `onReconnect()` once (the page refetches what it shows, one request per resource); when the source ends up `CLOSED` (401, 429, 503), one `GET /api/me`: signed out → `/sign-in`, otherwise a new source after a one-shot backoff of 5, 15, 60, 60… s (`// timer-ok: reconnect`). Pages listen through a `datonum:live` `CustomEvent` on `window`.

- [ ] **Step 1:** Tests: **`events reach only the owner`**: two users with open streams, a `publish` for one → only that stream gets it; an admin event reaches an admin session and not a client; **`signed-out stream ends`**: sign-out, sign-out everywhere and account deletion send `signed_out` and close the stream; a stream with no session → 401; heartbeat comment after 25 s of fake time and none before; `retry: 5000` and `hello` first; the 6th stream → 429; `closeAll` on shutdown lets `server.close()` finish without the 10 s force; nginx block present with `proxy_buffering off` and `proxy_read_timeout 1h` (deployment test); `live.ts` calls `onReconnect` exactly once per reconnect and never on a timer; **`no repeating fetch`** (unit, `no-polling.test.ts`): no file in `src/` contains `setInterval` or a self-scheduling `setTimeout` unless the line carries `// timer-ok:`, and no `timer-ok` line is within a function that calls `fetch` or an `src/lib/api.ts` helper; **`portal makes no idle requests`** (portal e2e, `page.clock`): on `/account`, `/account/orders`, `/account/billing`, `/account/n8n` and the report page, after load and fast-forwarding 10 minutes, no request to `/api/` other than the one open stream; a server-side status change appears on the open orders page without reload.
- [ ] **Step 2:** Run `npm test -- live no-polling` and `npm run test:worker -- stream`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same, plus `node --test tests/deployment.test.mjs` and `npm run test:e2e:portal -- live`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(api): live updates over one SSE stream per session`.

### Task 4: Billing details and the VAT rule

**Files:**
- Create: `worker/lib/tax.ts`, `worker/routes/billing.ts`, `tests/worker/tax.test.ts`, `tests/worker/billing.test.ts`
- Modify: `worker/index.ts` (mount `/api/billing` behind `requireFeature('billing')`), `src/pages/account/billing.astro`, `src/islands/Portal.ts`, `src/lib/api.ts`

**Interfaces:**
- `taxTreatment({ country, vatId, viesValid }): TaxTreatment` with `TaxTreatment = { kind: 'not-subject' | 'reverse-charge' | 'spanish-vat'; ratePct: 0 | 21; note: string | null }`.
- `normalizeVatId(raw: string, country: string): string | null` (strips spaces, dots, dashes; adds the country prefix; `EL` for Greece).
- `checkVies(env, vatId): Promise<{ valid: boolean | null; checkedAt: number }>` — `POST {OUTBOUND.vies}/check-vat-number`, 5 s timeout, `null` when VIES is unavailable.
- `GET /api/billing` → the row or `null`; `PUT /api/billing { companyName, vatId?, billingEmail, country, addressLine1, addressLine2?, city, postcode, region? }` → stored with `viesValid`, `viesCheckedAt`; `currency` defaults to `currencyFor(country)`; publishes `billing`.

- [ ] **Step 1:** Tests: `US` → not-subject, 0%, the Art. 69 note; `GB` → not-subject; `DE` + VIES-valid → reverse-charge with `Inversión del sujeto pasivo`; `DE` + invalid → spanish-vat 21%; `DE` + VIES unavailable → spanish-vat 21% and `viesValid: null` (re-checked at order time); `ES` with any VAT id → spanish-vat 21%; VAT id normalized; company name missing → 400; another user's billing is never returned; billing page renders the Portal board form with "Currency: GBP, set from your country"; with `billing` off the route is 404 and the page shows the plan-2 empty state.
- [ ] **Step 2:** Run `npm run test:worker -- tax billing`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same, plus `npm run test:e2e:portal -- billing`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(billing): billing details and VAT treatment`.

### Task 5: Server quote, the guarantee basis and the order dialog

**Files:**
- Create: `worker/lib/pricing.ts`, `worker/lib/orders.ts`, `worker/routes/orders.ts` (quote, create), `src/lib/spend.ts`, `src/islands/OrderDialog.ts`, `src/lib/orderView.ts`, `tests/worker/orders.test.ts`, `tests/unit/spend.test.ts`, `tests/unit/orderView.test.ts`, `tests/portal/order.spec.ts`
- Modify: `src/islands/Portal.ts`, `src/islands/Report.ts` (use `estimatedMonthlySpend` instead of its private `monthlySpendUsd`), `worker/index.ts` (mount behind `requireFeature('orders')`)

**Interfaces:**
- Consumes: `taxTreatment`, `checkVies` (Task 4); `guaranteeCovered(size, monthlySpend)`, `guaranteeMinSpend(size)`, `guaranteeIfLine(size, currency)` from `src/lib/quoteView.ts`; `estimateCosts`, `dollarRows`, `withAgentModel`; `publish` (Task 3).
- Produces:
  - `estimatedMonthlySpend(wf: N8nWorkflow, result: ScanResult, runsPerMonth: number | null, agentModel: string | null): number | null` in `src/lib/spend.ts` (the "before" monthly figure, major units, same as Report.ts today).
  - `toMinor(major: number): number` (×100, integer); `lineAmount(unitMinor: number, discountPct: number): number` = `Math.round(unitMinor * (100 - discountPct) / 100)`.
  - `serverQuote(env, userId, input: { workflowIds: string[]; currency: Currency; statedMonthlySpend?: number }): Promise<ServerQuote>` where `ServerQuote = { lines: { workflowId; name; size: 'S'|'M'|'L'; unitMinor; discountPct; amountMinor; guarantee: { minMinor: number | null; offered: boolean; basis: 'estimate'|'n8n'|'stated'|null; monthlyMinor: number | null } }[]; subtotalMinor; discountPct; netMinor; tax: TaxTreatment; taxMinor; totalMinor }`. Per line, spend = max of the estimate from the runs/model entered in the dollar view (`'estimate'`), the estimate with runs read from n8n executions (`'n8n'`, Task 15), and the stated monthly spend (`'stated'`); `offered = guaranteeCovered(size, spend)`; L never offered.
  - `POST /api/orders/quote { workflowIds, currency, statedMonthlySpend? }` → `ServerQuote` (one request per dialog change, never on a timer). `POST /api/orders { workflowIds, currency, statedMonthlySpend?, acceptTerms: true, spendProofFileId?: string }` → `{ orderId }` in `pending_payment`, with lines, totals, tax and `billing_snapshot` frozen; enqueues the unpaid-order removal timer (Task 12, `dedupeKey: 'unpaid:{orderId}'`, +30 days).
  - `transition(db: Db, orderId: string, to: OrderStatus, actor: Actor, note?: string): Promise<Order>` with `ALLOWED: Record<OrderStatus, OrderStatus[]>`; throws `TransitionError` (→ 409) for anything else; writes `order_events`. Callers publish `{ type: 'order', change: 'status' }` after commit.
  - `loadOwnOrder(env, userId, orderId): Promise<Order | null>` (null → 404).

- [ ] **Step 1:** Tests: **`server prices only`**: a body with `price`/`amount`/`guarantee` fields is ignored; another user's workflow id → 404; a `custom` or no-AI workflow → 400 `not_orderable`; 3 workflows → each line −10% in minor units, total = sum of lines + tax; `€639` M → `unit_minor 63900`; a stated spend on an L line → `offered: false`; stated `1000` on M → offered with basis `stated`; dollar-view estimate `$320` on S → offered with basis `estimate`; no spend known → not offered and the dialog shows `guaranteeIfLine` instead; `acceptTerms` missing → 400; no billing details → 409 `billing_required`; `currency` not in `availableCurrencies()` → 400; `estimatedMonthlySpend` equals Report.ts's figure on demo-2 with 5,000 runs; dialog renders Portal-Dialogs #2 with "[n]" filled per size, the guarantee line per line only when offered, invoice-to line with "Edit" to billing, "Continue to payment" disabled until the box is ticked; VAT line shown for `spanish-vat` ("VAT 21%"), otherwise the treatment note in small print; spend-proof upload offered only when an S or M line is present; opening the dialog sends `order_dialog_opened`.
- [ ] **Step 2:** Run `npm test -- spend orderView` and `npm run test:worker -- orders`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same, plus `npm run test:e2e:portal -- order`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(orders): server quote, guarantee basis and order dialog`.

### Task 6: Stripe Checkout, the one-shot payment confirmation and cancelling before inputs

**Files:**
- Create: `worker/lib/stripe.ts`, `tests/worker/checkout.test.ts`, `tests/portal/stubs.mjs`, `tests/portal/payment.spec.ts`
- Modify: `worker/routes/orders.ts`, `worker/lib/orders.ts` (`markPaid`), `src/pages/account/orders.astro`, `package.json` (`stripe` dependency), the bundle check (the bundle contains and runs the SDK)

**Interfaces:**
- `stripeFor(env): Stripe` — `new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient(env.OUTBOUND.fetch), ...(test override host/port/protocol from OUTBOUND.stripe) })`; 503 when the key is empty.
- `POST /api/orders/:id/checkout` → `{ url }`: Checkout Session, `mode: 'payment'`, `payment_method_types: ['card']`, one `price_data` line per order line in the order currency with `unit_amount = amountMinor`, `tax_rates: [STRIPE_TAX_RATE_ES]` only for spanish-vat, `customer_email`, `client_reference_id = orderId`, `metadata.orderId`, `success_url {SITE_URL}/account/orders?paid={orderId}&session_id={CHECKOUT_SESSION_ID}` (the literal placeholder Stripe fills in), `cancel_url {SITE_URL}/account/orders?cancelled={orderId}`, `expires_at = now + 24 h`, idempotency key `checkout:{orderId}:{n}`; stores `stripe_session_id`. Records `checkout_started` (`orderId`, `lines`, `s`/`m`/`l`, `netMinor`, `currency`, `discountPct`).
- `markPaid(env, p: { orderId: string; sessionId: string; paymentIntent: string | null; via: 'webhook' | 'return' }): Promise<'paid' | 'already'>` — one transaction: `insert into paid_sessions … on conflict (session_id) do nothing returning session_id` (no row → `'already'`); `select … for update` on the order; only from `pending_payment`: `transition → paid → data_requested`, `paid_at`, `inputs_requested_at`, `stripe_payment_intent`; `enqueue('holded-invoice', { orderId })`; enqueue the order timers that start at payment (Task 12); the `paid` event (`via`). After commit: `publish(user, order status)` and `publishAdmin('order_paid')`.
- `POST /api/orders/:id/confirm-payment { sessionId }` (owner only; 10 per order per hour) → `{ status: 'paid' | 'pending' | 'not_paid' }`: `checkout.sessions.retrieve(sessionId)` server-side; the session must equal the order's `stripe_session_id`, with `client_reference_id` and `metadata.orderId` equal to the order and `amount_total`/`currency` equal to the frozen `totalMinor`/currency, else 400 `session_mismatch`; `payment_status === 'paid'` → `markPaid(via 'return')` → `paid`; `status === 'open'` with `unpaid` → `pending`; otherwise `not_paid`.
- Return page (Portal-Payment board): on `?paid=&session_id=`, one `confirm-payment` call; `paid` → "Payment received …"; `pending` → "We're confirming your payment" and waits for the `order` stream event (no polling); `not_paid` → the declined state; `?cancelled=` → "Payment cancelled … stays in your account". The query string is removed with `history.replaceState` after the call.
- `GET /api/orders/:id` → order with lines, status, events, files, due date. `GET /api/orders` → the account's orders.
- `POST /api/orders/:id/cancel` → allowed only before any input file (terms §10); queues a `refund` job with reason `cancelled` (Task 11).

- [ ] **Step 1:** Tests with the SDK pointed at a stub fetch: session lines and amounts equal the frozen order (Stripe total == `totalMinor`); tax rate only for spanish-vat; `success_url` contains `session_id={CHECKOUT_SESSION_ID}`; 503 without `STRIPE_SECRET_KEY`; **`confirm checks the session`**: another order's session id, a session with a different amount or currency, an unpaid session, another user's order → no transition (400/404 or `not_paid`); **`confirm and webhook race`**: confirm then webhook, webhook then confirm, and both in parallel (real Postgres) → one `paid` transition, one `holded-invoice` job, one `paid` event; the return page makes exactly one `confirm-payment` request and no repeated `GET /api/orders/:id`; `pending` turns into "Payment received" when the stream delivers the status; cancel before inputs → refund job queued; cancel after inputs → 409 `inputs_received`; `npm run build:api` bundle imports `stripe` and `webhooks.constructEvent` runs in it.
- [ ] **Step 2:** Run `npm run test:worker -- checkout` and `npm run test:pg`. Expected: FAIL.
- [ ] **Step 3:** Implement; `tests/portal/stubs.mjs` serves Stripe, Holded and VIES fakes on one local port for the portal e2e.
- [ ] **Step 4:** Run the same, plus `npm run test:e2e:portal -- payment`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(orders): Stripe checkout and one-shot payment confirmation`.

### Task 7: Stripe webhook, Holded invoice and email 3

**Files:**
- Create: `worker/routes/stripe.ts`, `worker/lib/holded.ts`, `tests/worker/webhook.test.ts`, `tests/worker/holded.test.ts`
- Modify: `worker/lib/http.ts` (`sameOrigin` exemption), `worker/index.ts` (mount `/api/stripe` before `loadUser`), `worker/lib/emails.ts` (email 3), `worker/routes/test-hooks.ts` (`POST /api/test/stripe-event` signs and forwards a fake event; TEST_HOOKS only)

**Interfaces:**
- Consumes: `markPaid` (Task 6), `enqueue`/`registerJob` (Task 2), `publish` (Task 3).
- `sameOrigin({ exempt: ['/api/stripe/webhook'] })`: the exempt path skips the Origin check only; every other path is unchanged.
- `POST /api/stripe/webhook`: reads `await c.req.text()` first (never `c.req.json()`), then `stripe.webhooks.constructEvent(raw, c.req.header('stripe-signature'), STRIPE_WEBHOOK_SECRET, 300)`; bad or missing signature → 400 and nothing written. `insert into stripe_events … on conflict (id) do nothing` — a duplicate event → 200 `{ duplicate: true }`. Handles `checkout.session.completed` (→ `markPaid(via 'webhook')`), `checkout.session.expired` (order stays `pending_payment`), `payment_intent.payment_failed` (event logged, no transition), `charge.refunded` (Task 11); other types → 200.
- `holdedFor(env)`: `upsertContact(snapshot): Promise<string>`, `createInvoice(order, lines, snapshot, tax): Promise<{ docId: string; number: string }>` (series `HOLDED_SERIES_ID`, line descriptions as in ruling R2, tax 21 or 0, the treatment note), `markPaid(docId, amountMinor, at)` (into `HOLDED_TREASURY_ID`), `pdf(docId): Promise<Uint8Array>`, `creditNote(order, refund): Promise<{ docId; number }>`.
- Job `holded-invoice` → saves `holded_*` ids, publishes `{ type: 'order', change: 'invoice' }`, then `enqueue('email', { template: 'order-confirmed', orderId })`; job `email` for email 3 fetches the PDF from Holded and attaches it (`attachments: [{ name: 'invoice-{number}.pdf', contentBase64 }]`). No PDF is written to the volume (R16).

- [ ] **Step 1:** Tests: **`webhook is idempotent`**: the same event twice, and the completed event after the return page already confirmed → one `paid` transition, one invoice job, one email 3; **`webhook raw body`**: a body re-serialized with different whitespace fails the signature; bad signature → 400, no `stripe_events` row; no Origin header → reaches the signature check (not 403); a cross-site POST to `/api/orders` still → 403; paid order goes straight to `data_requested`; the invoice job runs from the commit notification with no timer; Holded invoice lines and tax match the order, note matches the treatment, invoice marked paid; Holded 500 → job retried at +1 min via the runner's timer, email 3 waits and goes once with the PDF attached; email 3 copy from the Emails board with lines and total ex. VAT; the open orders page shows the invoice link when the `invoice` event arrives.
- [ ] **Step 2:** Run `npm run test:worker -- webhook holded`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same, plus `npm run test:e2e:portal -- payment`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(orders): webhook, Holded invoice and order email`.

### Task 8: Orders page, invoices list and the inputs dialog

**Files:**
- Create: `worker/routes/files.ts`, `worker/lib/workdays.ts`, `src/islands/InputsDialog.ts`, `tests/worker/files.test.ts`, `tests/unit/workdays.test.ts`, `tests/portal/inputs.spec.ts`
- Modify: `src/pages/account/orders.astro`, `src/pages/account/billing.astro`, `src/lib/orderView.ts`, `worker/lib/codes.ts` (extract `reserveKeySlot(env, rawKey, limit, windowMs)` used by `reserveNetworkSlot`)

**Interfaces:**
- File keys: `u/{userId}/orders/{orderId}/inputs/{fileId}.{ext}`, `.../delivery/{fixed|report}-{fileId}.{json|pdf}`, `.../spend-proof/{fileId}.{pdf|png|jpg}` (all under the user prefix, so `deleteAccount` removes them).
- `MAX_UPLOAD_BYTES = 8 * 1024 * 1024`; `POST /api/orders/:id/inputs` multipart, one file (`.json`, `.csv`, `.txt`), `confirmNoPersonalData=true` required → `{ file: { id, name, items } }`; 60 uploads per hour per account (`reserveKeySlot`). First upload sets `inputs_received_at`, `due_date = addWorkdays(madridDate(now), DELIVERY_DAYS upper bound)` (L: 21), cancels the reminder and day-60 timers (`cancelJobs(db, 'inputs:{orderId}')`) and publishes `admin` `inputs_received`; `POST /api/orders/:id/inputs/done` records `inputs_sent` (`orderId`, `files`, `items`, `source: 'upload'`).
- `POST /api/orders/:id/spend-proof` (same limits, `.pdf/.png/.jpg`) — allowed while `pending_payment` or before `delivered`.
- `addWorkdays(isoDate: string, n: number): string`; `madridDate(epochMs: number): string` (`Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' })`).
- `GET /api/invoices` → `{ number, date, totalMinor, currency, orderId }[]`; `GET /api/invoices/:orderId/pdf` → streams `holded.pdf()` (owner only; 503 "We couldn't load the invoice. Try again in a minute." when Holded fails).
- `personalDataHints(text): ('email' | 'phone')[]` (browser-side warning, never blocks).
- The orders page loads once, then updates from `order` stream events (one `GET /api/orders/:id` for the named order) and refetches the list once after a reconnect.

- [ ] **Step 1:** Tests: Orders page timeline per status with dates; "We need 10–20 past inputs" card while `data_requested`; inputs dialog per Portal-Dialogs #1 with the item count per file, the email-address warning, "Send N inputs" disabled until the box is ticked; fewer than 10 items allowed with the hint "10–20 needed"; another user's order → 404; a 8 MiB + 1 byte file → 413 JSON; two files in one request → 400; a 61st upload in an hour → 429; `../` in a filename never reaches the key (ids only); the first upload cancels the queued reminder and day-60 jobs; invoices table and PDF link; Holded down → 503 JSON; `addWorkdays('2026-12-11', 5)` → `'2026-12-18'`; `madridDate` at 23:30 UTC on 31 Dec → next day.
- [ ] **Step 2:** Run `npm test -- workdays` and `npm run test:worker -- files`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same, plus `npm run test:e2e:portal -- inputs`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(orders): orders page, invoices and inputs upload`.

### Task 9: Admin API and the delivery-outcome entries (section F)

**Files:**
- Create: `worker/routes/admin.ts`, `worker/lib/outcomes.ts`, `tests/worker/admin.test.ts`, `tests/worker/outcomes.test.ts`
- Modify: `worker/lib/emails.ts` (emails 5, 7), `worker/index.ts`

**Interfaces (all require a session whose email is in `ADMIN_EMAILS`; others get 404):**
- `GET /api/admin/orders?status=`, `GET /api/admin/orders/:id` (one-shot reads; the plan-4 screens refresh from `admin` and `order` stream events, never on a timer).
- `POST /api/admin/orders/:id/status { to, note? }`: `data_requested→in_progress`, `in_progress→delivered` (needs both deliverables and `testedOn`), `measuring→done` (needs a measurement); `refunded` only through the refund runner. Each publishes the client's `order` event.
- `POST /api/admin/orders/:id/deliverables` multipart, one file per request: `kind=fixed` (.json) or `kind=report` (.pdf), ≤ 8 MiB; a new one replaces the earlier file of that kind; publishes `change: 'files'` only when the order is `delivered` or later.
- `POST /api/admin/orders/:id/testing { testedOn: number, equalOn: number }` (`equalOn ≤ testedOn`)
- `POST /api/admin/orders/:id/measurement { weekBeforeMinor, runsBefore, weeks: { costMinor, runs }[] }`
- `POST /api/admin/orders/:id/spend-proof { checked: boolean, monthlySpendMinor, provider: 'openai'|'anthropic'|'google'|'other' }`
- `POST /api/admin/orders/:id/hours { hours: number }` (0 < hours ≤ 200, two decimals)
- `POST /api/admin/orders/:id/fixes { fixes: { ruleId: RuleId; fixCode: FixCode; applied: boolean }[] }`
- `POST /api/admin/orders/:id/reminder` (email 4 again); `PATCH /api/admin/orders/:id { dueDate?, note? }` (publishes `change: 'due'`)
- `outcomes.ts`: `spendBand(monthlyMinor: number | null): SpendBand | null`; `upsertOutcome(env, orderId, patch: Partial<OrderOutcome>): Promise<void>` and `replaceFixes(env, orderId, fixes): Promise<void>` — both no-ops when the order's user has `analytics_objected` or the order has no user; never throw into the admin request (log the error class).

- [ ] **Step 1:** Tests: non-admin → 404; disallowed transition → 409; `delivered` sends email 5 with "tested on N … same results on all N" (N from `testing`), records `delivered` and pushes the client's stream event; `done` sends email 7 with week before/after and saved per week and records `done`; every change writes `order_events`; deliverables replace earlier ones and keep one version; `hours`, `testing`, `fixes`, `measurement` and `spend-proof` each write the matching `order_outcomes`/`fix_outcomes` columns (spend as `spend_band` and `spend_provider` only, country from the billing snapshot); an objected account gets the service effect (status, email, stream event) and no outcome row; an unknown `fixCode` → 400.
- [ ] **Step 2:** Run `npm run test:worker -- admin outcomes`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same. Expected: PASS.
- [ ] **Step 5:** Commit `feat(admin): order operations API and delivery outcomes`.

### Task 10: Delivery, "It's live", measuring and the result

**Files:**
- Modify: `worker/routes/orders.ts`, `worker/routes/files.ts`, `src/pages/account/orders.astro`, `src/lib/orderView.ts`, `worker/lib/emails.ts` (email 6)
- Create: `tests/portal/delivery.spec.ts`

**Interfaces:**
- `GET /api/orders/:id/files/:fileId` (owner only; streams from the volume with `Content-Disposition: attachment`).
- `POST /api/orders/:id/live` → `measuring`, `live_at = now`, `measure_until = now + 7 days`; only from `delivered`; after 14 days from delivery it still goes live with `guarantee_void: 'late_go_live'`. Records `live`; enqueues the spend-proof deletion timer (Task 12, `live_at + 150 days`).
- `savingView(measurement, netMinor)`: `savedPerWeekMinor`, `paybackWeeks`, and the terms §9 sum `Σ (costPerRunBefore − costPerRunWeek) × runsWeek`, with cost per run = `costMinor / runs` computed in floating point and the sum rounded once to minor units. `upsertOutcome` stores `saved_minor`.

- [ ] **Step 1:** Tests: Portal-Delivery #1 page with the import steps verbatim and both files (shown when the `files` event arrives on an open page); "It's live" → email 6 with the date 7 days on; Portal-Delivery #2 "Done" with the three figures and the payback sentence; doubling runs at the same cost per run gives the same saving per run; `runs = 0` in a week contributes 0 (no division by zero); "Write to us" opens `mailto:hello@datonum.com` with the order number; another user's file id → 404.
- [ ] **Step 2:** Run `npm test -- orderView` and `npm run test:worker -- orders`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same, plus `npm run test:e2e:portal -- delivery`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(orders): delivery, go-live and result`.

### Task 11: Guarantee claim and the refund runner

**Files:**
- Create: `worker/lib/refund.ts`, `tests/worker/refund.test.ts`, `tests/portal/claim.spec.ts`
- Modify: `worker/routes/orders.ts`, `worker/routes/admin.ts`, `worker/lib/holded.ts`, `worker/lib/emails.ts` (email 8), `worker/routes/stripe.ts` (`charge.refunded`)

**Interfaces:**
- `claimEligibility(order, lines, now): { eligible: boolean; reasons: ('not-s-or-m' | 'not-offered' | 'spend-unchecked' | 'spend-below' | 'late-go-live' | 'too-early' | 'window-closed' | 'saved-enough')[] }` per terms §9: window day 90 to day 120 after `live_at`; `not-offered` when no S/M line had `guarantee_offered`; `spend-below` when Ros's checked `spend_proof_monthly_minor` fails `guaranteeCovered(size, monthly / 100)` — the same helper and threshold the UI used. The claim panel computes eligibility on page load and on an `order` event; it does not re-check on a timer (on day 90 the page shows the panel at its next load).
- `POST /api/orders/:id/claim { message? }` (≤ 2,000 chars) → claim row, email to `ADMIN_EMAILS`, `admin` event `claim_filed`, records `claim_filed`.
- `POST /api/admin/orders/:id/refund { amountMinor?, reason: 'guarantee' | 'partial' | 'cancelled' | 'no_inputs' | 'other', note? }` → refund row + `enqueue('refund', { refundId })` in the same transaction.
- `runRefund(env, refundId)`: steps `stripe → holded-credit-note → status → email`, each recorded in `refunds.steps` before the next starts; Stripe refund with idempotency key `refund:{refundId}`; re-running continues at the first unfinished step. Records `refunded` (`orderId`, `netMinor` = refunded amount, `currency`, `reason`); `upsertOutcome` sets `claimed`/`refunded`; publishes `change: 'refund'`.

- [ ] **Step 1:** Tests: Portal-Delivery #3 claim panel shows only when eligible, with the four figures and "within 5 working days" from `REFUND_DAYS`; each ineligibility reason, including a line not offered at order time and a checked spend below the threshold; **`refund resumes`**: Holded fails after the Stripe refund → no second Stripe refund on retry, credit note created on retry, one email 8 with the credit note attached; partial amount ≤ paid minus earlier refunds; `charge.refunded` for a refund we started is a no-op; a refund on a cancelled-before-inputs order goes to `cancelled`, not `refunded`.
- [ ] **Step 2:** Run `npm run test:worker -- refund`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same, plus `npm run test:e2e:portal -- claim`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(orders): guarantee claim and refunds`.

### Task 12: Timed order actions as scheduled jobs, retention and account deletion with orders

**Files:**
- Create: `worker/lib/orderTimers.ts`, `tests/worker/order-timers.test.ts`, `tests/worker/delete-orders.test.ts`
- Modify: `worker/cron.ts`, `worker/lib/accounts.ts`, `worker/routes/me.ts`, `worker/lib/emails.ts` (email 4, the day-60 notice to Ros), `src/islands/Profile.ts` (the 409 message), `docs/launch.md` "Analytics objection" SQL (adds the outcome tables; drops the `use_case` line, R31)

**Interfaces:**
- `orderTimers.ts` registers the `order-timer` job with `payload.action`; each handler re-checks its condition when it runs and does nothing if the condition no longer holds:
  - `inputs-reminder` — enqueued by `markPaid` at `paid_at + 3 days`, `dedupeKey 'inputs:{orderId}:reminder'`: email 4 if the order is still `data_requested` with no input file.
  - `inputs-60-day` — enqueued by `markPaid` at `paid_at + 60 days`, `dedupeKey 'inputs:{orderId}:60'`: one email to `ADMIN_EMAILS` naming the order ("close and refund in full", terms §7) and an `admin` event; nothing refunded automatically.
  - `delete-inputs` — enqueued by the transition to `done`, `refunded` or `cancelled` at `+30 days`: input files deleted, `order_files.deleted_at` set.
  - `delete-spend-proof` — enqueued at `live_at + 150 days` (Task 10) and at refund/cancel `+30 days`: proof file deleted.
  - `n8n-key-cleanup` — enqueued when an order with `uses_n8n` ends (Task 15 rule).
  - `remove-unpaid` — enqueued at order creation `+30 days` (Task 5): the order deleted if still `pending_payment`.
- `runRetention` (plan 2b's 03:17 UTC housekeeping run) gains only the id-table and long-horizon prunes: `pruneOrderRecords` (orders with `paid_at` older than 6 years: deleted; F rows go to null by FK), `pruneStripeEvents` and `prunePaidSessions` (90 days), `pruneJobs` (`done`/`cancelled` older than 30 days). No `ordersDaily` schedule.
- `hasOpenOrder(env, userId): Promise<boolean>` — an active order (not `done`/`refunded`/`cancelled`/`pending_payment`). `claimWindowOpen(env, userId, now): Promise<boolean>` — a `done` or `measuring` order whose `live_at` is within the last 120 days.
- `DELETE /api/me` → 409 `active_order` while `hasOpenOrder`; when `claimWindowOpen`, the request must carry `{ forfeitClaim: true }` (else 409 `claim_window_open`) and the profile's delete dialog shows the warning that deleting the account ends the right to claim the payback guarantee; `deleteDormantAccounts` skips accounts with `hasOpenOrder` or `claimWindowOpen`.
- `deleteAccount` additionally, in its batch: `update orders set user_id = null where user_id = ?`, `update order_outcomes set order_id = null where order_id in (that user's orders)`, `update fix_outcomes set order_id = null where …`, `delete from n8n_connections`, `delete from billing`, `delete from quotes where accepted_order_id is null`, `update jobs set status = 'cancelled' where status = 'queued' and payload->>'orderId' in (that user's orders) and kind = 'order-timer'`; the order rows and `billing_snapshot` stay (tax records); files go with the `u/{userId}/` prefix; then `endSessions(userId)`.

- [ ] **Step 1:** Tests: payment enqueues the reminder (+3 days) and the day-60 notice (+60 days) and nothing runs before their time (fake clock, no queries in between); the reminder sends email 4 once and nothing when inputs exist; the day-60 notice emails Ros once and refunds nothing; inputs at day 30 after done deleted, deliverables kept; spend proof kept through day 120 then deleted at day 150; an unpaid order removed at day 30, a paid one untouched; orders older than 6 years removed by the 03:17 run with F rows set null; **`deletion keeps tax records`**: deleting an account with a done order (120+ days after live) keeps the order with `user_id` null and its snapshot, removes its files, unlinks funnel and outcome rows, cancels its queued timers; an account with an active order → 409 `active_order` and nothing deleted; a done order inside the claim window → 409 `claim_window_open` without `forfeitClaim`, deleted with it; the dormant job skips it; **`objection unlinks outcomes`**: the launch.md SQL run on a test database nulls `order_id` on `funnel_events`, `order_outcomes`, `fix_outcomes` for that account's orders, contains no `use_case`, and later admin entries write no outcome row.
- [ ] **Step 2:** Run `npm run test:worker -- order-timers delete-orders cron`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same. Expected: PASS.
- [ ] **Step 5:** Commit `feat(orders): scheduled order actions, retention and deletion with orders`.

### Task 13: Custom quotes

**Files:**
- Modify: `worker/routes/admin.ts`, `worker/routes/orders.ts`, `worker/lib/emails.ts` (email 9), `src/pages/account/orders.astro`, `src/islands/CustomRequest.ts` (event only), `src/pages/custom.astro` (step 3 copy stays)
- Create: `tests/worker/quotes.test.ts`

**Interfaces:**
- `POST /api/admin/quotes { email, title, workflows, aiNodes, amountMinor, currency, deliveryDays, validUntil }` → creates the user if needed (no session), sends email 9; publishes an `order`-list refresh to that user if they have a stream open.
- `POST /api/quotes/:id/accept` → order with one `kind: 'custom'` line priced at the quote (no volume discount, `guarantee_offered: false`), then the normal checkout; records `custom_quote_accepted` (`quoteId`, `orderId`, `netMinor`, `currency`); `admin` event `quote_accepted`.
- `CustomRequest.ts` sends `custom_quote_requested` through `POST /api/events` only when a session exists (R20).

- [ ] **Step 1:** Tests: email 9 fills "[$ amount]", "[n]" and "[date]" from the quote; expired quote → 410; another user's quote → 404; accepting creates an order priced exactly at the quote, taxed by the billing treatment; quotes appear under Orders as "Quote · valid until …"; signed-out custom request sends no event.
- [ ] **Step 2:** Run `npm run test:worker -- quotes`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same. Expected: PASS.
- [ ] **Step 5:** Commit `feat(orders): custom quotes`.

### Task 14: The n8n fetch guard (SSRF on the VPS)

**Files:**
- Create: `worker/lib/n8nGuard.ts`, `tests/worker/n8n-guard.test.ts`

**Interfaces:**
- `parseN8nUrl(raw: string): { ok: true; origin: string; host: string } | { ok: false; reason: 'bad-url' | 'not-https' | 'port' | 'userinfo' | 'ip-literal' | 'private-host' }` — WHATWG `URL`; `https:` only; port empty or 443; no username/password; `net.isIP(hostname)` → `ip-literal` (catches `0x7f.1`, `2130706433`, `[::1]` after normalisation); `localhost`, single-label names, and suffixes `.local`, `.localhost`, `.internal`, `.lan`, `.home.arpa`, plus `N8N_DENY_HOST_SUFFIXES = ['datonum.com']` → `private-host`. Path kept only as a base path prefix.
- `isBlockedAddress(ip: string, denyIps: string[]): boolean` — `net.BlockList` with: IPv4 `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12` (Docker's default bridge and Compose networks), `192.0.0.0/24`, `192.0.2.0/24`, `192.88.99.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4`, `240.0.0.0/4`; IPv6 `::/128`, `::1/128`, `::ffff:0:0/96` and `64:ff9b::/96` (checked as their embedded IPv4), `100::/64`, `2001::/23`, `2001:db8::/32`, `2002::/16`, `fc00::/7`, `fe80::/10`, `ff00::/8`; anything outside `2000::/3` for IPv6; plus every address in `denyIps` (the VPS's own).
- `resolvePublic(host, deps = { lookup: dns.promises.lookup }): Promise<{ ok: true; address: string; family: 4 | 6 } | { ok: false; reason: 'dns' | 'private-address' }>` — `lookup(host, { all: true, verbatim: true })`; refuse if **any** answer is blocked; use the first answer.
- `pinnedRequest(o: { origin: string; host: string; address: string; family: 4 | 6; path: string; headers: Record<string, string>; maxBytes?: number; timeoutMs?: number }, deps = { request: https.request }): Promise<{ status: number; json: unknown }>` — `https.request({ host, servername: host, port: 443, path, method: 'GET', headers, lookup: (_h, _o, cb) => cb(null, address, family), agent: false, rejectUnauthorized: true })`; any 3xx → `N8nGuardError('redirect')` (never followed); body over `N8N_MAX_BYTES = 8 * 1024 * 1024` → abort `too-large`; total time over `N8N_TIMEOUT_MS = 10_000` → abort `timeout` (a one-shot timer per request); non-JSON → `bad-response`. Ignores `HTTP(S)_PROXY`.
- `guardedGet(env, baseUrl, path, apiKey): Promise<unknown>` = parse → resolve (per call) → pinned request with `X-N8N-API-KEY`; the key is added only after both checks pass.

- [ ] **Step 1:** Tests: refuses `http://n8n.acme.io`, `https://n8n.acme.io:5678`, `https://user:pw@n8n.acme.io`, `https://10.0.0.5`, `https://0x7f.1`, `https://2130706433`, `https://[::1]`, `https://[fd00::1]`, `https://localhost`, `https://datonum-db`, `https://foo.internal`, `https://lab.datonum.com`; a host resolving to each of `127.0.0.1`, `10.1.2.3`, `100.64.0.1`, `169.254.169.254`, `172.17.0.1`, `172.20.0.5`, `192.168.1.1`, `::ffff:127.0.0.1`, `64:ff9b::a00:1`, `fd12::1`, `fe80::1`, the `denyIps` address → `private-address`; a host with one public and one private answer → refused; **`rebinding stays pinned`**: a stub lookup answering `93.184.216.34` then `127.0.0.1` → the request's `lookup` hands back `93.184.216.34` and the second answer is never used; a 302 → `redirect` and no second request; a 9 MiB body → `too-large`; a server that stalls → `timeout` at 10 s (fake timers); **`key never sent to refused host`**: for every refused case the stub `request` is never called and no captured header contains the key; one integration test against a local TLS server (self-signed CA passed to the test agent, the block list injected as a parameter — production code always uses the default list).
- [ ] **Step 2:** Run `npm run test:worker -- n8n-guard`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same. Expected: PASS.
- [ ] **Step 5:** Commit `feat(n8n): guarded fetch with own DNS checks and a pinned address`.

### Task 15: n8n API connection, sync as a job with live progress, inputs from executions

**Files:**
- Create: `worker/lib/n8n.ts`, `worker/routes/n8n.ts`, `src/pages/account/n8n.astro`, `tests/worker/n8n.test.ts`, `tests/portal/n8n.spec.ts`
- Modify: `src/islands/Portal.ts`, `src/islands/InputsDialog.ts` ("Pick from n8n"), `src/islands/Report.ts` (runs read from executions), `worker/lib/pricing.ts` (`basis: 'n8n'`), `worker/index.ts` (mount behind `requireFeature('n8n')`)

**Interfaces:**
- Consumes: `guardedGet` (Task 14), `reserveKeySlot` (Task 8), `enqueue`/`registerJob` (Task 2), `publish` (Task 3), `savedFacts`/`factStatement` (plan 2b).
- `sealKey(secret: string, plaintext: string): string` / `openKey(secret: string, sealed: string): string` — AES-256-GCM, key = HKDF-SHA256(`N8N_KEY_SECRET`, salt empty, info `datonum-n8n-key-v1`, 32 bytes), random 12-byte IV per write, stored as `v1.{iv}.{ciphertext}.{tag}` (base64url). Never returned by any endpoint or logged.
- `PUT /api/n8n { url, apiKey }` — one-shot test with `GET /api/v1/workflows?limit=1`, then stores the sealed key and enqueues the first sync. `POST /api/n8n/sync` → 202 `{ syncId }` and `enqueue('n8n-sync', { userId, syncId }, { dedupeKey: 'n8n-sync:{userId}' })` (one sync at a time per account). `GET /api/n8n` → connection state and the last sync's result (read once on load and after a reconnect). `DELETE /api/n8n`. `GET /api/n8n/executions?workflowId=` (last 50, id + date). `POST /api/orders/:id/inputs/from-n8n { executionIds }` (10–20, after the same consent checkbox) saves each execution's input data as an input file (≤ 8 MiB each), sets `orders.uses_n8n`, records `inputs_sent` with `source: 'n8n'`. Connect and sync: 10 per hour per account.
- Job `n8n-sync`: publishes `n8n` `started`, then `progress { done, total }` at most once per 10 workflows, then `done { added, changed, noAi }` or `failed`; lists workflows (paginated, `limit=100`, at most 500), fetches each, `sanitizeWorkflow` → `scanWorkflow` → upsert with `source: 'n8n'` and its `scan_facts` row, and publishes `workflows` `saved`. A stored n8n workflow whose hash changed shows "Changed in n8n after the scan. Scan again"; workflows with no AI nodes are counted for "Show N workflows from n8n with no AI nodes"; runs per month = executions in the last 30 days (stored in `runs_per_month`, used as spend basis `n8n`).
- Key lifetime: `DELETE /api/n8n` deletes the row at once unless an active order has `uses_n8n`; then it sets `disconnect_requested_at`, and the transition that ends the last such order enqueues `n8n-key-cleanup` (Task 12), which deletes it (privacy: "whichever comes later").

- [ ] **Step 1:** Tests: the stored `key_sealed` never contains the plaintext and opens back; a wrong `N8N_KEY_SECRET` fails closed (503, key kept); a wrong API key → "We couldn't read your workflows with this key"; a URL refused by the guard → 400 with the guard reason mapped to board copy and no outbound call; sync runs as a job, upserts, writes `scan_facts` with `source 'n8n'`, marks changed workflows, and the open n8n page shows progress and the result from stream events with no repeated `GET /api/n8n`; a second `POST /sync` while one is queued is a no-op; disconnect deletes the key and keeps the scans; disconnect during an n8n order keeps it until the order ends, then the cleanup job deletes it; the 11th connect in an hour → 429; n8n connection page copy verbatim, with the read-only advice; an n8n-sourced runs figure unlocks the guarantee line when the estimate meets the threshold.
- [ ] **Step 2:** Run `npm run test:worker -- n8n`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same, plus `npm run test:e2e:portal -- n8n` (the stub server plays n8n on a guard-approved test host through the injected lookup). Expected: PASS.
- [ ] **Step 5:** Commit `feat(n8n): API connection, live sync and input picking`.

### Task 16: Copy guard, legal, launch steps and docs

**Files:**
- Modify: `tests/unit/launch-guard.test.ts`, `docs/launch.md`, `CLAUDE.md`, `src/content/legal/privacy.md`, `src/content/legal/dpa.md`, `src/content/legal/terms.md` (only where a statement is now wrong), `deploy/README.md` if it lists API variables

- [ ] **Step 1:** Guard: remove `n8n API` and the plan-3 phrases ("inputs from your account", "both weeks in your account", "available in your account", "It's live in your account", "accept it in your account") from `PROMISES` once their features exist behind flags; add a test that no shipped portal copy contains `[n]`, `[5]`, `[$ amount]` or `[Exact terms to confirm]`. Run `npm run prelaunch`; expected: only `LEGAL_PUBLISHED`, `[R2 region]`, `[n]` (off-site days) remain.
- [ ] **Step 2:** Legal, through the humanizer (`anthropic-skills:humanizer`), as a proposal for Ros (he approves legal copy; `LEGAL_PUBLISHED` stays unset):
  - privacy "Who processes data for us": Stripe → "Stripe Payments Europe, Ltd. (Ireland) — payments | EU, with transfers to the US under the Data Privacy Framework"; Holded → "Holded Technologies S.L. (Spain) — invoices | Spain (EU)".
  - privacy "How long we keep it": add spend-proof files (R18) and "Order and payment records: 6 years" wording that covers the order rows kept after account deletion (R17); state that deleting the account waits while an order is active, and that deleting it during the claim window ends the right to claim (terms §9 gets the same sentence).
  - privacy "What we collect": no row mentions the "what does this workflow do" choice (R31; check the accounts branch removed it).
  - DPA §5: one sentence after the list: Stripe and Holded receive billing data only (company, address, VAT number, amounts), never your workflows or inputs.
  - DPA §7 unchanged unless the built behaviour differs; terms §8–§10 re-read against the built behaviour; list each change in the commit message.
- [ ] **Step 3:** `docs/launch.md` new section "6. Orders and the n8n connection", in order:
  1. Stripe in test mode first: restricted key (write: Checkout Sessions, Refunds; read: Checkout Sessions, Payment Intents, Charges) as `STRIPE_SECRET_KEY`; the 21% exclusive tax rate id as `STRIPE_TAX_RATE_ES`; webhook endpoint `https://datonum.com/api/stripe/webhook` with `checkout.session.completed`, `checkout.session.expired`, `payment_intent.payment_failed`, `charge.refunded`, its signing secret as `STRIPE_WEBHOOK_SECRET`.
  2. Cloudflare: a WAF custom rule that skips Bot Fight Mode, managed challenges and rate limiting for `POST /api/stripe/webhook` (Stripe can't solve a challenge; the signature is the check). `/api/stream` needs no rule: Cloudflare passes `text/event-stream` and the 25 s heartbeat stays under its 100 s idle limit.
  3. Holded: API key, invoice series id, treasury account for Stripe payouts → `HOLDED_API_KEY`, `HOLDED_SERIES_ID`, `HOLDED_TREASURY_ID`. Confirm ROI registration with the gestor before the first EU invoice.
  4. `N8N_KEY_SECRET=$(openssl rand -base64 32)`; keep a copy in the password manager (the nightly dumps hold only sealed keys, so a restore needs it); changing it means every client reconnects. `N8N_DENY_IPS=<VPS public IPv4>,<VPS public IPv6>` (`curl -4s ifconfig.co`, `curl -6s ifconfig.co`). Leave `JOBS_SAFETY_SWEEP_MIN` unset unless R11's option is chosen.
  5. Append the names to `.env.api` (exact `printf` lines with `umask 077`), then `docker compose up -d --force-recreate --no-deps datonum-api` and check `/api/health`.
  6. Turn the features on together: `PUBLIC_FEATURES=orders,billing,n8n` in the VPS `.env` (baked into the site build) and `FEATURES=orders,billing,n8n` in `.env.api`; deploy. To turn one off, remove it from both.
  7. A full test order in Stripe test mode (card `4242 4242 4242 4242`): pay, invoice in Holded, the orders page updating live, inputs, delivery, go-live, done, refund with credit note; then switch the three Stripe values to live and repeat one small real order, refunded.
  8. Backups: the nightly `pg_dump` (7 days) covers every order table, billing snapshots, the queued jobs (so scheduled reminders and deletions survive a restore) and the sealed n8n keys; the `datonum-api-data` backup to R2 covers the order files (inputs, deliverables, spend proofs) and the dumps. Invoices themselves are in Holded. Deleted files leave the off-site copy when it expires (`[n]` days).
  9. Deploy: nothing new in `deploy/github-deploy.sh`. The first deploy with this branch takes the usual pre-migration `pg_dump`, the API applies `0002_orders.sql` at start, and a failed health check restarts the previous API image on the new schema (0002 only adds tables, columns and one foreign key on `funnel_events.order_id`, whose rows are all null). The nginx change ships in the website image.
  10. CI: no new service; the existing `check` job runs the new tests (`npm test`, `npm run test:pg`, `npm run test:e2e:portal`). If the job hits its timeout, raise `timeout-minutes` (snippet: `timeout-minutes: 30` under `check:`).
  Also update "Analytics objection" SQL (Task 12) and "Launch blockers" with steps 1–6.
- [ ] **Step 4:** `CLAUDE.md`: orders, Stripe/Holded/n8n in the stack paragraph; FEATURES variables; the no-polling rule (stream, event-driven jobs, `// timer-ok:` markers, the guard test); the n8n guard rule ("all fetches to client URLs go through `worker/lib/n8nGuard.ts`").
- [ ] **Step 5:** Run `npm test`, `npm run test:pg`, `npm run build`, `npm run build:api`, `npm run test:e2e`, `npm run test:e2e:portal`, `node --test tests/deployment.test.mjs`, `npm run prelaunch`. Expected: all pass except the prelaunch items listed in Step 1.
- [ ] **Step 6:** Commit `docs: orders launch steps, processors and copy guard`.

---

## Rulings made for this revision (Ros to confirm or overrule before execution)

| # | Ruling | Why | Cost if wrong |
|---|---|---|---|
| R10 | All plan-3 tables in one new additive migration `0002_orders.sql`; `0001_init.sql` never touched, even though AB2 still allows in-place edits before the first deploy | Another branch commits on 0001; a separate file keeps the two reviewable and keeps the rollback guarantee (old image on new schema) | One extra file; none if wrong |
| R11 (revised: no polling) | Jobs are event-driven: `enqueue` inserts and calls `pg_notify('jobs', id)` in the same transaction (delivered on commit, dropped on rollback); one runner listens on a dedicated connection and wakes on a notification, on a one-shot timer set to the earliest `run_at` or lease expiry (backoff retries, scheduled order actions), at startup and on every LISTEN reconnect (full scan). Advisory lock (`Db.tryLock`) and row leases stay. No periodic sweep. **Option for Ros, default off:** `JOBS_SAFETY_SWEEP_MIN=n` adds a wake every n minutes | Ros's no-polling rule; Postgres delivers notifications only after commit, so a job is never run before its data exists; the timer covers future work exactly when it is due | Honest gap: a notification sent while the listen connection is down is lost, but the reconnect scan picks the job up; a job whose handler hung in a process that then crashed waits until the next startup or the next wake of any kind. The option closes that gap at one indexed query every n minutes. One reserved connection during a run plus one listen connection |
| R12 | Webhook on Node: path exempt from `sameOrigin` only, raw text read before parsing, `constructEvent` with 300 s tolerance, event-level dedupe in `stripe_events`, payment-level idempotency in `markPaid` | Stripe sends no Origin; any re-serialisation breaks the signature | None |
| R13 | Uploads: one file per request, 8 MiB per file (old plan: 10 MB); nginx and Hono stay at 9 MiB | The platform's body limit; raising it would loosen a limit set in plan 2b for every route | A client splits an input file over 8 MiB; board copy that says 10 MB changes |
| R14 | n8n guard (extends R8): own DNS resolution, every answer checked against a fixed block list (private, loopback, link-local, CGNAT, Docker ranges, documentation, multicast, IPv6 ULA/link-local, mapped and NAT64 forms) plus the VPS's own addresses and `datonum.com` hosts; connection pinned to the checked address via `https.request` `lookup` with SNI and certificate on the hostname; https and port 443 only; no userinfo; no redirects; 10 s and 8 MiB limits; no new dependency | The fetch now runs next to Postgres, nginx, Caddy, the n8n lab and LiteLLM; a URL check alone is open to DNS rebinding | Self-hosted n8n on a non-443 port, a raw IP or a private network can't connect; those clients upload files |
| R15 | Feature flags from build/runtime variables: `PUBLIC_FEATURES` (site build) and `FEATURES` (`.env.api`); off routes answer 404 | Tests and e2e need the features on while shipped config keeps them off; launch flips them without a code change | Two places to set; launch.md step 6 says both |
| R16 | No invoice PDFs on the volume: Holded is the store; the PDF is fetched on demand and for email 3 | One record of truth, nothing extra to retain or back up | Invoice download fails while Holded is down (503 with "Try again in a minute") |
| R17 (decided by Ros, 11 Dec) | Account deletion is refused only while an order is active (409 `active_order`); after Done it is allowed, and while the claim window (120 days after go-live) is open the client must confirm that deleting ends the right to claim the payback guarantee (`forfeitClaim`); afterwards the order rows and billing snapshot stay 6 years with `user_id` null, order files go with the user prefix, F rows are unlinked; the dormant job skips such accounts | Invoices and payment records must be kept 6 years; deleting mid-order would break delivery and refunds | A client with an active order must wait or cancel; privacy and terms wording changes (Task 16) |
| R18 | Guarantee basis frozen per line: offered when `guaranteeCovered(size, spend)` holds for the highest of the dollar-view estimate, the n8n-runs estimate or a stated monthly spend; a claim also needs Ros's checked spend proof at or above the same threshold. Spend-proof files kept until 30 days after the claim window closes (or after refund/cancel) | Same rule in the UI (the branch's conditional guarantee line) and in the claim; terms §9 asks for proof "when you ordered" | A client whose estimate is under the threshold must state spend to see the guarantee; one new privacy retention line |
| R19 | Section F lives in its own analytics tables (`order_outcomes`, `fix_outcomes`), written next to the service tables, never instead of them | An objection or account deletion must unlink analytics without breaking delivery, measuring or a claim | The same figures stored twice |
| R20 | `custom_quote_requested` is recorded only for signed-in visitors; anonymous `/custom` requests are counted in HubSpot | `/api/events` requires a session and is unthrottled for anonymous use (deferred minor) | Undercount of custom requests in `funnel_events` |
| R21 | All Stripe and Holded settings, including tax-rate, series and treasury ids, live in `.env.api`, not in `docker-compose.yml` | Test and live mode differ per value; switching must not need a commit | None |
| R22 | Stripe and Holded named with entity and location in privacy.md; DPA §5 gains one billing-only sentence instead of joining the sub-processor list | They receive billing data Datonum controls, not the client's workflows or inputs; the DPA list covers data processed for the client | Wording |
| R23 | Stripe Node SDK with its fetch HTTP client (injectable), bundled into `dist-api/server.mjs` by esbuild; Holded and VIES through the same injectable fetch; portal e2e uses a local stub server via `*_API_URL`, honoured only with `TEST_HOOKS === '1'` | Tests and e2e without network; the production artifact is what e2e runs (AL2) | Bundle grows by about 1 MB |
| R24 | n8n key at rest: AES-256-GCM via `node:crypto` with an HKDF-derived key and a versioned format; `N8N_KEY_SECRET` kept outside the server too | The Node runtime gives this directly; the version prefix allows rotation later | Losing the secret means every client reconnects |
| R25 | Payment return: one `POST /api/orders/:id/confirm-payment { sessionId }` that retrieves the session from Stripe server-side and, when it is paid and matches the order (id, session, amount, currency), runs the same `markPaid` as the webhook; idempotency on the session id (`paid_sessions`) plus a row lock on the order. The webhook stays the source of truth for everything else (expiry, failures, refunds) and for clients who close the tab | No polling of `GET /api/orders/:id`; the client sees "Payment received" at once even when the webhook is late | One Stripe API call per return; a restricted key needs read access to Checkout Sessions |
| R26 | Live updates over one SSE stream per signed-in session (`GET /api/stream`): in-process bus, events with ids/statuses/counts only, owner-scoped (admin events to admin sessions only), published after commit; the page refetches only the resource an event names, and once after a reconnect; 25 s heartbeat; at most 5 streams per user; the stream ends on sign-out, account deletion or session expiry. One API process today; a second process would forward events through `pg_notify('live')` / `listen('live')` (not built) | Ros's no-polling rule; SSE is one-way, works through nginx, Caddy and Cloudflare, and needs no new dependency | One open connection per portal tab; an nginx location (`proxy_buffering off`, `proxy_read_timeout 1h`); events published by a second process would be missed until the forwarding is built |
| R27 | Timed order actions are scheduled jobs created by the event that starts their clock (reminder at +3 days, Ros's day-60 notice per order, input deletion at +30 days after done/refund/cancel, spend-proof deletion, n8n key cleanup, unpaid-order removal); each handler re-checks its condition. The `ordersDaily` schedule is dropped; plan 2b's 03:17 run keeps only long-horizon and id-table prunes | Each action runs when it is due, not at the next daily sweep; no polling | Many future-dated job rows; a later change to a timing rule does not move jobs already queued (they run at the old time, but only act if their condition still holds) |
| R28 | n8n sync runs as a job (`POST /api/n8n/sync` → 202) and reports `started`/`progress`/`done`/`failed` on the stream; one sync per account at a time (`dedupeKey`) | A 500-workflow sync outlives a request; progress without polling | Without an open stream the page shows the result only at its next load or reconnect |
| R29 | Admin sessions receive `admin` events (order paid, inputs received, claim filed, job failed, quote accepted) on the same stream; the plan-4 back office refreshes from them instead of timers | Same rule for the back office | None in plan 3 |
| R30 | No-polling guard: a unit test fails on `setInterval` or a self-scheduling `setTimeout` in `src/` unless marked `// timer-ok:` and away from any fetch; a portal e2e fast-forwards 10 minutes with `page.clock` on each portal page and allows no `/api/` request except the open stream | Keeps the rule true after plan 3 | Existing non-data timers (sign-in countdown, Steps animation) need the marker |
| R31 | Use-case question removed: plan 3 never reads or writes `workflows.use_case`, `useCase` or `use_case_set`; catalogue E loses the `useCase` prop; the objection SQL loses its `use_case` line. The UI, route field, event and the 0001 column were removed on `site-v2-accounts` (`edd61ac`, in place under AB2) | Ros removed the question; the classifier is plan 5 (catalogue D) | None |

## Changelog vs the 9 Dec 2026 version

- Platform: Worker/D1/R2/wrangler/cron trigger replaced by the Node server, Postgres migration `0002_orders.sql`, files on `/data`, `.env.api` names and `docs/launch.md` steps. Cloudflare stays only in front of the site; R2 only as the off-site backup target.
- Money in `bigint` minor units; due dates on Europe/Madrid calendar days.
- Webhook: raw-body verification on Node, `sameOrigin` exemption, idempotency by event id and by session id.
- n8n: SSRF guard rebuilt for the VPS (R14) as its own task with a test per refused class; key sealing on `node:crypto`.
- Data capture: section E events and section F tables added, catalogue first (Task 1), objection and deletion unlink them.
- Guarantee: shown and claimable only when spend meets `GUARANTEE_MIN_SPEND`, using the branch's `guaranteeCovered`; basis frozen per line.
- Retention: account deletion with orders defined (R17); backups coverage stated.
- Feature flags stay off in code; set by `PUBLIC_FEATURES` and `FEATURES`.
- Uploads capped at 8 MiB per file, one per request (R13).
- Portal e2e specs move to `tests/portal/` (run against the `build:api` bundle).

**Second revision, 11 Dec 2026 (Ros's no-polling rule):**
- Return page: the 2-second polling of `GET /api/orders/:id` is gone; one `confirm-payment` call with `session_id={CHECKOUT_SESSION_ID}` in `success_url`, shared `markPaid` with the webhook (R25).
- New Task 3: one SSE stream per session (`GET /api/stream`), in-process bus, nginx `location = /api/stream`, `src/lib/live.ts` with reconnect and one refetch, and the no-polling guard (unit + `page.clock` e2e) (R26, R30). Every task now publishes its changes instead of expecting the page to refetch.
- Jobs: the `*/5` cron sweep is replaced by `pg_notify` on commit, a one-shot timer at the earliest due job, a startup scan and a reconnect scan; optional safety sweep off by default (R11 revised).
- Timed order actions (reminder, day-60 notice, deletions, unpaid removal, n8n key cleanup) are scheduled jobs; the daily `ordersDaily` run is dropped; R6 now emails Ros per order on day 60 (R27).
- n8n sync is a job with live progress (R28); admin lists refresh from `admin` events (R29).
- The use-case question and everything tied to it are out of plan 3 (R31).
- Tasks renumbered: 15 became 16 (live updates is Task 3).
