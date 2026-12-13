# Datonum site v2, plan 3b: private clients, no volume discount, VIES proof, automatic never-live close, plan 3 carries — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Private persons can order (with the EU consumer rules that come with it: final prices, the consent to start at once, a withdrawal function), the volume discount is gone, VIES answers are kept as proof and re-checked by event, an order that never goes live closes itself at day 14, and the plan 3 carries C1–C8 are closed, so plan 4 builds on a finished order and billing core.

**Execution order:** 1, 2, 3, 4, 5, 6, 8, 9, 7, 10, 11. Task 1 changes shapes the others touch (it goes first); 2 → 3 → 4 → 5 → 6 depend on each other in that order; 8 and 9 depend only on Task 1 and may run in parallel with 4–6 if the controller wants (both edit `worker/lib/emails.ts`, so merge them one at a time); 7 needs Task 2's tax constant; 10 is independent; 11 is last because legal text states what the code does. **Model guidance:** strongest model for 2, 3, 4, 6, 8, 9 (money, tax, legal state, refunds); mid for 1, 5, 7, 11 (wide but mechanical removal, UI, docs and legal prose); cheaper for 10 (small carries).

**Architecture:** No new subsystem. The billing row gains a buyer kind (`business` | `private`); `taxTreatment` takes it, with the private-outside-the-EU rule behind one constant in a new pure module `src/config/tax.ts`. The order freezes the buyer kind in `billing_snapshot` and records the consumer's consent on the order row; a consumer withdraws through a dedicated owner route that reuses `transition`, `queueRefund` and the email job. VIES gets our own VAT number as requester so it returns a consultation number, stored with the answer; an unanswered check on save queues a one-shot `vies-check` job with a fixed backoff. The never-live close and its reminder are two `order-timer` actions queued in `onTransition` on `delivered`, sharing one close helper with the admin route. The refund carries change `runRefund`, the Stripe webhook and the admin API only.

**Tech Stack:** unchanged from plan 3 (Node 22, Hono, Postgres 17 / PGlite, Vitest, Playwright, Stripe Node SDK, Holded API v2, VIES REST API). No new dependency.

**Spec:**
- `docs/plans/2026-12-13-site-v2-plan-3b-requirements.md` — Ros's decisions of 11 and 13 Dec 2026 and the carries. Binding.
- `docs/plans/2026-12-11-site-v2-plan-3-rulings.md` — rulings QA1–QA44 and carries C1–C9; current truth where they differ from the plan 3 text.
- `docs/plans/2026-12-11-site-v2-plan-3-orders-and-delivery.md` — interfaces built by plan 3 (Tasks 4–12).
- `CLAUDE.md` (repo), `src/content/legal/{terms,privacy,dpa,data-terms}.md`, `docs/data-catalogue.md`.
- EU law the requirements lean on: Directive 2011/83/EU arts. 6(1)(e), 8(7)(b), 14(3), 16(a) (Spanish TRLGDCU arts. 20, 60, 98.8, 103.a, 108.3), and art. 11a (the "withdrawal function", added by Directive (EU) 2023/2673, applies to every distance contract made through an online interface from 19 June 2026).

## Global Constraints

- Branch `site-v2-plan3b` (cut from `site-v2` at 9c80326). Never push to `main`; the controller merges into `site-v2`.
- **No polling.** Every timer is a job queued on an event (`onTransition`, a save, a withdrawal), never a periodic sweep. Every `setInterval(`/`setTimeout(` in `src/` carries `// timer-ok: <reason>` (`tests/unit/no-polling.test.ts`). The UI decides "still possible?" from the page-load time or a stream event, never on a timer.
- Tokens only in components (`src/styles/tokens.css`); no literal hex or font-family; no pills, no eyebrows, no glow; teal is the only action colour, one primary button per view; WCAG AA in both themes; keyboard-reachable controls.
- Client copy: US English, company voice "we", reader "you", short plain sentences, no hype, no "not X, it's Y" hooks, no invented proof or numbers. Every new client string in this plan is marked **humanizer pass by controller before dispatch**; implementers use the controller's humanized version, not the draft below.
- Legal text states exactly what the code does. Nothing is collected outside `docs/data-catalogue.md`; new fields go there first (Task 2 step 1).
- Migrations: `0002_orders.sql` has never been deployed (`git log main -- worker/db/pg/0002_orders.sql` and the same on `origin/main` print nothing on 13 Dec 2026), so this plan edits it in place (decision: one schema for plan 4 to read, no throwaway `alter`s). Task 1 and Task 2 re-run that check first; if either prints a commit, stop and put the change in `worker/db/pg/0003_plan3b.sql` instead (additive: new nullable columns, `alter column company_name drop not null`, the check constraint `not valid`). `0001_init.sql` is never edited.
- Money in integer minor units; the browser never sends a price; tax per line (`taxForLines`), the same in Stripe and Holded.
- Feature flags stay off in committed config (`PUBLIC_FEATURES`, `FEATURES`).
- Ros is registered in ROI/VIES with a Spanish NIF-IVA: never ask. New env name `DATONUM_VAT_ID` (name only in `.env.api.example`; value on the VPS). Missing, VIES checks still run, without a consultation number.
- Spanish VAT for private persons outside the EU is charged (21%) until the gestor answers; flipping it is one constant, `PRIVATE_NON_EU_RULE` in `src/config/tax.ts`, plus its note text, which stays a `[Gestor: …]` placeholder that `npm run prelaunch` lists.
- Out of scope: back-office screens (plan 4), classifier (plan 5), deploy and launch beyond `docs/launch.md` edits, `.github/`, Dockerfiles. No Russian or sanctioned products or services.

## Review Focus

1. A private person's order placed without the withdrawal consent — from a stale page, a direct API call, or the custom-quote accept path — must be refused (400 `withdrawal_consent_required`), and a business order must never need it. → Task 4 tests `private order needs consent` and `quote accept needs consent`.
2. A billing row switched from business to private (or private to business) between the dialog's preview and order creation must freeze the treatment and buyer of the row at creation, and a private row must never carry a VAT ID, VIES answer or consultation number (a stray `vatId` in a private PUT is dropped). → Task 2 test `switching to private clears the VAT fields`; Task 4 test `order freezes the buyer at creation`.
3. "It's live" clicked while the day-14 close runs must give exactly one outcome — `measuring` with email 6, or `done` with the close email — never both, and the losing click gets a clear message. → Task 8 test `live races the close` (in `tests/worker/pg-concurrency.test.ts`).
4. A withdrawal after delivery, after day 14, twice in two tabs, or on a business order must be refused, and a valid one must give one cancel, at most one refund and one acknowledgement. → Task 6 tests `withdraw window` and `withdraw twice`.
5. A Stripe refund that fails after its credit note was approved must never lead to a second credit note: the admin refund route refuses while an un-retried failed refund holds a credit note, and the retry reuses it. → Task 9 tests `no second credit note` and `retry reuses the credit note`.

---

## Open decision for Ros: how the site shows prices to individuals (requirement A4)

The site shows list prices "ex. VAT" (`Pricing.astro` total, the scan total in `ScanBlock.ts`, `llms.txt`, the portal's "One-time, ex. VAT."). EU and Spanish consumer rules (Directive 2011/83 art. 6(1)(e); TRLGDCU arts. 20 and 60) expect a consumer to see the final price, taxes included, wherever the offer states a price. The order dialog already shows the total incl. VAT.

| Option | What changes | For | Against |
|---|---|---|---|
| **A. Note only** | Each "ex. VAT" label gets "Individuals pay 21% VAT on top." | Smallest change; the ICP (businesses) sees nothing new | The consumer still doesn't see the figure they pay; weakest against art. 20 TRLGDCU |
| **B. Both figures (recommended)** | The ex.-VAT price stays the headline; one muted line under the price card total and the scan total gives the private price incl. VAT ("Individuals: $240.79 incl. 21% VAT"); a FAQ entry "Do prices include VAT?"; `llms.txt` and terms §5 say the same | The consumer sees their final price next to every offer price; businesses keep the number they compare; follows the currency switch; no new control | One more line on two surfaces; odd-looking cents ($240.79); the step cards' "From $199" teaser stays ex. VAT (it sits on the same page as the price card) |
| **C. Business / private switch** | A second switch on the price card flips every price between ex. and incl. VAT | Cleanest single figure | Breaks the design rule "one switch, on the price card" (CLAUDE.md); no board for it; a consumer who never touches it still sees ex.-VAT prices, so the gap stays by default |

**Recommendation: B.** It is the only option that shows a consumer the final price by default without hiding the B2B number. Task 7 implements B. **If Ros picks A:** Task 7 drops `privateGrossMinor`, the `data-q="private"` lines and the FAQ figure, and adds the note string in their place; terms §5 text in Task 11 changes to the A wording. **If Ros picks C:** Task 7 is replaced by a design task (a board first: the switch, its storage next to `currency` in `src/lib/currencyChoice.ts`, its effect on `[data-price-size]`), and CLAUDE.md's "one switch" rule is amended by Ros.

## Gestor questions (tax; only the gestor can answer)

Each open answer is a `[Gestor: …]` placeholder in shipped copy or a named constant, so `npm run prelaunch` fails until it is settled (Task 11 adds `Gestor:` to the guard's pattern).

1. **Art. 69.Dos LIVA, private persons outside the EU.** Our service: a person changes a copy of the client's n8n workflow, tests it and delivers the file and a report. Is that a service in art. 69.Dos (consultancy, engineering, data processing, information) so a private person outside the EU is *not subject* to Spanish VAT? If yes: the exact invoice note (placeholder `PRIVATE_NON_EU_NOTE = 'Operación no sujeta al IVA — [Gestor: article for private clients outside the EU]'` in `src/config/tax.ts`) and the Holded tax key (if any). Default until answered: 21% Spanish VAT.
2. **Electronically supplied service?** Is the service an "electronically supplied service" (art. 69.Tres.4 / 70.Uno.4 LIVA)? If yes, EU individuals are taxed in their own country above the €10,000 EU-wide threshold (OSS), and some non-EU countries tax them too. Default: no (human work, delivered by download); 21% Spanish VAT for EU individuals.
3. **Invoices to private persons under Verifactu.** Can Holded issue a full invoice (F1) to a private person with name and address and no NIF, or must we collect a DNI/NIF for Spanish individuals, or issue simplified invoices (F2, up to €400) for S orders? Default: full invoice, no ID (requirement A5). A "yes, collect an ID" answer adds one optional field to the private form (a new catalogue field first).
4. **Foreign VAT/GST registration.** Do B2C sales to private persons outside the EU (UK, Switzerland, Norway, Australia, US states) create a registration duty for us at our volume? Default: no action.
5. **Tax key for 0% sales.** The open launch check on `TAX_KEYS` (`worker/lib/holded.ts`: dedicated 0% keys for models 303/349) now also covers a not-subject private sale, if question 1 is answered yes.
6. **Withdrawal with part of the price kept.** When a consumer withdraws after inputs and we keep a proportionate share, is a partial credit note (factura rectificativa) for the refunded part the right document, as for any partial refund today?

---

## File structure

```
src/config/pricing.ts              − DISCOUNTS, DISCOUNTS_CONFIRMED (Task 1)
src/config/tax.ts                  NEW: SPANISH_VAT_PCT, PRIVATE_NON_EU_RULE, PRIVATE_NON_EU_NOTE (Task 2)
worker/db/pg/0002_orders.sql       − discount_pct (Task 1); billing kind/full_name/vies_request_id, orders consent/withdrawal columns (Task 2)
worker/lib/tax.ts                  taxTreatment with buyer kind; checkVies with requester and request id (Tasks 2, 3)
worker/routes/billing.ts           private persons; VIES re-check rules; queues vies-check (Tasks 2, 3)
worker/lib/viesJob.ts              NEW: the `vies-check` job (Task 3)
worker/lib/orders.ts               ensureVies C7, consent on insertOrder, ALLOWED in_progress→cancelled, onTransition go-live timers (Tasks 3, 4, 6, 8)
worker/lib/neverLive.ts            NEW: closeNeverLive shared by admin and the timer (Task 8)
worker/lib/withdrawal.ts           NEW: withdrawOrder and its emails (Task 6)
worker/lib/orderTimers.ts          go-live-reminder, never-live-close, withdrawal-refund-due (Tasks 6, 8)
worker/lib/refund.ts               C1 retry, C3 re-checks, reason `withdrawal` (Tasks 6, 9)
worker/routes/stripe.ts            C2 (Task 9)
worker/routes/admin.ts             never-live via the helper; refund guard and retry route (Tasks 8, 9)
worker/lib/holded.ts               person contact (Task 4)
worker/lib/emails.ts               email 3 consumer block, withdrawal, go-live, close, C1/C2 admin copy, C8 (Tasks 4, 6, 8, 9, 10)
src/lib/orderView.ts               buyer fields, consent constant, withdraw card, go-live deadline, C8 copy (Tasks 1, 4, 5, 6, 8, 10)
src/lib/billingView.ts             private form copy, tax lines (Tasks 2, 3, 5)
src/islands/Billing.ts, OrderDialog.ts, Orders.ts, InputsDialog.ts   UI (Tasks 5, 6, 10)
src/components/v2/Pricing.astro, Faq.astro, src/islands/ScanBlock.ts, PricingQuote.ts, src/pages/llms.txt.ts   prices (Tasks 1, 7)
src/content/legal/*.md, docs/data-catalogue.md, docs/launch.md, CLAUDE.md, tests/unit/launch-guard.test.ts   (Tasks 2, 11)
```

---

### Task 1: Remove the volume discount (B)

**Decision (requirement B):** remove every discount field, not just set it to 0. Why: 0002 is not deployed, so dropping `orders.discount_pct` and `order_lines.discount_pct` costs nothing; every test that asserts discount behavior has to change either way; and Ros's future discount is "on the invoice as a whole", a different shape (an order-level amount) from a per-line percent, so a zeroed per-line field would invite the wrong reuse. `subtotalMinor` and `unitMinor` stay: they mean list price, and an invoice-level discount would make them differ from `netMinor` again.

**Files:**
- Modify: `src/config/pricing.ts`, `worker/lib/pricing.ts`, `src/lib/quoteView.ts` (remove `lineAmount`), `src/lib/orderView.ts` (`ServerQuoteLine`, `ServerQuote`, `OrderDetail` lose `discountPct`; `ORDER_COPY.noDiscount` and `OrderDialogView.discount` go), `src/islands/OrderDialog.ts` (the discount row goes), `src/lib/scanner/summary.ts` (`Quote` loses `discountPct` and `subtotal`), `src/lib/scanView.ts` (`discountNote` goes), `src/islands/ScanBlock.ts` (the `disc` sub-line goes), `src/lib/portalView.ts` (`selectionLine` without discount parts), `src/islands/Portal.ts` (comment), `src/components/v2/Faq.astro`, `worker/db/pg/0002_orders.sql`, `worker/lib/orders.ts`, `worker/lib/quotes.ts`, `worker/lib/stripe.ts`, `worker/lib/holded.ts`, `worker/lib/refund.ts` (`mirror`), `worker/routes/orders.ts`, `worker/routes/admin.ts`, `docs/data-catalogue.md` (section E: the word "discount" and the `discountPct` row), `docs/launch.md` §1 (lines 14–15), `tests/unit/launch-guard.test.ts` (the `the volume discount is confirmed` test goes)
- Test: the existing tests listed by `grep -rln -i discount tests` (orderView, summary, scanView, portalView, ordersPage, launch-guard, orders, checkout, holded, quotes, schema-orders, admin, cron, facts, jobs, pg-concurrency, refund, `tests/portal/order.spec.ts`)

**Interfaces:**
- Produces: `ServerQuoteLine = { workflowId; name; size; unitMinor; amountMinor; taxMinor; guarantee }` with `amountMinor === unitMinor`; `ServerQuote = { lines; subtotalMinor; netMinor; tax; taxMinor; totalMinor }` with `subtotalMinor === netMinor`; scanner `Quote = { lines; total; custom }`; `selectionLine` → `"2 selected · $1,380"`. Funnel props lose `discountPct`. Stripe and Holded lines have no description.

- [ ] **Step 1:** Re-run the 0002 deploy check (Global Constraints). Then change the tests first: `summary.test.ts` — five S workflows total exactly `5 × 199` in USD and `quote()` has no `discountPct`; `orderView.test.ts` — `orderDialogView` has no `discount` key and the quote with 5 lines has `netMinor === subtotalMinor`; `portalView.test.ts` — `selectionLine(3, q, 'USD') === '3 selected · $2,070'` for three M; `orders.test.ts` `server prices only` — 5 lines each `amountMinor === unitMinor`; `holded.test.ts` and `checkout.test.ts` — no line carries a description; `schema-orders.test.ts` — `orders` and `order_lines` have no `discount_pct` column; FAQ test (`tests/e2e` or unit, wherever the FAQ copy is asserted) — no "% off".
- [ ] **Step 2:** Run `npm run test:unit && npm run test:worker`. Expected: FAIL on the changed assertions.
- [ ] **Step 3:** Remove the discount everywhere above. FAQ answer becomes exactly: "Upload them together. Each workflow gets its own size and price, even when workflows call each other. For more than 10 at once, send a custom-size request." The order dialog loses its discount row (a board deviation: Task 11 lists it in `docs/launch.md` "Changes from the boards").
- [ ] **Step 4:** Run `npm run test:unit && npm run test:worker && npm run test:e2e:portal -- order`, then `grep -rn -i 'discount' src worker tests docs/data-catalogue.md docs/launch.md`. Expected: all PASS; grep prints nothing.
- [ ] **Step 5:** Commit `feat(pricing): remove the volume discount (Ros, 11 Dec 2026)`.

### Task 2: Catalogue, schema and the private-person tax rule; billing for private persons (A1, A2, A6 catalogue)

**Files:**
- Create: `src/config/tax.ts`
- Modify: `docs/data-catalogue.md` (first), `worker/db/pg/0002_orders.sql`, `worker/lib/tax.ts`, `worker/routes/billing.ts`, `worker/lib/pricing.ts` (`BillingRow`, `loadBilling`), `worker/lib/orders.ts` (`BillingSnapshot`), `src/lib/api.ts` (`Billing`, `BillingInput`, `getBilling`, `ApiErrorCode` + `name_required`), `src/lib/billingView.ts` (`taxLine`, `saveError`)
- Test: `tests/worker/tax.test.ts`, `tests/worker/billing.test.ts`, `tests/worker/schema-orders.test.ts`, `tests/unit/billingView.test.ts`, `tests/unit/api.test.ts`

**Interfaces:**
- `src/config/tax.ts` (pure, imported by the API and the browser):
  `export const SPANISH_VAT_PCT = 21;`
  `export const PRIVATE_NON_EU_RULE: 'spanish-vat' | 'not-subject' = 'spanish-vat';` (gestor question 1; one-line flip)
  `export const PRIVATE_NON_EU_NOTE = 'Operación no sujeta al IVA — [Gestor: article for private clients outside the EU]';`
- `export type BuyerKind = 'business' | 'private';` (in `src/lib/orderView.ts`, shared).
- `taxTreatment(i: { kind: BuyerKind; country: string; vatId: string | null; viesValid: boolean | null }): TaxTreatment` — business: unchanged; private in the EU (Spain included): `spanish-vat` 21, note null; private outside the EU: `PRIVATE_NON_EU_RULE === 'not-subject' ? { kind: 'not-subject', ratePct: 0, note: PRIVATE_NON_EU_NOTE } : spanish-vat 21`. A private buyer ignores `vatId`/`viesValid`.
- Schema (0002, in place): `billing.kind text not null default 'business' check (kind in ('business','private'))`, `billing.full_name text`, `billing.company_name` nullable, `billing.vies_request_id text`, and `check ((kind = 'business' and company_name is not null) or (kind = 'private' and full_name is not null and company_name is null and vat_id is null and vies_valid is null and vies_request_id is null))`; `orders.withdrawal_consent_at bigint`, `orders.withdrawal_consent_version text`, `orders.withdrawn_at bigint` (filled by Tasks 4 and 6).
- `PUT /api/billing` body: `{ kind?: 'business' | 'private' (default 'business'), companyName?, fullName?, vatId?, billingEmail, country, addressLine1, addressLine2?, city, postcode, region? }`. Business: `companyName` required (400 `company_required`). Private: `fullName` required (400 `name_required`, max 200, cleaned like company name); `companyName` and `vatId` are dropped (stored null), no VIES call, `vies_*` null. `GET /api/billing` returns `kind`, `fullName`, `viesRequestId` too.
- `BillingRow` / `BillingSnapshot` gain `kind: BuyerKind`, `fullName: string | null`, `viesRequestId: string | null`; `companyName: string | null`.
- `buyerName(s: { kind?: BuyerKind; companyName: string | null; fullName: string | null }): string` in `src/lib/orderView.ts` (company for a business, full name for a private person; a snapshot without `kind` is a business).
- `getBilling()` treats a body as saved when it has `billingEmail` (today it needs `companyName`, which would hide a private row).

- [ ] **Step 1:** Catalogue first: in `docs/data-catalogue.md` add to section I a "Billing details" bullet: the `billing` row and the snapshot frozen on each order — buyer kind (`business`, `private`), company name (business) or full name (private), VAT number (business, optional), the VIES answer with its check time and consultation number (`vies_request_id`, proof of the check), billing email, address, country, currency; purpose: invoice and keep tax records; kept with the order and billing records (6 years) on orders, deleted with the account otherwise. Add the order fields `withdrawal_consent_at`, `withdrawal_consent_version` (a private person asked us to start within the withdrawal period, and which wording they saw) and `withdrawn_at` (when a private person withdrew); kept with the order (6 years). Add `withdrawal` to the refund reasons in sections E and I. Change section D's "company name and country from billing" to "company or full name and country from billing".
- [ ] **Step 2:** Write the failing tests. `tax.test.ts`: `private in Spain pays IVA` (`ES` → spanish-vat 21); `private in the EU pays IVA` (`DE`, even with `vatId` and `viesValid: true` passed → spanish-vat 21); `private outside the EU follows the constant` (`US` → spanish-vat 21 with `PRIVATE_NON_EU_RULE` as shipped; with the rule mocked to `'not-subject'` → not-subject 0 and `PRIVATE_NON_EU_NOTE`); every existing business case unchanged with `kind: 'business'`. `billing.test.ts`: `private save` (kind private, fullName, no company → 200, `companyName` null, `tax.kind` spanish-vat, no VIES call recorded by the stub); `private needs a name` (→ 400 `name_required`); `switching to private clears the VAT fields` (a business row with `vatId` and `viesValid: true`, then a private PUT that also sends `vatId: 'DE123456789'` → stored `vatId`, `viesValid`, `viesCheckedAt`, `viesRequestId` all null, no VIES call); `business still needs a company` (400 `company_required`); `bad kind` (`kind: 'person'` → 400 `bad_request`). `schema-orders.test.ts`: inserting `kind='private'` with a `company_name` fails the check; the three order columns exist. `billingView.test.ts`: `saveError('name_required')` → `{ text: 'Add your full name.', field: 'fullName' }`. `api.test.ts`: `getBilling` returns a private body (no `companyName`).
- [ ] **Step 3:** Run `npm run test:worker -- tax billing schema-orders && npm run test:unit -- billingView api`. Expected: FAIL.
- [ ] **Step 4:** Implement. The billing route's VIES block runs only for `kind === 'business'`. `orders.ts` `BillingSnapshot` = the row's fields + `tax`; `insertOrder` already spreads the row, so the snapshot carries `kind`, `fullName`, `viesRequestId` with no further change. Every reader of `billingSnapshot.companyName` (`worker/lib/holded.ts`, `worker/routes/admin.ts` list SQL `coalesce(billing_snapshot->>'companyName', billing_snapshot->>'fullName')` and detail, `worker/routes/orders.ts` detail) switches to `buyerName` here, so no later server task meets a null company. The order dialog's `invoiceTo` changes with `DialogBilling` in Task 5. Copy (humanizer pass by controller before dispatch): `saveError('name_required')` → "Add your full name."; private `bad_request` → "Fill in your name, email, address, city, postcode and country."
- [ ] **Step 5:** Run the Step 3 commands plus `npm run test:worker`. Expected: PASS.
- [ ] **Step 6:** Commit `feat(billing): private persons, buyer kind and the private VAT rule`.

### Task 3: VIES — consultation number, re-check on save, event-driven re-check job, C7 (C)

**Files:**
- Create: `worker/lib/viesJob.ts`, `tests/worker/vies.test.ts`
- Modify: `worker/lib/tax.ts` (`checkVies`), `worker/env.ts`, `worker/server.ts` (`DATONUM_VAT_ID`), `tests/worker/env.ts`, `.env.api.example`, `worker/routes/billing.ts`, `worker/lib/orders.ts` (`ensureVies`), `worker/lib/jobs.ts` (`JobKind` + `'vies-check'`), `worker/index.ts` or wherever job modules are imported for registration, `src/lib/billingView.ts` (`taxLine`), the VIES stub in `tests/worker/helpers.ts` and `tests/portal/stubs.mjs`
- Test: `tests/worker/vies.test.ts`, `tests/worker/billing.test.ts`, `tests/worker/orders.test.ts`, `tests/unit/billingView.test.ts`

**Interfaces:**
- `checkVies(env: Pick<Env, 'OUTBOUND' | 'DATONUM_VAT_ID'>, vatId: string): Promise<{ valid: boolean | null; checkedAt: number; requestId: string | null }>` — when `DATONUM_VAT_ID` is set (e.g. `ES12345678Z`), the request body adds `requesterMemberStateCode: 'ES'` and `requesterNumber: '12345678Z'` (prefix split off); `requestId` is the answer's `requestIdentifier` when it is a non-empty string of at most 64 characters, else null.
- Env: `DATONUM_VAT_ID: string` (`''` when unset), honoured in production (not test-only).
- Billing save rule (C1): VIES is asked for a business with an EU non-ES `vatId` unless the stored row has the same country and number **and** `vies_valid === true` (a stored `false` or `null` is asked again on every save). The stored `vies_request_id` and `vies_checked_at` go with the answer; a reused `true` keeps its stored id and time.
- `VIES_RECHECK_MS = [5 * MIN, 30 * MIN, 2 * HOUR, 12 * HOUR] as const` in `worker/lib/viesJob.ts`.
- Job `vies-check`, payload `{ userId, vatId, attempt }`, `dedupeKey 'vies:{userId}:{attempt}'`. The billing save becomes one transaction: `cancelJobs(db, 'vies:{userId}:')`, the upsert, and — when the answer was null — `enqueue` of attempt 0 at `now + VIES_RECHECK_MS[0]`; the `billing` event is published after it commits. Handler `runViesCheck(env, payload)`: loads the row; does nothing unless `kind = 'business'`, `vat_id = payload.vatId` and `vies_valid is null`; asks VIES; an answer → `update billing set vies_valid, vies_checked_at, vies_request_id where user_id = ? and vat_id = ? and vies_valid is null` and, when a row changed, `publish(userId, { type: 'billing', change: 'saved' })`; no answer and `attempt + 1 < VIES_RECHECK_MS.length` → enqueue `attempt + 1` at `now + VIES_RECHECK_MS[attempt + 1]`; no answer on the last attempt → `console.error` with the user id only, nothing else (the order path still refuses, QA44).
- `ensureVies` (C7): stores `vies_request_id` with the answer; after reloading the row, if the reloaded row is a business with an EU non-ES `vatId` and `viesValid === null`, throw `QuoteError(503, 'vies_unavailable')`.

- [ ] **Step 0:** Confirm the VIES REST field names against the published OpenAPI (VIES "Technical information" page, `check-vat-number`): requester fields and `requestIdentifier`. If the names differ, use the published ones and record them in the `checkVies` doc comment; the interface above does not change.
- [ ] **Step 1:** Failing tests. `vies.test.ts`: `requester and request id` (with `DATONUM_VAT_ID='ES12345678Z'` the stub sees `requesterMemberStateCode: 'ES'`, `requesterNumber: '12345678Z'`, and a `requestIdentifier: 'WAPIAAAAW1234567'` answer is returned as `requestId`); `no requester without our number` (empty env → no requester fields, `requestId` null); `recheck answers later` (save while the stub is down → row null and one queued `vies:{u}:0` at +5 min; stub up; `runDueJobs` at +5 min → row `true` with the request id, one `billing` event published); `recheck backs off` (stub down: jobs at +5 min, +30 min, +2 h, +12 h, then none, each run asks VIES once); `recheck ignores a changed number` (a queued job, then a save with another number → the old job cancelled, a job run with the old payload writes nothing); `a save cancels the old recheck` (two saves while down → one queued job). `billing.test.ts`: `a stored false is checked again` (stored false, same number saved → VIES asked, stored `true` now); `a stored true is kept` (same number → not asked, request id kept). `orders.test.ts`: `C7 reloaded row still unknown` (the stub answers, but a concurrent save sets the row back to null before the reload → 503 `vies_unavailable`, no order). `billingView.test.ts`: new `taxLine` copy below.
- [ ] **Step 2:** Run `npm run test:worker -- vies billing orders && npm run test:unit -- billingView`. Expected: FAIL.
- [ ] **Step 3:** Implement. `.env.api.example` gains, after `N8N_DENY_IPS`: `# Our own EU VAT number (Spanish NIF-IVA, e.g. ES12345678Z). Sent to VIES as the requester so each check returns a consultation number we keep as proof.` / `DATONUM_VAT_ID=`. Copy (humanizer pass by controller before dispatch): `taxLine` null case → "We couldn’t check your VAT number just now. We’ll try again in a few minutes."; false case → "VIES doesn’t list that VAT number, so 21% Spanish VAT applies. Correct it, or save again to check it again."
- [ ] **Step 4:** Run the Step 2 commands, then `npm run test:pg`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(vies): consultation number, re-check on save and by event, C7`.

### Task 4: Private orders on the server — consent, snapshot, Holded person, email 3 (A3 consent, A5)

**Files:**
- Modify: `src/lib/orderView.ts` (consent constant, `OrderDetail` buyer fields), `worker/routes/orders.ts` (POST `/`, GET), `worker/routes/quotes.ts`, `worker/lib/quotes.ts` (`acceptQuote`), `worker/lib/orders.ts` (`insertOrder`, `Order`, `ORDER_FIELDS`), `worker/lib/holded.ts` (`contactBody`, `contact_name`), `worker/lib/invoiceJob.ts` (email 3 data), `worker/lib/emails.ts` (`orderConfirmedEmail`), `src/lib/api.ts` (`createOrder`, `acceptQuote` bodies; `ApiErrorCode` + `withdrawal_consent_required`)
- Test: `tests/worker/orders.test.ts`, `tests/worker/quotes.test.ts`, `tests/worker/holded.test.ts`, `tests/worker/emails.test.ts`, `tests/unit/orderView.test.ts`

**Interfaces:**
- Consumes: Task 2's `BuyerKind`, `buyerName`, snapshot fields.
- `export const WITHDRAWAL_DAYS = 14;` and `export const WITHDRAWAL_CONSENT = { version: '2026-12-13', text: '<the consent sentence below>' } as const;` in `src/lib/orderView.ts`.
- `POST /api/orders` body adds `withdrawalConsent?: string`. When the account's billing row is `private`, `withdrawalConsent` must equal `WITHDRAWAL_CONSENT.version`, else 400 `withdrawal_consent_required` (before VIES and before the quote). A business order ignores the field.
- `POST /api/quotes/:id/accept` now reads a body `{ acceptTerms: true, withdrawalConsent?: string }`: no `acceptTerms` → 400 `terms_required` (closes the existing gap: `accepted_terms_at` was set with no checkbox); private without the consent → 400 `withdrawal_consent_required`. The price is still never read from the body.
- `insertOrder(db, { …, withdrawalConsentVersion: string | null })` writes `withdrawal_consent_at = now` and the version when not null.
- `Order` gains `withdrawalConsentAt`, `withdrawalConsentVersion`, `withdrawnAt`. `OrderDetail` gains `buyerKind: BuyerKind`, `buyerName: string` (replacing `companyName`), `withdrawnAt: number | null`. `GET /api/orders` answers `{ orders, quotes, buyer: BuyerKind | null }` (the current billing row's kind, for the quote card).
- Holded contact for a private snapshot: `{ name: fullName, code: null, vat_number: null, is_person: true, … }`; documents use `contact_name: buyerName(snapshot)`; credit notes the same contact.
- `orderConfirmedEmail` gains `o.private: { until: string } | null` (the withdrawal end date, `dayText` of `paidAt + WITHDRAWAL_DAYS`, Madrid) and `o.totalLabel`: a private order shows `Total, incl. VAT` with `totalMinor`; a business order keeps `Total, ex. VAT` with `netMinor`.

Copy (humanizer pass by controller before dispatch):
- `WITHDRAWAL_CONSENT.text`: "Start the work now. I understand that I lose my right to withdraw once you deliver the fixed workflow, and that if I withdraw before then, I pay for the work done up to that point."
- `quoteErrorText('withdrawal_consent_required')`: "Tick the box that asks us to start now. We can’t take the order without it."
- Email 3, private block (after the inputs request, before the invoice line): "You asked us to start the work now. You can withdraw from this order until {date}: use “Withdraw from contract” on the order page, or email legal@datonum.com. Once we deliver the fixed workflow, you can no longer withdraw. If you withdraw before then, you pay for the work done up to that point."

- [ ] **Step 1:** Failing tests. `orders.test.ts`: `private order needs consent` (private billing, no `withdrawalConsent` → 400 `withdrawal_consent_required`, no VIES call, no order row; an old version string → the same 400; the current version → 201 with `withdrawal_consent_at` set and `withdrawal_consent_version === '2026-12-13'`); `business order ignores consent` (no field → 201, both columns null); `order freezes the buyer at creation` (private order → `billing_snapshot.kind === 'private'`, `fullName` set, `vatId` null, `tax.kind` spanish-vat, `tax_minor` = per-line 21%; then billing switched to business → the order's snapshot unchanged); `GET /api/orders` returns `buyer`. `quotes.test.ts`: `quote accept needs terms` (empty body → 400 `terms_required`); `quote accept needs consent` (private, `acceptTerms` only → 400 `withdrawal_consent_required`; with consent → 201 and consent recorded). `holded.test.ts`: `private contact is a person` (the stub receives `is_person: true`, `name` = full name, `code` null, `vat_number` null; the invoice's `contact_name` is the full name). `emails.test.ts`: private email 3 has "Total, incl. VAT", the total incl. VAT, the withdrawal block with the date 14 days after payment; business email 3 has neither. `orderView.test.ts`: `consent text is pinned to its version` (asserts `WITHDRAWAL_CONSENT` deep-equals a literal copy of version and text in the test: changing the wording forces a deliberate version bump).
- [ ] **Step 2:** Run `npm run test:worker -- orders quotes holded emails && npm run test:unit -- orderView`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the Step 2 commands plus `npm run test:worker`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(orders): private orders with the consent to start at once`.

### Task 5: Portal UI — the buyer choice, the order dialog and the quote card (A7)

No board covers this: compose from the billing form's existing field, `.two` and hint patterns and the order dialog's `odlg-agree` checkbox; tokens only.

**Files:**
- Modify: `src/lib/billingView.ts` (`COPY`), `src/islands/Billing.ts`, `src/lib/orderView.ts` (`ORDER_COPY.terms` per buyer, `DialogBilling`, `OrderDialogView`), `src/islands/OrderDialog.ts`, `src/lib/orderView.ts` (`QuoteCard`), `src/islands/Orders.ts` (quote card checkboxes)
- Create: `tests/portal/private.spec.ts`
- Test: `tests/unit/billingView.test.ts`, `tests/unit/orderView.test.ts`, `tests/unit/ordersPage.test.ts`

**Interfaces:**
- Consumes: Task 2 API fields, Task 4's `WITHDRAWAL_CONSENT`, `createOrder({ …, withdrawalConsent })`, `acceptQuote(id, { acceptTerms, withdrawalConsent? })`, `GET /api/orders` `buyer`.
- Billing form (Ros, 13 Dec 2026: no two-way switch; business is the default and an individual opts out): one checkbox above the fields, unticked by default, `name="individual"`. Unticked (`kind = 'business'`): Company name (required) + VAT or tax ID (optional). Ticked (`kind = 'private'`): Full name (`autocomplete="name"`) replaces them; the company and VAT fields are removed from the DOM, not just hidden, so they are not submitted. Toggling keeps the other typed values. Focus stays on the checkbox after a redraw. A saved private row loads with the box ticked. The VAT for an individual shows in the order dialog's tax line, as for any buyer.
- `DialogBilling` = `{ kind: BuyerKind; name: string; country; vatId; viesValid }`. `OrderDialogView` gains `consent: { text: string } | null` (private only) and `terms.dpa: boolean` (false for private: the label links the Terms only). "Continue to payment" stays disabled until the terms box, and for a private buyer the consent box, are ticked.
- `QuoteCard` gains `agree: { dpa: boolean; consent: string | null }`; "Accept and pay" stays `aria-disabled` until its boxes are ticked.

Copy (humanizer pass by controller before dispatch):
- `COPY.individual` (checkbox label): "I'm buying as an individual, not a business". Client copy says "individual", never "private person" or "physical person" (Ros's term, 13 Dec 2026; "physical person" is not used in English).
- `COPY.fullName`: "Full name".
- `COPY.privateHint` (under the checkbox when ticked): "We invoice you by name. Prices include 21% Spanish VAT at checkout." (with `PRIVATE_NON_EU_RULE` flipped, `taxLine` already gives the outside-EU sentence; this hint then reads "We invoice you by name. VAT is shown at checkout.")
- `ORDER_COPY.termsPrivate`: "I agree to the Terms."

- [ ] **Step 1:** Failing tests. `billingView.test.ts`: the private copy keys exist; `taxLine` for a private `ES` row → "21% Spanish VAT applies.". `orderView.test.ts`: `orderDialogView` for a private buyer → `consent.text === WITHDRAWAL_CONSENT.text`, `terms.dpa === false`, `invoiceTo === 'Invoice to Ana López'`; for a business → `consent === null`, `terms.dpa === true`. `ordersPage.test.ts`: `quoteCardView` with buyer private carries the consent. `tests/portal/private.spec.ts`: `private billing to paid order` — choose "Private person", fill the form, save, the VAT line reads "21% Spanish VAT applies."; open the order dialog from a scanned workflow; Continue is disabled with only the terms box, enabled with both; pay through the Stripe stub; the order is created with consent (read through the test hook). `private quote accept` — an admin quote for the account; the card's button stays disabled until both boxes are ticked. Keyboard: the radios, both checkboxes and Continue are reachable by Tab, and Space toggles them.
- [ ] **Step 2:** Run `npm run test:unit -- billingView orderView ordersPage && npm run test:e2e:portal -- private`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the Step 2 commands, then `npm run test:e2e:portal` (whole suite, twice, per QA40d) and `npm run test:unit -- contrast no-polling`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(portal): buyer choice, consent in the order dialog and on quotes`.

### Task 6: Consumer withdrawal (A3)

How the path works (requirement A3, "spell out how"): the existing "Cancel order" (terms §10, before inputs, full refund) stays for everyone. A private person also gets "Withdraw from contract" on the order card while the order is `paid`, `data_requested` or `in_progress`, not withdrawn, and within `WITHDRAWAL_DAYS` of `paid_at` — art. 11a needs this labelled function, available for the whole period, then a confirmation step and an acknowledgement on a durable medium. Withdrawing cancels the order; before any input it refunds the rest of the total at once (the cancel flow's refund, reason `withdrawal`); after inputs it refunds nothing automatically: Ros decides the proportionate share (TRLGDCU art. 108.3) and refunds with reason `withdrawal` within 14 days (art. 107), reminded at day 10. Delivery ends the right (Ros's rule; see Conflicts 2).

**Files:**
- Create: `worker/lib/withdrawal.ts`, `tests/worker/withdrawal.test.ts`, `tests/portal/withdraw.spec.ts`
- Modify: `worker/lib/orders.ts` (`ALLOWED.in_progress` + `'cancelled'`), `worker/routes/orders.ts` (route), `worker/lib/refund.ts` (`REFUND_REASONS` + `'withdrawal'`; `defaultRefund` returns null for `withdrawal`), `worker/lib/emails.ts` (`RefundReason`, `REFUND_WHY`, three new emails), `worker/lib/orderTimers.ts` (`withdrawal-refund-due`), `src/lib/orderView.ts` (`OrderCard.withdraw`, `WITHDRAW_COPY`), `src/islands/Orders.ts` (control and confirm step), `src/lib/api.ts` (`withdrawOrder`; `ApiErrorCode` + `not_withdrawable`)
- Test: `tests/worker/withdrawal.test.ts`, `tests/worker/refund.test.ts`, `tests/unit/ordersPage.test.ts`, `tests/portal/withdraw.spec.ts`

**Interfaces:**
- `WITHDRAW_STATUSES: readonly OrderStatusName[] = ['paid', 'data_requested', 'in_progress']` and `withdrawUntil(o: Pick<OrderDetail, 'buyerKind' | 'status' | 'paidAt' | 'withdrawnAt'>): number | null` (paid_at + 14 days, or null when not a private order, not in those statuses, or withdrawn) in `src/lib/orderView.ts`.
- `withdrawOrder(env: Env, userId: string, orderId: string): Promise<{ status: 'cancelled'; refundId: string | null }>` in `worker/lib/withdrawal.ts`; one transaction with the order locked (`for update`): not the caller's → 404; not withdrawable now (`withdrawUntil` null or `now > until`) → 409 `not_withdrawable`; then `withdrawn_at = now`, `transition(db, id, 'cancelled', 'client', 'Withdrawal by a private person')`; no input file and `inputs_received_at` null → `queueRefund(db, id, left, 'withdrawal', null)` when `left > 0`; otherwise enqueue the admin email `withdrawal-admin` and the order-timer `{ action: 'withdrawal-refund-due', orderId }` at `now + 10 days` (`dedupeKey 'withdrawal:{id}:due'`); always enqueue the client email `withdrawal-ack` (`dedupeKey 'email:withdrawal-ack:{id}'`). After commit: the owner's `order` event and `publishAdmin({ type: 'admin', change: 'order', orderId })`.
- `POST /api/orders/:id/withdraw` → `withdrawOrder` (no body; the confirm step shows the name and email it will use). Behind `requireUser` and the orders flag.
- `withdrawal-refund-due` handler: if no refund row with reason `withdrawal` and no `failed` step exists for the order, queue the admin email `withdrawal-refund-due` once; else nothing.
- `ALLOWED.in_progress = ['delivered', 'refunded', 'cancelled']`; only `withdrawOrder` moves `in_progress → cancelled` (the client cancel route keeps `CANCEL_STATUSES`; `ADMIN_TARGETS` unchanged).
- Emails: `withdrawalAckEmail(o: { number: number; at: string /* "13 Dec 2026, 14:05 (Madrid time)" */; name: string; refund: 'full' | 'share' })`, to the account email, cc the billing email when it differs; `withdrawalAdminEmail(o: { orderId; number; at })` and `withdrawalRefundDueEmail(o: { orderId; number; at })`, internal.

Copy (humanizer pass by controller before dispatch):
- `WITHDRAW_COPY.label`: "Withdraw from contract"
- `WITHDRAW_COPY.until`: "You can withdraw until {date}."
- Confirm step title: "Withdraw from order #{n}?"; body, no inputs yet: "We cancel the order and refund the full amount within 14 days."; body, inputs sent: "We stop the work, cancel the order and refund the part we haven’t done yet, within 14 days. We’ll email you the amount."; then "We’ll send the confirmation to {email}. Name on the order: {name}."; buttons "Confirm withdrawal" (primary) and "Keep the order".
- `WITHDRAW_COPY.tooLate` (409): "This order can no longer be withdrawn from. The 14 days have passed or we’ve delivered the work."
- `WITHDRAW_COPY.failed`: "We couldn’t record that just now. Try again, or email legal@datonum.com."
- Ack email subject "We received your withdrawal from order #{n}"; body: "You withdrew from order #{n} on {at}. Name on the order: {name}." then, full: "We’ve canceled the order and are refunding the full amount to the card you paid with." or, share: "We’ve canceled the order. We’ll refund the part of the price for work we hadn’t done yet, within 14 days, and email you the amount." then "Keep this email as your confirmation."
- `REFUND_WHY.withdrawal`: "You withdrew from the order, so we refunded the amount above. The corrective invoice is attached."

- [ ] **Step 1:** Failing tests. `withdrawal.test.ts`: `withdraw before inputs` (private, data_requested, day 3 → cancelled, `withdrawn_at` set, one refund row `withdrawal` = total, one `withdrawal-ack` job, the refund job finishes with email 8); `withdraw after inputs` (in_progress → cancelled, no refund row, `withdrawal-admin` queued, `withdrawal-refund-due` at +10 days; at +10 days with no refund → admin email once; with a `withdrawal` refund queued by the admin first → nothing); `withdraw window` (day 15 → 409 `not_withdrawable`; delivered on day 5, withdraw on day 6 → 409; business order → 409; another user's order → 404); `withdraw twice` (two concurrent calls → one 200 and one 409, one refund row, one ack). `refund.test.ts`: admin refund with reason `withdrawal` and no amount → 400 `amount_required`; with an amount → partial credit note, status stays `cancelled`. `ordersPage.test.ts`: the card shows `withdraw` for a private data_requested order on day 13 with the until date, not on day 15 (with `now` passed in), not for a business. `tests/portal/withdraw.spec.ts`: the control, the confirm step, focus moves to the confirm step's first button and back to the card after closing, the card then shows the canceled state.
- [ ] **Step 2:** Run `npm run test:worker -- withdrawal refund && npm run test:unit -- ordersPage && npm run test:e2e:portal -- withdraw`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the Step 2 commands plus `npm run test:pg`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(orders): consumer withdrawal with acknowledgement`.

### Task 7: Consumer price display — option B (A4, open decision default)

**Files:**
- Modify: `src/lib/quoteView.ts`, `src/components/v2/Pricing.astro`, `src/islands/PricingQuote.ts`, `src/islands/ScanBlock.ts`, `src/components/v2/Faq.astro`, `src/pages/llms.txt.ts`
- Test: `tests/unit/quoteView.test.ts`, `tests/e2e/` (the price-card spec that asserts `quote-total`)

**Interfaces:**
- Consumes: `SPANISH_VAT_PCT`, `PRIVATE_NON_EU_RULE` from `src/config/tax.ts`.
- `privateGrossMinor(size: Size, currency: Currency): number` = `toMinor(price) + Math.round(toMinor(price) * SPANISH_VAT_PCT / 100)` (the same rounding as `taxForLines` on one line).
- `privatePriceLine(size: Size, currency: Currency): string` → `"Individuals: $240.79 incl. 21% VAT"` (via `formatMinor`); with `PRIVATE_NON_EU_RULE === 'not-subject'` → `"Individuals in the EU: €216.59 incl. 21% VAT"`.
- Price card: a muted `<p class="t-p" data-q="private" data-price-pending>` under "ex. VAT" in the total block; `PricingQuote` rewrites it on size and currency change. Scan total line: the same sentence for the priced total (gross per line summed) in the `dim small` style after "one-time · ex. VAT".

Copy (humanizer pass by controller before dispatch):
- FAQ entry, new, after "Which currencies can I pay in?": q "Do prices include VAT?"; a "Prices on the site are without VAT. Businesses outside the EU, and EU businesses with a valid VAT number, pay no Spanish VAT. Businesses in Spain and individuals pay 21%. The order shows your total before you pay."
- `llms.txt`: "One price per workflow size, set by the scan. One-time, {currencies}, excluding VAT; individuals pay 21% Spanish VAT on top."

- [ ] **Step 1:** Failing tests: `privateGrossMinor('S','USD') === 24079`, `('S','EUR') === 21659`, `('M','GBP') === 64009`; `privatePriceLine('S','USD') === 'Individuals: $240.79 incl. 21% VAT'`; with the rule mocked to `not-subject` the "in the EU" form; e2e: the price card shows the private line for M in USD, and after switching to EUR shows €773.19; the scan total for one S workflow shows "Individuals: $240.79 incl. 21% VAT".
- [ ] **Step 2:** Run `npm run test:unit -- quoteView && npm run build && npm run test:e2e`. Expected: FAIL.
- [ ] **Step 3:** Implement (tokens only for the muted line: the existing `.t-s` / `.dim` styles).
- [ ] **Step 4:** Run the Step 2 commands plus `npm run test:unit -- contrast`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(site): show the private price incl. VAT next to list prices`.

### Task 8: Automatic never-live close, its reminder and email (D)

**Decision (admin manual close):** keep `POST /api/admin/orders/:id/status { to: 'done' }` for a delivered order, through the same helper, as the fallback when the close job failed for good (the runner's job-failed email tells Ros). No earlier close: Ros asked for none, and before day 14 the client can still go live. It sends the client the same close email.

**Files:**
- Create: `worker/lib/neverLive.ts`, `tests/worker/never-live.test.ts`
- Modify: `worker/lib/orders.ts` (`onTransition`), `worker/lib/orderTimers.ts` (two actions), `worker/routes/admin.ts` (use the helper; `NEVER_LIVE_MS` → `GO_LIVE_WINDOW_MS`), `worker/lib/emails.ts` (two emails), `src/lib/orderView.ts` (live card deadline line; "It's live" 409 copy), `src/islands/Orders.ts`, `tests/worker/pg-concurrency.test.ts`
- Test: `tests/worker/never-live.test.ts`, `tests/worker/order-timers.test.ts`, `tests/worker/admin.test.ts`, `tests/unit/ordersPage.test.ts`

**Interfaces:**
- `GO_LIVE_WINDOW_MS` (14 days, already in `orderTimers.ts`) moves to `worker/lib/orders.ts` and is imported by `orderTimers.ts` and `admin.ts`; `GO_LIVE_REMINDER_MS = 11 * DAY` next to it.
- `onTransition` on `to === 'delivered'`: enqueue `{ action: 'go-live-reminder', orderId }` at `deliveredAt + GO_LIVE_REMINDER_MS` (`dedupeKey 'golive:{id}:reminder'`) and `{ action: 'never-live-close', orderId }` at `deliveredAt + GO_LIVE_WINDOW_MS` (`dedupeKey 'golive:{id}:close'`); on `to` in `measuring`, `refunded`, `cancelled`, `done`: `cancelJobs(db, 'golive:{id}:')`.
- `closeNeverLive(env: Env, db: Db, orderId: string, actor: 'admin' | 'system', note: string): Promise<{ userId: string | null }>` in `worker/lib/neverLive.ts` — caller holds the order row lock and has checked `status === 'delivered'`, `liveAt === null`, `now >= deliveredAt + GO_LIVE_WINDOW_MS`; does: `transition(db, id, 'done', actor, note)`, `guarantee_void = 'never_live'`, the `done` funnel event with the same props as today (P5), `enqueue(db, 'email', { template: 'never-live-closed', orderId }, { dedupeKey: 'email:never-live-closed:{id}' })` when the order has a user. The caller publishes the owner's `order` event and `publishAdmin({ change: 'order' })` after commit (as the admin route does today).
- `go-live-reminder` handler: still `delivered` and `live_at` null → queue email `go-live-reminder` once (`queueOnce`, key `email:go-live-reminder:{id}`); else nothing.
- `never-live-close` handler: one transaction, order locked; not `delivered`, or live, or early → nothing; else `closeNeverLive(env, db, id, 'system', 'Closed automatically: not live 14 days after delivery.')`; publish after commit.
- Emails: `goLiveReminderEmail(o: { names: string[]; delivered: string; closeOn: string; guarantee: boolean; orderUrl: string })`, `neverLiveClosedEmail(o: { number: number; names: string[]; delivered: string; guarantee: boolean; orderUrl: string })`. `guarantee` = any line with `guaranteeOffered`.
- `OrderCard.live` gains `deadline: string` ("Click “It’s live” by {date}. After that, we close the order.").

Copy (humanizer pass by controller before dispatch):
- Reminder subject: "Is your fixed workflow live?"; body: "We delivered the fixed copy of {names} on {delivered}. When it’s running, click “It’s live” on the order page by {closeOn}. That starts the measurement week." + if `guarantee`: " It also keeps the 90-day payback guarantee." + "If it isn’t marked live by then, we close the order." + if `guarantee`: " The guarantee no longer applies after that."; button "Open the order".
- Close subject: "Order #{n} is closed"; body: "We delivered {names} on {delivered}. It wasn’t marked live within 14 days, so we closed the order." + if `guarantee`: " The 90-day payback guarantee no longer applies." + "The fixed workflow and its report stay in your account."; button "Open the order".
- Live card deadline: "Click “It’s live” by {date}. After that, we close the order."
- "It's live" answered 409 `invalid_transition` on a done order: "This order was closed 14 days after delivery, so it can’t be marked live now."

- [ ] **Step 1:** Failing tests. `never-live.test.ts`: `delivery queues both timers` (at delivered + 11 d and + 14 d, nothing runs before: fake clock, `runDueJobs` at +10 d runs nothing); `reminder once` (at +11 d one `go-live-reminder` email; run again → none; live on day 9 → none and the close job cancelled); `auto close` (at +14 d: status `done`, `guarantee_void = 'never_live'`, an `order_events` row with actor `system` and the note, one `done` funnel event, one `never-live-closed` email, the `proof:{id}:delivered` spend-proof timer still queued and the `delete-inputs` timer queued by `onTransition`, the owner's stream event published); `close skips a refunded order`; `admin close uses the helper` (admin `done` on day 15 with a note → same effects, actor `admin`, the same email; day 13 → 409 `too_early`); `emails`: reminder with and without a guaranteed line (no guarantee sentence without one), close email likewise. `pg-concurrency.test.ts` `live races the close`: a delivered order at +14 d, `POST …/live` and the close job started together, 20 runs → each run ends `measuring` with email 6 and no close email, or `done` with the close email and the live call 409 — never both emails. `ordersPage.test.ts`: the live card's deadline line; the 409 copy.
- [ ] **Step 2:** Run `npm run test:worker -- never-live order-timers admin && npm run test:unit -- ordersPage`, `npm run test:pg`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the Step 2 commands. Expected: PASS.
- [ ] **Step 5:** Commit `feat(orders): close never-live orders at day 14 with a reminder (Ros, 13 Dec 2026)`.

### Task 9: Refund carries C1, C2, C3

**Decision (C1):** both guards. (1) A retry route that makes a new Stripe refund and reuses the failed refund's credit note; (2) `POST /orders/:id/refund` refuses while an un-retried failed refund holds a credit note, unless the admin explicitly asks for a new one. The attention email names the retry route. Why both: the email is rendered when it is sent, and a credit note can still be posted after that (a failure that lands mid-run); the route guard holds at the moment of the second refund.

**Files:**
- Modify: `worker/lib/refund.ts`, `worker/routes/admin.ts`, `worker/routes/stripe.ts`, `worker/lib/emails.ts` (`refundAttentionEmail`, new `refundUnmatchedEmail`)
- Test: `tests/worker/refund.test.ts`, `tests/worker/webhook.test.ts`, `tests/worker/admin.test.ts`, `tests/worker/emails.test.ts`

**Interfaces:**
- `RefundSteps` gains `retriedBy?: string` (on the failed row) and `creditReusedFrom?: string` (on the new row).
- `POST /api/admin/refunds/:refundId/retry` → `{ refundId, amountMinor }`: one transaction, the order locked, then the failed row locked; 404 unknown; 409 `not_failed` unless `steps.failed`; 409 `already_retried` when `steps.retriedBy`; 409 `exceeds_remaining` when the amount is more than what is left; inserts a refund row with the same amount, reason and note `Retry of {id}`, copying `holded_credit_note_id`, and `steps.creditNote` (when the failed row had it) plus `creditReusedFrom`; sets `retriedBy` on the failed row; enqueues the `refund` job. `runRefund` then makes a new Stripe refund (key `refund:{newId}`), skips step 2 when `creditNote` is present (or approves the copied draft id when only the id was copied), and runs steps 3 and 4 as usual (email 8 attaches the same credit note).
- `POST /api/admin/orders/:id/refund` body adds `newCreditNote?: true`; without it, an existing refund row with `steps.failed`, a non-null `holded_credit_note_id` and no `retriedBy` → 409 `failed_refund_has_credit_note` with `{ refundId }` in the body.
- `refundAttentionEmail` for `stripe-failed` takes `creditNote: { number: string | null } | null` (read from the row at send time): with one, `next` = "A credit note{ number} was already issued for this refund. Don’t refund from POST /api/admin/orders/:id/refund: that issues a second credit note. Refund it again with POST /api/admin/refunds/{refundId}/retry: a new Stripe refund that reuses this credit note and sends the client the refund email." Without one: today's text. Internal copy (no humanizer).
- C2 in `refundUpdated`: no row by `stripe_refund_id` → look up `refund.metadata.refundId` among rows with `stripe_refund_id is null` (and `order_id = refund.metadata.orderId` when present); found → set `stripe_refund_id = refund.id` and mark failed in the same transaction as the event row, as today. A failed refund matching no row → enqueue the admin email `stripe-refund-unmatched` (`dedupeKey 'email:stripe-refund-unmatched:{eventId}'`) naming the Stripe refund id, payment intent and amount. `refundUnmatchedEmail(o: { stripeRefundId; paymentIntent: string | null; amount: string })`, internal.
- C3 in `runRefund`: step 3 and step 4 transactions return without acting when the locked row has `steps.failed`; step 2 re-reads `steps.failed` right after setting `creditStartedAt` and, when set, clears the marker and stops without posting.

- [ ] **Step 1:** Failing tests. `refund.test.ts`: `no second credit note` (credit note approved, then `refund.updated` failed → `POST /orders/:id/refund` → 409 `failed_refund_has_credit_note` with the refund id; with `newCreditNote: true` → 200); `retry reuses the credit note` (retry → new row, a second Stripe refund call with key `refund:{new}`, zero Holded credit-note posts, email 8 with the same credit-note number, order `refunded` when the total is reached; a second retry → 409 `already_retried`); `retry of a draft-only failure approves the draft`; C3: `failed mid-run stops` (mark failed after step 2 → steps 3 and 4 do nothing, no email 8; mark failed between the marker and the post → no credit note posted). `webhook.test.ts`: C2 `failed before the id is stored` (metadata.refundId matches a row with no Stripe id → row failed and the id stored, attention email queued); `unmatched failed refund` (no row → one `stripe-refund-unmatched` email; the same event redelivered → still one). `emails.test.ts`: the two `stripe-failed` variants.
- [ ] **Step 2:** Run `npm run test:worker -- refund webhook admin emails`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the Step 2 command plus `npm run test:pg`. Expected: PASS.
- [ ] **Step 5:** Commit `fix(refunds): no second credit note after a failed refund (C1–C3)`.

### Task 10: Small carries C4, C6, C8

**Files:**
- Modify: `worker/lib/n8nGuard.ts`, `worker/server.ts`, `src/lib/n8nView.ts`, `src/islands/InputsDialog.ts`, `src/lib/orderView.ts`, `src/lib/billingView.ts`, `worker/lib/emails.ts`
- Test: `tests/worker/n8n-guard.test.ts`, `tests/worker/server.test.ts`, `tests/unit/n8nView.test.ts`, `tests/unit/orderView.test.ts`, `tests/unit/billingView.test.ts`, `tests/worker/emails.test.ts`

**Interfaces:**
- C4: `parseDenyEntry(d: string): { addr: string; prefix: number | null; family: 'ipv4' | 'ipv6' } | null` (the parsing `isBlockedAddress` does today, extracted; `isBlockedAddress` uses it) and `skippedDenyEntries(list: string[]): string[]`; `startServer` logs once per skipped entry: `N8N_DENY_IPS: skipped "<entry>" (not an IP address or CIDR subnet)`.
- C6: `sendOutcome` becomes `sendOutcomeAll(r: { uploaded: number; picks: { files: readonly unknown[]; skipped: readonly string[] }[] }): string | null` → the all-sent notice only when `uploaded === 0` and every pick stored no file and at least one skipped something. `InputsDialog` collects the pick results and calls it once after the loop.
- C8: `tooManyText(retryAfter?: number): string` in `src/lib/orderView.ts`; `quoteErrorText('too_many')` and `billingView.saveError('too_many', retryAfter)` use it (the islands pass `err.retryAfter`). `REFUND_WHY.cancelled` and `CANCEL_COPY.tooLate` use "canceled".

Copy (humanizer pass by controller before dispatch):
- `tooManyText`: `retryAfter` ≤ 90 → "Too many tries. Try again in a minute."; larger → "Too many tries. Try again in {n} minutes." (n = ceil(retryAfter / 60)); missing → "Too many tries. Try again within the hour."
- `REFUND_WHY.cancelled`: "You canceled the order before sending inputs, so we refunded it in full. The corrective invoice is attached."
- `CANCEL_COPY.tooLate`: "Your inputs have arrived, so this order can no longer be canceled."

- [ ] **Step 1:** Failing tests: `skippedDenyEntries(['1.2.3.4', 'nope', '2a01::/64', '1.2.3.4/33'])` → `['nope', '1.2.3.4/33']`; `server.test.ts` captures the startup log line for `nope`; `sendOutcomeAll({ uploaded: 1, picks: [{ files: [], skipped: ['9'] }] })` → null, `({ uploaded: 0, picks: [{ files: [], skipped: ['9'] }, { files: [{}], skipped: [] }] })` → null, `({ uploaded: 0, picks: [{ files: [], skipped: ['9'] }] })` → the notice; `tooManyText(3000) === 'Too many tries. Try again in 50 minutes.'`; `quoteErrorText('too_many')` and `saveError('too_many')` no longer say "a minute" for a 3,000 s window; email 8 for `cancelled` contains "canceled"; `grep -rn "cancelled" src/lib/*.ts worker/lib/emails.ts` shows no client-facing string (identifiers and comments only).
- [ ] **Step 2:** Run `npm run test:worker -- n8n-guard server emails && npm run test:unit -- n8nView orderView billingView`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the Step 2 commands. Expected: PASS.
- [ ] **Step 5:** Commit `fix: plan 3 carries C4, C6, C8`.

### Task 11: Legal, launch guard and docs (A6, D legal, C5)

**Files:**
- Modify: `src/content/legal/terms.md`, `src/content/legal/privacy.md`, `src/content/legal/dpa.md`, `src/content/legal/data-terms.md` (only if it names the DPA for every client), `tests/unit/launch-guard.test.ts`, `tests/unit/legal.test.ts`, `docs/launch.md`, `CLAUDE.md`, `docs/data-catalogue.md` (re-read against the code; Task 2 added the fields)
- Test: `tests/unit/launch-guard.test.ts`, `tests/unit/legal.test.ts`

**Interfaces:**
- Launch guard: `PLACEHOLDER` gains `Gestor:[^\]]*`; the scanned directories gain `worker/lib` (CLAUDE.md says the guard covers the API's emails; it did not). `npm run prelaunch` then lists exactly the known open items plus `src/config/tax.ts: [Gestor: article for private clients outside the EU]`.

Legal text (US English, "we"/"you"; humanizer pass by controller before dispatch; states what Tasks 2–8 built):
- Terms §1, second and third sentences become: "We sell to businesses and to individuals. If you buy as an individual (a consumer), section 15 adds your rights."
- Terms §5, last sentence becomes (option B): "Prices on the site are shown without VAT, with the price including VAT for individuals next to them. Before you pay, the order shows the total you pay."
- Terms §6, after the business rules: "Individuals pay Spanish VAT at the current rate, wherever they live." (If the gestor confirms art. 69.Dos and `PRIVATE_NON_EU_RULE` flips: "Individuals in the EU pay Spanish VAT at the current rate. Individuals outside the EU pay no Spanish VAT.")
- Terms §8, last sentence becomes: "If you haven’t clicked “It's live” 14 days after delivery, we close the order. We email you a reminder 3 days before."
- Terms §10, add: "If you buy as an individual, you can also withdraw under section 15."
- Terms §13, add: "If you buy as an individual, these limits apply only as far as consumer law allows."
- Terms §14 becomes: "We may update these terms; the version you accepted applies to your order. Spanish law applies, and the courts of Alicante, Spain, have jurisdiction. If you buy as an individual, you keep the protection of the consumer law of the country where you live, and you can also go to the courts there."
- Terms §15 "Buying as an individual", new:
  - "**Right to withdraw.** You can withdraw from an order within 14 days of paying for it, without giving a reason."
  - "**Starting at once.** Before you pay, you ask us to start the work within those 14 days. You confirm that you lose the right to withdraw once we deliver the fixed workflow (section 8), and that if you withdraw before then, you pay for the work done up to that point. We record when you gave this consent and the wording you saw, and repeat it in the order confirmation email."
  - "**How to withdraw.** Click “Withdraw from contract” on the order in your account, or send us a clear statement by email to legal@datonum.com. You can use the model form below, but you don’t have to. We confirm by email as soon as we receive it."
  - "**Refund.** We refund within 14 days of receiving your withdrawal, to the card you paid with. If you withdraw before sending past inputs, we refund the full price. After that, we keep the share of the price that matches the work done by the day you withdrew, and refund the rest."
  - "**Everything else applies.** Corrections (section 8), the payback guarantee (section 9) and the rest of these terms apply to you too. The Data Processing Agreement applies only to business clients."
  - Model withdrawal form (Annex I(B) of Directive 2011/83, plain): "To Datonum (Rostyslav Bachyk), at the address in the Legal notice, legal@datonum.com: I withdraw from my contract for the following service: [order number]. Ordered on: [date]. Name: [your name]. Address: [your address]. Date: [date]." — the bracketed fields are form blanks, so `legal.test.ts` and the guard's `ANY_BRACKET` must skip this one block: put it in a fenced block and make `ANY_BRACKET` skip fenced blocks in legal files (test that a bracket outside a fence is still caught).
- Privacy table: the billing row becomes "Billing details: company name or your full name, address, billing email, VAT number for businesses, order history" (same basis); new row "Your request to start work at once (when and which wording), and any withdrawal" | "You order or withdraw as an individual" | "To show you asked us to start and to handle your withdrawal" | "Contract (b), legal obligation (c)"; new row "The VIES consultation number for your VAT number" | "You save an EU VAT number as a business" | "To prove we checked the number" | "Legal obligation (c)"; the past-inputs row's "see the DPA" becomes "see the DPA if you buy as a business"; "Automated decisions": "This affects the price offered to a business" → "This affects the price offered". "How long we keep it": order and payment records now name the consent and withdrawal times.
- DPA intro, add: "It applies only to business clients. If you buy as an individual, the Privacy Policy covers the data you send us."
- Every legal sentence that describes the 14-day rule says the close is automatic (terms §8 above; privacy line 65 and catalogue section I keep their deletion wording, which is unchanged).

`docs/launch.md`:
- §1: the volume-discount sentence goes.
- §6 step 1 (secrets): `read -rp 'DATONUM_VAT_ID (ES…): ' v; set_env .env.api DATONUM_VAT_ID "$v"`.
- §6 a new launch blocker list item: the gestor questions of plan 3b (link this plan's section) and the `[Gestor: …]` placeholder.
- C5: the "After a rollback to the plan 2b API image" text becomes a self-contained code block: `cd /path/to/datonum-website`, `umask 077`, the `set_env` definition, `project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' datonum-website)`, then the `set_env .env.api JOBS off` and recreate lines; the later "remove the line" step as its own block with the same three setup lines.
- "Changes from the boards": the order dialog's discount row removed (Task 1); new screens without a board (the buyer choice, the consent box, the withdraw control and confirm step); emails not on the Emails board: go-live reminder, never-live close, withdrawal acknowledgement, the private block in email 3; admin notices: withdrawal, withdrawal refund due, unmatched failed refund.

`CLAUDE.md` (Orders section): individuals and `src/config/tax.ts`; `DATONUM_VAT_ID` in the env list; the `vies-check` job; the never-live close is automatic; the guard scans `worker/lib`.

- [ ] **Step 1:** Failing tests: `launch-guard.test.ts` — the guard finds `[Gestor: x]` in a string literal in a fixture `.ts` file and finds strings in `worker/lib`; a bracket outside a fenced block in a legal fixture is caught, one inside is not. `legal.test.ts` — terms contain "We sell to businesses and to individuals", "Withdraw from contract", "we close the order"; no legal file contains "businesses only" or "we may close the order"; dpa contains "only to business clients".
- [ ] **Step 2:** Run `npm run test:unit -- launch-guard legal`. Expected: FAIL.
- [ ] **Step 3:** Edit the legal files, docs and guard as above. Re-read `docs/data-catalogue.md` against Tasks 2–9 (every new column and refund reason listed; `discountPct` gone).
- [ ] **Step 4:** Run `npm run test:unit -- launch-guard legal && npm test && npm run prelaunch`. Expected: unit and worker PASS; `prelaunch` FAILS listing exactly the items it listed before this plan (minus the discount test) plus the `[Gestor: …]` placeholder — paste that list into the task report.
- [ ] **Step 5:** Commit `docs(legal): individuals, withdrawal, automatic close; launch guard and launch steps`.

---

## Conflicts found (requirements vs code, terms or law) and the resolution in this plan

1. **The withdrawal path cannot only reuse "Cancel".** Art. 11a of Directive 2011/83 (added by Directive (EU) 2023/2673, in force since 19 June 2026 for all online distance contracts) requires a function labelled "withdraw from contract here" or an equally clear phrase, available for the whole withdrawal period, a confirmation step and an acknowledgement on a durable medium. Today's cancel disappears once inputs arrive. → Task 6 adds a dedicated control, confirm step and acknowledgement email; the cancel flow's refund is reused.
2. **"Fully delivered" vs terms §4.** Ros's rule ends the right of withdrawal at delivery; terms §4 item 4 makes the before/after cost comparison part of the fix, so a lawyer could say the service is fully performed only at `done`. → The plan follows Ros (delivery; `WITHDRAW_STATUSES` excludes `delivered`). Alternative: add `delivered` and `measuring` to `WITHDRAW_STATUSES` (one constant; Ros then keeps a share close to the full price). Lawyer question.
3. **Quote acceptance records `accepted_terms_at` without any checkbox** (existing gap; terms open with "You accept them when you tick the box before payment"). → Task 4 requires `acceptTerms` (and the consent for individuals) on accept; Task 5 adds the boxes to the quote card.
4. **The launch guard does not scan the API.** CLAUDE.md says it covers "the API's emails"; the test scans only `src/` directories, so a placeholder in `worker/lib` would ship. → Task 11 adds `worker/lib` and the `Gestor:` pattern.
5. **Terms §13 (liability cap) and §14 (Alicante courts only) cannot bind consumers** (TRLGDCU arts. 86 and 90.2; Rome I art. 6; Brussels Ia art. 18). → Task 11 adds the consumer carve-outs.
6. **`getBilling()` hides a row without `companyName`** (`src/lib/api.ts:295`), which would make a private buyer's saved details look unsaved. → Task 2 fixes it.
7. **Email 3 must carry the consent** (Directive 2011/83 art. 8(7)(b): the confirmation on a durable medium includes the consent and acknowledgement). → Task 4's private block.
8. **`ALLOWED` has no `in_progress → cancelled`**, needed for a withdrawal after inputs. → Task 6 adds it, used only by `withdrawOrder`.
9. **VIES REST requester field names** are not in the repo and the public write-ups describe the SOAP names (`requesterCountryCode`, `requesterVatNumber`). → Task 3 Step 0 checks the published OpenAPI first.
10. **"cancelled" spelling in client copy** goes beyond C8's email 8 (`CANCEL_COPY.tooLate`). → Task 10 fixes both; the `cancelled` status identifier stays.

Questions for a lawyer (not tax; listed for Ros, no code waits on them except where a constant is named): conflict 2; whether the consent may be required to order at all (default: yes, as most online services do); whether the order confirmation must attach the terms as a PDF; whether the model form may refer to "the address in the Legal notice" instead of printing it; whether an individual's past inputs that hold third parties' data need their own wording instead of the DPA (household exemption); Spain's transposition text for the withdrawal button label.
