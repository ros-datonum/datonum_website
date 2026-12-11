# Datonum site v2, plan 3 of 4: orders, payment, invoices, delivery and the n8n connection — Implementation Plan

> **Superseded on 11 Dec 2026** by `docs/plans/2026-12-11-site-v2-plan-3-orders-and-delivery.md` (VPS + Postgres revision). Kept for history; do not execute.


> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A signed-in client orders fixes for scanned workflows, pays by card through Stripe, gets a Holded invoice, sends past inputs, receives the fixed workflow, confirms it is live, sees the measured saving, and can claim the payback guarantee; agencies can connect n8n through its API instead of uploading files.

**Architecture:** Builds on the plan-2 Worker (Hono, D1, R2, Mailer, sessions). Prices are computed only on the server from the stored scans and `src/config/pricing.ts`. Stripe Checkout (hosted) takes the payment; a verified webhook moves the order on. Holded issues the legal invoice (Verifactu) and credit notes. Work that can fail on a third party (Holded, email) goes through a `jobs` table retried by the cron trigger. Ros operates orders through an admin API; plan 4 puts the back-office screens on top of it.

**Tech Stack:** as plan 2, plus Stripe API (`stripe` SDK with the fetch HTTP client, `constructEventAsync`), Holded Invoice API, EU VIES REST API, n8n public REST API (`/api/v1`).

**Spec:**
- `PRODUCT.md` (project doc), Offer section: sizes, prices, delivery, guarantee, VAT, 60-day rule, custom quotes.
- Terms of Service `src/content/legal/terms.md` §5–§10 (payment, VAT, inputs and timing, delivery and corrections, guarantee and its measuring method, cancelling) — binding for every rule below.
- Design canvas https://claude.ai/artifact/2ku4AWNUJCyJyco54NAMje, boards **Portal** (Orders, Invoices and billing, n8n connection), **Portal-Dialogs**, **Portal-Payment**, **Portal-Delivery**, **Portal-Report-Dollars**, **Emails** (emails 3–9), **Backoffice** and **Backoffice-Refund** (for the admin API's behaviour only).
- Plan 2: `docs/plans/2026-12-09-site-v2-plan-2-accounts-and-portal.md` (its interfaces are consumed here).

## Rulings made for this plan (Ros to confirm or overrule before execution)

| # | Ruling | Why | Cost if wrong |
|---|---|---|---|
| R1 | Our own billing form and VAT logic before Checkout; Stripe Tax not used | VAT depends on a VIES check we must store for the invoice; Stripe Tax adds a per-transaction fee for 3 simple cases | Switching to Stripe Tax later touches Task 3 only |
| R2 | Volume discount applied as discounted unit amounts on each line, with "volume discount −10%" in the line description, identical in Stripe and Holded | No per-order coupons in Stripe; the invoice matches the payment line by line | Cosmetic |
| R3 | Holded is the invoice of record; Stripe receipts stay on | Verifactu compliance; Stripe can't issue Spanish invoices | — |
| R4 | Ros sets In progress, Delivered and Done by hand (admin API); the client sets Measuring by clicking "It's live" | Matches the Backoffice board ("Set the status by hand") | — |
| R5 | Working days are Mon–Fri, no holiday calendar | Simple, visible due dates; Ros can override the due date | A due date may fall on a holiday |
| R6 | The 60-day no-inputs rule closes nothing automatically: the cron emails Ros a list, and he refunds through the admin API | A refund is money leaving; keep a human on it | Ros must act on the email |
| R7 | The guarantee's spend proof is an optional provider-invoice upload in the order dialog; Ros marks it checked | Terms §9 needs "a provider invoice when you ordered" | — |
| R8 | n8n URLs must be `https`, a public hostname, no IP literals, no redirects followed | The Worker fetches a URL the client typed (SSRF) | Self-hosted n8n on a raw IP can't connect; they upload files instead |
| R9 | Refund time in copy: "within 5 working days" | The board has "[5]"; Stripe refunds are instant on our side | Ros may want another number: it is one constant, `REFUND_DAYS` |

## Global Constraints

- Branch `site-v2-orders`, cut from `site-v2-accounts`. Never push to `main`. Ros merges.
- No secrets in Git. New Worker secrets: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `HOLDED_API_KEY`, `N8N_KEY_SECRET` (32 random bytes, base64). New vars: `STRIPE_TAX_RATE_ES` (id of the 21% exclusive tax rate), `HOLDED_SERIES_ID`, `ADMIN_EMAILS`.
- The browser never sends a price. Every amount comes from `quote()` on the server, in the order's currency, frozen on the order at creation.
- Amounts are integers in minor units (cents/pence) in D1 and in Stripe; `formatPrice` only at display.
- VAT (terms §6): businesses outside the EU → no Spanish VAT, invoice note `Operación no sujeta al IVA — Art. 69.Uno.1.° Ley 37/1992`; EU businesses with a VIES-valid VAT number → no Spanish VAT, note `Inversión del sujeto pasivo`; businesses in Spain, and EU businesses without a valid number → IVA 21%. Business clients only: company name is required.
- Order statuses, in order: `paid`, `data_requested`, `in_progress`, `delivered`, `measuring`, `done`; plus `refunded` and `cancelled`. A quote not yet paid is `pending_payment`.
- Copy verbatim from the boards; "[n] working days" from `DELIVERY_DAYS`; "[Exact terms to confirm]" replaced by the guarantee line from `GUARANTEE` (`quoteView.ts`) with the spend threshold per size; "[5] working days" from `REFUND_DAYS`.
- Retention (privacy page): past inputs deleted 30 days after the order is done or refunded; the n8n API key deleted on disconnect or when the order ends, whichever comes later; invoices kept 6 years.
- Every status change is written to `order_events` (who, when, from, to, note) and emails the client where the Emails board says so.

## Review Focus

1. A Stripe webhook delivered twice, or out of order (`checkout.session.completed` after the client already landed on the return page), must create one paid order, one Holded invoice and one email 3. → Task 4 test `webhook is idempotent`.
2. An EU client whose VAT number fails VIES (or VIES is down) must be charged 21% IVA, and the order dialog must say so before payment; a VIES outage must not block the order. → Task 2 tests.
3. A client tampering with the order request (another user's workflow id, a custom-size workflow, a price field) must get 400/404, never a cheaper order. → Task 3 test `server prices only`.
4. An n8n URL like `https://10.0.0.5`, `https://localhost`, `http://n8n.acme.io`, or a host that redirects to an internal address must be refused before any key is sent. → Task 11 tests.
5. A refund must run Stripe refund, Holded credit note, status and email exactly once even if one step fails half-way; a retry continues from the failed step. → Task 8 test `refund resumes`.

---

## File structure

```
worker/
  db/migrations/0002_orders.sql   billing, orders, order_lines, order_events, files, measurements, claims, quotes, jobs, stripe_events, n8n_connections
  lib/tax.ts             taxTreatment(), VIES client
  lib/pricing.ts         serverQuote(): quote() over stored scans, minor units
  lib/stripe.ts          checkout session, refund, webhook verification
  lib/holded.ts          contact upsert, invoice, credit note, PDF
  lib/jobs.ts            enqueue/run with retries
  lib/workdays.ts        addWorkdays()
  lib/n8n.ts             URL guard, client, encryption
  lib/emails.ts          + emails 3–9
  routes/billing.ts      /api/billing
  routes/orders.ts       /api/orders/*
  routes/stripe.ts       /api/stripe/webhook
  routes/files.ts        uploads and downloads
  routes/admin.ts        /api/admin/*  (plan 4 UI)
  routes/n8n.ts          /api/n8n/*
  cron.ts                + reminders, 60-day list, input retention, jobs
src/
  pages/account/orders.astro, billing.astro, n8n.astro   (replace plan-2 empty states)
  islands/OrderDialog.ts, InputsDialog.ts
  lib/orderView.ts       timeline, status copy, payback and claim math for display
```

---

### Task 1: Billing details and the VAT rule

**Files:** Create `worker/lib/tax.ts`, `worker/routes/billing.ts`, `worker/db/migrations/0002_orders.sql` (billing table only in this task), `tests/worker/tax.test.ts`, `tests/worker/billing.test.ts`; Modify `src/pages/account/billing.astro`, `src/islands/Portal.ts`, `src/config/features.ts` (`billing: true`).

**Interfaces:**
- `taxTreatment({ country, vatId, viesValid }): { kind: 'not-subject' | 'reverse-charge' | 'spanish-vat'; ratePct: 0 | 21; note: string | null }`
- `checkVies(vatId): Promise<{ valid: boolean | null; name?: string; checkedAt: number }>` (`null` = VIES unavailable).
- `GET/PUT /api/billing { companyName, vatId, billingEmail, country, address }` → stored with `viesValid`, `viesCheckedAt`; currency default `currencyFor(country)`.

- [ ] **Step 1:** Tests: `US` → not-subject, 0%, the Art. 69 note; `GB` → not-subject (not EU); `DE` + VIES-valid → reverse-charge with `Inversión del sujeto pasivo`; `DE` + invalid → spanish-vat 21%; `DE` + VIES unavailable → spanish-vat 21% and `viesValid: null` (re-checked at order time); `ES` with any VAT id → spanish-vat 21%; VAT id normalized (spaces, dots, country prefix); company name required → 400; billing page renders the Portal board form, "Currency: GBP, set from your country".
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(billing): billing details and VAT treatment`.

### Task 2: Server quote and the order dialog

**Files:** Create `worker/lib/pricing.ts`, `worker/routes/orders.ts` (quote, create), `src/islands/OrderDialog.ts`, `src/lib/orderView.ts`, `tests/worker/orders.test.ts`, `tests/e2e/order.spec.ts`; Modify `src/islands/Portal.ts`, `src/config/features.ts` (`orders: true`).

**Interfaces:**
- `serverQuote(env, userId, workflowIds, currency): Promise<{ lines: { workflowId; name; size; unitMinor; discountPct; amountMinor }[]; subtotalMinor; discountPct; netMinor; tax: TaxTreatment; taxMinor; totalMinor; guarantee: { size; minSpend }[] }>`
- `POST /api/orders/quote { workflowIds, currency }` → that object. `POST /api/orders { workflowIds, currency, acceptTerms: true, spendProofFileId?: string }` → `{ orderId }` in `pending_payment`.

- [ ] **Step 1:** Tests: **`server prices only`**: a body with `price`/`amount` fields is ignored; another user's workflow id → 404; a `custom` or no-AI workflow → 400 `not_orderable`; 3 workflows → each line −10% in minor units, the total equals the sum of lines; `acceptTerms` missing → 400; no billing details → 409 `billing_required`; dialog renders Portal-Dialogs #2 with "[n]" filled per size, the guarantee line per size (none for L), invoice-to line with "Edit" to billing, and "Continue to payment" disabled until the box is ticked; VAT line shown when `spanish-vat` ("VAT 21%"), otherwise the treatment note in small print; spend-proof upload is optional and only offered when an S or M line is present.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(orders): server quote and order dialog`.

### Task 3: Stripe Checkout, return page and cancelling before inputs

**Files:** Create `worker/lib/stripe.ts`, `tests/worker/checkout.test.ts`, `tests/e2e/payment.spec.ts`; Modify `worker/routes/orders.ts`, `src/pages/account/orders.astro`.

**Interfaces:**
- `POST /api/orders/:id/checkout` → `{ url }`: Checkout Session, `mode: 'payment'`, one `price_data` line per order line in the order currency, `tax_rates: [STRIPE_TAX_RATE_ES]` only for spanish-vat, `customer_email`, `client_reference_id = orderId`, `success_url /account/orders?paid={orderId}`, `cancel_url /account/orders?cancelled={orderId}`, `metadata.orderId`, expires in 24 h.
- `GET /api/orders/:id` → order with lines, status, events, files, due date.
- `POST /api/orders/:id/cancel` → allowed only before any input file is uploaded (terms §10); full refund through Task 8's refund runner with reason `cancelled`.

- [ ] **Step 1:** Tests with a stubbed Stripe API: session lines and amounts equal the frozen order (Stripe total == `totalMinor`); return page states from the Portal-Payment board: paid (polls `GET /api/orders/:id` every 2 s for up to 20 s while the webhook is late, then shows "Payment received …"), cancelled ("Payment cancelled … stays in your account"), declined (`payment_intent.payment_failed`); cancel before inputs → refund job queued; cancel after inputs → 409 `inputs_received`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(orders): Stripe checkout and return page`.

### Task 4: Stripe webhook, jobs, Holded invoice and email 3

**Files:** Create `worker/routes/stripe.ts`, `worker/lib/jobs.ts`, `worker/lib/holded.ts`, `tests/worker/webhook.test.ts`, `tests/worker/holded.test.ts`; Modify `worker/lib/emails.ts`, `worker/cron.ts`, `wrangler.jsonc` (add cron `*/5 * * * *`).

**Interfaces:**
- `POST /api/stripe/webhook` (no session, no Origin check; signature via `constructEventAsync`) handles `checkout.session.completed`, `checkout.session.expired`, `payment_intent.payment_failed`, `charge.refunded`.
- `enqueue(env, kind: 'holded-invoice' | 'email' | 'holded-credit-note', payload, runAt?)`; `runDueJobs(env)` retries with backoff 1, 5, 30, 120 min, then marks `failed` and emails Ros.
- `holded.createInvoice(order, billing, tax): Promise<{ docId; number }>`; `holded.pdf(docId): Promise<ArrayBuffer>`.

- [ ] **Step 1:** Tests: **`webhook is idempotent`**: the same event twice → one `paid` transition, one invoice job, one email 3 (`stripe_events` keyed by event id); bad signature → 400 and no change; paid order goes straight to `data_requested` with `inputs_requested_at`; Holded invoice lines and tax match the order, note matches the treatment, invoice marked paid; Holded 500 → job retried, email 3 waits for the invoice and is sent with the PDF attached once it exists; email 3 copy from the Emails board with the right lines and total ex. VAT.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(orders): webhook, Holded invoice and order email`.

### Task 5: Orders page, invoices list and the inputs dialog

**Files:** Create `worker/routes/files.ts`, `src/islands/InputsDialog.ts`, `tests/worker/files.test.ts`, `tests/e2e/inputs.spec.ts`; Modify `src/pages/account/orders.astro`, `src/pages/account/billing.astro`, `src/lib/orderView.ts`.

**Interfaces:**
- `POST /api/orders/:id/inputs` multipart (`.json`, `.csv`, `.txt`; ≤10 MB each; `confirmNoPersonalData=true` required) → `{ files: { id, name, items }[] }` stored at `u/{userId}/orders/{orderId}/inputs/`; first upload sets `inputs_received_at` and the due date `addWorkdays(date, DELIVERY_DAYS[size])` (L: upper bound 21).
- `GET /api/invoices` → list; `GET /api/invoices/:id/pdf` → streams Holded PDF (owner only).
- `personalDataHints(text): ('email' | 'phone')[]` (browser-side warning, never blocks).

- [ ] **Step 1:** Tests: Orders page shows the Portal board timeline per status with dates; "We need 10–20 past inputs" card while `data_requested`; inputs dialog per Portal-Dialogs #1: "Upload files" tab, item count per file, the email-address warning on `inputs-batch-2.json`-like content, "Send N inputs" disabled until the box is ticked; fewer than 10 items → allowed with the hint "10–20 needed"; another user's order → 404; 11 MB file → 413; invoices table and PDF link; `addWorkdays` skips weekends.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(orders): orders page, invoices and inputs upload`.

### Task 6: Admin API

**Files:** Create `worker/routes/admin.ts`, `tests/worker/admin.test.ts`; Modify `worker/lib/emails.ts` (emails 5, 7).

**Interfaces (all require a session whose email is in `ADMIN_EMAILS`; others get 404):**
- `GET /api/admin/orders?status=` and `GET /api/admin/orders/:id`
- `POST /api/admin/orders/:id/status { to, note? }`: allowed moves `data_requested→in_progress`, `in_progress→delivered` (needs both deliverables), `measuring→done` (needs measurement), any → `refunded` only through the refund runner.
- `POST /api/admin/orders/:id/deliverables` multipart `fixed` (.json) + `report` (.pdf) + `testedOn: number`
- `POST /api/admin/orders/:id/measurement { weekBeforeMinor, runsBefore, weeks: { costMinor, runs }[] }`
- `POST /api/admin/orders/:id/spend-proof { checked: boolean, monthlySpendMinor }`
- `POST /api/admin/orders/:id/reminder` (email 4 again)
- `PATCH /api/admin/orders/:id { dueDate?, note? }`

- [ ] **Step 1:** Tests: non-admin → 404; disallowed transition → 409; `delivered` sends email 5 with "tested on N … same results on all N"; `done` sends email 7 with week before/after and saved per week; every change writes `order_events`; deliverables replace earlier ones and keep one version.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(admin): order operations API`.

### Task 7: Delivery, "It's live", measuring and the result

**Files:** Modify `worker/routes/orders.ts`, `worker/routes/files.ts`, `src/pages/account/orders.astro`, `src/lib/orderView.ts`, `worker/lib/emails.ts` (email 6); Create `tests/e2e/delivery.spec.ts`.

**Interfaces:**
- `GET /api/orders/:id/files/:fileId` (owner only; streams R2).
- `POST /api/orders/:id/live` → `measuring`, `live_at = now`, `measure_until = now + 7 days`; allowed only from `delivered` and within 14 days of delivery for the guarantee to apply (after that it still goes live, with `guarantee_void: 'late_go_live'`).
- `savingView(measurement, price)`: `savedPerWeek`, `paybackWeeks`, and the terms §9 sum `Σ (costPerRunBefore − costPerRunWeek) × runsWeek`.

- [ ] **Step 1:** Tests: Portal-Delivery #1 page with the import steps verbatim and both files; "It's live" → email 6 with the date 7 days on; Portal-Delivery #2 "Done" with the three figures and the payback sentence; measuring sum uses cost per run (doubling runs with the same cost per run gives the same saving per run); "Write to us" opens `mailto:hello@datonum.com` with the order number.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(orders): delivery, go-live and result`.

### Task 8: Guarantee claim and the refund runner

**Files:** Create `worker/lib/refund.ts`, `tests/worker/refund.test.ts`, `tests/e2e/claim.spec.ts`; Modify `worker/routes/orders.ts`, `worker/routes/admin.ts`, `worker/lib/holded.ts` (credit note), `worker/lib/emails.ts` (email 8).

**Interfaces:**
- `claimEligibility(order, now): { eligible: boolean; reasons: ('not-s-or-m' | 'spend-unchecked' | 'late-go-live' | 'too-early' | 'window-closed' | 'saved-enough')[] }` per terms §9 (window: day 90 to day 120 after `live_at`).
- `POST /api/orders/:id/claim { message? }` → claim row, email to Ros; `POST /api/admin/orders/:id/refund { amountMinor?, reason: 'guarantee' | 'partial' | 'cancelled' | 'no_inputs' | 'other', note? }`.
- `runRefund(env, refundId)`: steps `stripe → holded-credit-note → status → email`, each recorded; re-running continues at the first unfinished step.

- [ ] **Step 1:** Tests: Portal-Delivery #3 claim panel shows only when eligible, with the four figures and "within 5 working days" from `REFUND_DAYS`; each ineligibility reason; **`refund resumes`**: Holded fails after the Stripe refund → no second Stripe refund on retry, credit note created on retry, one email 8 with the credit note attached; partial refund amount ≤ paid; `charge.refunded` webhook for a refund we started is a no-op.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(orders): guarantee claim and refunds`.

### Task 9: Reminders, the 60-day list and input retention

**Files:** Modify `worker/cron.ts`, `worker/lib/emails.ts` (email 4, admin digest); Create `tests/worker/cron-orders.test.ts`.

- [ ] **Step 1:** Tests: email 4 sent once, 3 days after `inputs_requested_at`, only if no inputs; orders 60 days after payment without inputs appear in one daily email to `ADMIN_EMAILS` ("close and refund in full", terms §7), nothing is refunded automatically; input files are deleted 30 days after `done` or `refunded`, deliverables are kept; stale `pending_payment` orders older than 30 days are removed.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(orders): reminders and retention`.

### Task 10: Custom quotes

**Files:** Modify `worker/routes/admin.ts`, `worker/routes/orders.ts`, `worker/lib/emails.ts` (email 9), `src/pages/account/orders.astro`, `src/pages/custom.astro` (step 3 copy stays); Create `tests/worker/quotes.test.ts`.

**Interfaces:**
- `POST /api/admin/quotes { email, title, workflows, aiNodes, amountMinor, currency, deliveryDays, validUntil }` → creates the user if needed (no session), sends email 9.
- `POST /api/quotes/:id/accept` → order with one line, then the normal checkout.

- [ ] **Step 1:** Tests: email 9 fills "[$ amount]", "[n]" and "[date]" from the quote; expired quote → 410; accepting creates an order priced exactly at the quote; quotes appear under Orders as "Quote · valid until …".
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(orders): custom quotes`.

### Task 11: n8n API connection

**Files:** Create `worker/lib/n8n.ts`, `worker/routes/n8n.ts`, `src/pages/account/n8n.astro`, `tests/worker/n8n.test.ts`, `tests/e2e/n8n.spec.ts`; Modify `src/islands/Portal.ts`, `src/islands/InputsDialog.ts` ("Pick from n8n"), `src/config/features.ts` (`n8n: true`), the report's dollar view (runs read from executions).

**Interfaces:**
- `checkN8nUrl(raw): { ok: true; origin: string } | { ok: false; reason: 'not-https' | 'ip-literal' | 'private-host' | 'bad-url' }`; fetches use `redirect: 'manual'` and treat any 3xx as an error.
- Key at rest: AES-GCM with a key derived from `N8N_KEY_SECRET`, random 12-byte IV per write; never returned by any endpoint.
- `PUT /api/n8n { url, apiKey }` (tests with `GET /api/v1/workflows?limit=1`), `POST /api/n8n/sync`, `DELETE /api/n8n`; `GET /api/n8n/executions?workflowId=` (last 50, id + date); `POST /api/orders/:id/inputs/from-n8n { executionIds }` (10–20) saves execution input data as input files after the same consent checkbox.
- Sync: list workflows, fetch each, `sanitizeWorkflow` → `scanWorkflow` → upsert with `source: 'n8n'`; a stored n8n workflow whose hash changed shows "Changed in n8n after the scan. Scan again"; workflows with no AI nodes are counted for "Show N workflows from n8n with no AI nodes"; runs per month = executions in the last 30 days.

- [ ] **Step 1:** Tests: URL guard refuses `http://`, `https://10.0.0.5`, `https://[::1]`, `https://localhost`, `https://foo.internal`, and a 302 from the n8n host; the stored key column never equals the plaintext and decrypts back; a wrong key → "We couldn't read your workflows with this key"; sync upserts and marks changed workflows; disconnect deletes the key and keeps the scans; the key is deleted when the last active order ends if the client disconnected earlier (privacy rule); n8n connection page copy verbatim, with the read-only advice.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(n8n): API connection, sync and input picking`.

### Task 12: Copy guard, legal check and launch steps

**Files:** Modify `tests/unit/launch-guard.test.ts`, `docs/launch.md`, `CLAUDE.md`, `.env.example`, `src/content/legal/privacy.md` (only where a stated retention or processor is now wrong).

- [ ] **Step 1:** Guard: remove `n8n API` from `PROMISES`; add a test that no shipped portal copy contains `[n]`, `[5]`, `[$ amount]` or `[Exact terms to confirm]`.
- [ ] **Step 2:** Re-read privacy, DPA and terms §5–§10 against the built behaviour; fix only copy that no longer matches, and list each change in the commit message.
- [ ] **Step 3:** `docs/launch.md` §"Orders": Stripe live keys, webhook endpoint `https://datonum.com/api/stripe/webhook` with the four events, the 21% exclusive tax rate; Holded API key, invoice series, payment account; confirm ROI registration with the gestor before the first EU invoice; `ADMIN_EMAILS`; a full test order in Stripe test mode end to end (pay, invoice in Holded, inputs, delivery, go-live, done, refund) before switching to live keys.
- [ ] **Step 4:** Run `npm test`, `npm run test:e2e`, `npm run build`, `npm run prelaunch`.
- [ ] **Step 5:** Commit `docs: orders launch steps and copy guard`.
