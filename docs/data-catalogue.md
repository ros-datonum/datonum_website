# Datonum data catalogue (v1, 11 Dec 2026)

What Datonum collects to build its data moat, why, from which source, and under which privacy class. Implementers build from this file; anything not listed here is not collected.

## Why we collect

1. **Better estimates.** Compare what the scan predicted with what the client's invoice and n8n executions show, and recalibrate the estimator and rules.
2. **A fix playbook.** Learn which fix saves how much, for which workflow shape, model and volume.
3. **Benchmarks.** "Workflows like yours spend about $X per 1,000 runs" — only from aggregates with enough samples.
4. **Prompt patterns.** How teams brief models (structure, examples, output format, static vs dynamic text) and what that does to cost and quality.
5. **Business process map.** Which scenarios people automate, how many similar workflows exist per scenario, where AI cost concentrates.
6. **Pricing and funnel.** Which scan results turn into orders, at what size, price and currency; where people drop out; how many hours a fix really takes.
7. **Content.** Aggregated findings for posts and the blog (rules below).

## Privacy classes

| Class | What | Who it comes from | Kept | Deleted with the account? |
|---|---|---|---|---|
| **A** | Derived numbers and enums, no text, not linked to a person | Every scan, anonymous included (computed in the browser) and every saved workflow | Indefinitely | No (not personal data) |
| **B** | Derived facts linked to an account or order (account id, order id) | Signed-in scans, orders, delivery | While the account exists | Link removed (`user_id`/`order_id` set to null), facts stay as class A |
| **C** | Text: prompts and tool descriptions from saved workflows | Signed-in scans only (the sanitized copy already stored for the report) | While the account exists | Yes, the text goes; de-identified class-A features derived from it stay |

Never collected: raw IP addresses, credential names or ids, webhook paths, URLs (only the host's category, e.g. `openai`, `anthropic`, `other`), pinned data, node names and workflow names from anonymous scans, n8n `instanceId` in clear (only a peppered hash, to tell repeat scans from one instance apart).

## A. Workflow structure (class A, every scan)

Computed by `src/lib/scanner/features.ts`, the same code in the browser and in the API.

- Versions: `features_v`, `scanner_v` (rules version), `prices_v` (price list version), n8n node `typeVersion` spread.
- Size: node count, AI node count (plan-2 size points), size S/M/L/custom.
- Graph: depth, branch count, merge count, loops (SplitInBatches/loop nodes), sub-workflow calls, error-workflow set, disabled nodes.
- Trigger: kind (webhook, schedule, poll, chat, form, manual, other), schedule interval in minutes, polling interval.
- Node mix: counts by node type for `n8n-nodes-base.*` and `@n8n/*` types; community nodes counted as `community` (their names can carry a company name).
- AI nodes, each: node kind (agent, chain, LLM, embeddings, vector store, classifier, other), provider and model id (from the price list, else `other`), temperature, max tokens, response format (text/JSON), output parser present, retry/backoff settings.
- Agents: tool count and tool kinds, total tool-description length (chars), memory kind and window, max iterations.
- RAG: vector store kind, embeddings model, top-K, chunk size and overlap when set.
- Direct LLM calls: HTTP Request nodes to known LLM API hosts (host category only).
- Cost levers present: caching node, batching, debounce/dedup step, model routing (IF/Switch before AI nodes), code nodes count.
- Hash: peppered content hash of the sanitized structure (dedupe across scans), peppered hash of `instanceId` when present.

## B. Prompt structure (class A, every scan; computed in the browser for anonymous scans)

Per AI node with a prompt or system message:

- Length: chars, estimated tokens; system vs user share.
- Static share: part of the prompt with no `{{ }}` expressions (prompt-caching potential).
- Variables: count of expressions; whether whole upstream items are injected (e.g. `{{ $json }}`).
- Structure: sections/headings count, bullet lists, role statement present, explicit task statement, constraints count ("do not", "never", "must"), examples count (few-shot), output-format spec present, JSON schema present, reasoning instruction present ("think step by step"), language.
- Repetition: the same prompt (by hash) used in other nodes of the workflow.
- Tool descriptions: count, total and longest length.

## C. Scan outcome (class A, every scan)

- Rules fired with their parameters, hotspots count by rule, "Check:" notes shown.
- Estimate inputs and outputs when known: runs per month (default or user-entered), monthly cost before/after per hotspot, payback weeks.
- Country (from `CF-IPCountry`), currency shown, page (home, portal), source (`anonymous`, `upload`, `n8n`).

## D. Context the client tells us (class B)

- Runs per month and agent model entered in the dollar view (already stored per workflow).
- **What the workflow does** — classified by us from the workflow structure (node types, trigger, tools, prompt structure), never asked of the client; stored as a derived class-A enum once the classifier exists (plan 5). For signed-in scans the classifier may also use redacted prompt text (class C rules apply). Target labels: support inbox, lead qualification, sales outreach, content generation, research/summarisation, data extraction/enrichment, internal assistant/chat, document processing, monitoring/alerts, other.
- Monthly model spend and provider from the guarantee proof (plan 3), company or full name and country from billing (plan 3) — kept in their own tables; class-A facts get only the spend band and the country.
- Spend band (`order_outcomes.spend_band`): the monthly model spend from the guarantee proof, in whole units of the order's currency (the row's `currency`), as one of `under_300`, `300_999`, `1000_2999`, `3000_plus`. The amount itself stays on the order (`orders.spend_proof_monthly_minor`, service data).
- Spend provider (`orders.spend_provider`, `order_outcomes.spend_provider`): `openai`, `anthropic`, `google`, `other`.

## E. Funnel and commercial (class B; plan 2 records the first steps, plan 3 the rest)

Event rows with time: scan done, code requested, code confirmed / provider sign-in, report opened, dollar view used, order dialog opened, checkout started, paid, inputs sent, delivered, live, done, refunded, claim filed, custom quote requested/accepted. Each event carries only ids, size, price, currency and counts, and may also carry these enum or boolean props: sign-in `provider`, `created` (new account), code `purpose`, workflow `origin`, `replaced`. Marketing source (UTM) stays in HubSpot and is joined there.

Plan 3 event kinds (`funnel_events.kind`; `funnel_events.order_id` links the order, set null when the order goes; on account deletion and on objection the column goes to null and the `orderId` and `quoteId` props are removed, since the order row and its billing snapshot stay 6 years): `order_dialog_opened`, `checkout_started`, `paid`, `inputs_sent`, `delivered`, `live`, `done`, `refunded`, `claim_filed`, `custom_quote_requested`, `custom_quote_accepted`. Their props, and nothing else:

| Prop | Type | Meaning |
|---|---|---|
| `orderId` | id | The order |
| `quoteId` | id | The custom quote |
| `lines` | count | Order lines |
| `s`, `m`, `l` | count | Lines per size |
| `netMinor` | integer | Net amount in minor units, ex. VAT |
| `amountMinor` | integer | On `refunded` only: the amount refunded, in minor units, VAT included |
| `currency` | enum | `USD`, `EUR`, `GBP` |
| `files` | count | Files sent |
| `items` | count | Inputs in those files |
| `source` | enum | Where the inputs came from: `upload`, `n8n` |
| `reason` | enum | Refund reason: `guarantee`, `partial`, `cancelled`, `no_inputs`, `withdrawal`, `other` |
| `guaranteeOffered` | boolean | The order carries the payback guarantee |
| `via` | enum | On `paid` only: `webhook`, `return` |

Note: an anonymous scan and a later signed-in save of the same workflow share `content_hash`, so analysis deduplicates by it.

## F. Delivery and outcome (class B, plan 3 and the back-office in plan 4)

The most valuable part: what actually happened.

- Fix taxonomy per hotspot: code (e.g. `memory-window`, `tool-description-trim`, `model-downgrade`, `prompt-caching`, `batching`, `trigger-debounce`, `dedupe`, `output-cap`, `routing`, `other`), applied yes/no.
- Hours Ros spent per order (back-office entry) — margin and price calibration.
- Inputs used for testing (count), result equal on N of N, corrections requested.
- Measured week before/after: cost per run, runs, tokens in/out per AI node when n8n reports them, error rate, average duration.
- Guarantee result at 90 days: saved amount, claimed yes/no, refunded yes/no.
- Optional one-question rating after "Done".

Stored in two tables, each linked to the order with `order_id … on delete set null` (unlinked on account deletion and on objection; the facts stay as class A). An account with `users.analytics_objected` gets no new rows.

- `order_outcomes`, one row per order (`unique (order_id)`): `id`, `order_id`, `at`, `size_s`, `size_m`, `size_l` (lines per size), `currency`, `net_minor`, `hours_spent` (numeric 6,2), `inputs_tested`, `inputs_equal`, `week_before_minor`, `runs_before`, `weeks_after` (jsonb, the measured weeks after), `saved_minor`, `guarantee_offered`, `claimed`, `refunded`, `spend_band` and `spend_provider` (section D enums), `country` (ISO 3166 alpha-2, from billing).
- `fix_outcomes`, one row per applied or considered fix: `id`, `order_id`, `at`, `rule_id` (the scanner rule that found the hotspot), `fix_code` (`memory-window`, `tool-description-trim`, `model-downgrade`, `prompt-caching`, `batching`, `trigger-debounce`, `dedupe`, `output-cap`, `routing`, `other`), `applied` (boolean).

Not built in plan 3 (stays here for plan 4): tokens in/out per AI node, error rate, average duration, corrections requested, the one-question rating, and the section G aggregates.

## G. Execution data through the n8n API (class B, plan 3)

Aggregates only, never execution payloads in analytics: runs per day, error rate, duration percentiles, token usage per AI node where n8n stores it (LangChain nodes report token usage), share of runs that reach each AI node.

## H. Market reference data (no client data)

- Price list history: every change to `src/lib/scanner/prices.ts` is versioned (`prices_v`) so old estimates stay explainable.
- Monthly snapshot of the model mix and node popularity from class-A facts.

## I. Order files (service data, plan 3)

Service data that runs an order, not analytics: never part of classes A to C, never used for benchmarks or content, and never gated by an analytics objection. Two kinds: database rows in the API's Postgres (billing details, orders and their fields, order-file records, claims, quotes, refunds, jobs), each with the retention given on its line below; and files, stored on the API's file volume under the account's prefix (`u/{userId}/orders/{orderId}/…`, keys made of ids only), so deleting the account removes the files.

- Billing details (`billing`, one row per account, and the copy frozen on each order as `orders.billing_snapshot`): buyer kind (`business`, `private`), company name (business) or full name (private), VAT number (business, optional), the VIES answer with its check time and consultation number (`vies_request_id`, proof of the check), billing email, address, country, currency. Purpose: invoice and keep tax records. The copy on an order is kept with the order and billing records (6 years); the `billing` row is deleted with the account.
- Withdrawal (`orders.withdrawal_consent_at`, `orders.withdrawal_consent_version`, `orders.withdrawn_at`): when a private person asked us to start within the withdrawal period, and which wording they saw; when a private person withdrew. Purpose: show the consent and handle the withdrawal and its refund. Kept with the order (6 years).
- Guarantee void reason (`orders.guarantee_void`), why the payback guarantee no longer applies: `never_live` when the order was closed, automatically or by the admin’s fallback close, at the end of the 14th day after delivery (Madrid time) without “It’s live” (reminder email on day 11, email when it closes), `late_go_live` when “It’s live” was clicked after that deadline but before the close ran (the order stays open and the guarantee is void). Kept with the order (6 years).
- VIES re-check jobs (`jobs`, kind `vies-check`): when VIES does not answer on a save, a one-shot chain of jobs asks again (after about 5 minutes, 30 minutes, 2 hours and 12 hours). The payload holds the account id, an HMAC of the VAT number (never the number) and the attempt; a finished or cancelled job row is pruned 30 days after it ends, a failed one stays until someone handles it, and the account’s jobs are deleted with the account.
- Order-file record (`order_files`), one row per file: `kind` (`input`, `spend_proof`, `fixed`, `report`), the display name (the client's file name, cleaned: last path part, no control or bidi characters, at most 200 characters), `size` in bytes, `items` (inputs counted in the file, inputs only), `created_at`, `deleted_at`, `counted_at` (when the file was counted in an `inputs_sent` event, so it is never counted twice). Purpose: list the files on the Orders page and in the back office, and count the inputs. Kept with the order (order and billing records, 6 years); `deleted_at` is set when retention removes the file, the row stays.
- Past inputs (`input`, `.json`/`.csv`/`.txt`, uploaded by the client after confirming they hold no personal data, or read from n8n executions): to test the fixed copy against the original. Deleted 30 days after the order is done, refunded or canceled.
- Spend proof (`spend_proof`, `.pdf`/`.png`/`.jpg`): the model provider's invoice for the payback guarantee (terms §9); Ros checks the monthly spend on it (`orders.spend_proof_monthly_minor`, `orders.spend_provider`). At most 5 per order. Deleted 30 days after the claim window closes, 44 days after delivery if the order did not go live by the end of the 14th day after delivery (Madrid time), or 30 days after a refund or cancellation (R18, PF2); on an order never paid, deleted with the unpaid order (30 days after it was created).
- Deliverables (`fixed`, `report`): the fixed workflow and its report, shown to the client only once the order is delivered. Kept until the account is deleted, at most 6 years after payment, or after the last refund if that is later (the 6-year prune removes them with the order).
- Guarantee claims (`claims`, Task 11): when the client asked for the payback guarantee refund (terms §9), the optional message they wrote (at most 2,000 characters), its state (`open`, `refunded`, `rejected`) and, when we close it without a refund, when and our reason (at most 2,000 characters, not shown to the client). Purpose: decide and pay the refund. Kept with the order (6 years). The message is read only by us; it never goes into analytics or a stream event.
- Custom quotes (`quotes`, Task 13): the title we write, workflow and AI-node counts, amount and currency, delivery days, the last day it can be accepted, and the order it became. Purpose: offer and sell a custom fix. An accepted quote is part of its order's records: kept with the order (6 years), also after account deletion (unlinked, `user_id` null); a quote never accepted is deleted with the account.
- Housekeeping cursor (`housekeeping_cursors`): for the daily sweep of stray order files, the id of the last account it finished and when. Purpose: the next run goes on from there, so every account is reached. One row, overwritten every run (an id of a deleted account is replaced at the next run).
- Refunds (`refunds`, Task 11): amount (minor units, VAT included), reason (`guarantee`, `partial`, `cancelled`, `no_inputs`, `withdrawal`, `other`), our internal note, the Stripe refund id, the Holded credit-note id and the progress of the refund's steps. Purpose: return the money once and issue the credit note once. Kept with the order and billing records (6 years).

## J. The n8n connection (service data, plan 3, Task 15)

Service data that runs the n8n sync, not analytics; never gated by an analytics objection (the scan facts a sync writes are, as for uploads).

- Connection record (`n8n_connections`), one row per account: the n8n base URL the client entered (as normalized by the fetch guard), the API key sealed with AES-256-GCM (`key_sealed`; never returned by the API, never logged), `connected_at`, `disconnect_requested_at`, and the last sync's result (`last_sync`: `at`, `syncId`, `total` (workflows read), `added`, `changed`, `noAi`, `failed`, `reason` (an enum), `runsCapped` (workflows whose runs hit the cap) and `listCapped` (more than 500 workflows listed); `last_sync_at`). Purpose: read the client's workflows and executions on their request. Deleted on disconnect, or when the last order that uses n8n data ends if that is later (privacy page), and with the account.
- Synced workflows: the sanitized copy and its scan, stored like an uploaded workflow (`workflows`, `source` `n8n`), plus `n8n_id` (the workflow's id in the client's n8n), `n8n_origin` (the instance it came from: the connection's normalized URL, so ids match only within one instance), `n8n_changed_at` (n8n changed it after its scan), `n8n_runs_per_month` (executions started in the last 30 days, at most 50,000) and `n8n_runs_at` (when that count was read). Workflows without AI nodes are counted in `last_sync`, never stored. Kept until the client deletes the workflow or the account.
- Execution reads: only the executions the client picks as past inputs are read in full, and only their start nodes' output (the trigger items) is kept, as input files (section I), with the execution's n8n id on the order-file record (`order_files.n8n_execution_id`, so a retry never stores one twice). The execution list in the inputs dialog (ids and start times) is shown and not stored.

## K. Settings and back office (service data, plan 4, Task 1)

- Settings versions (`settings_versions`): every save of the back-office settings is a row: the settings as JSON (prices, size limits, delivery days, guarantee days and minimum spends, input limits, the lead email sender and template), when it was saved, who saved it (`saved_by`, the admin's email), whether the save changed what the Terms print (`terms_changed`), and the state of the site rebuild it asked for (`deploy_requested_at`, `deploy_error`). Purpose: run the site and the API from one set of numbers, show the version history, and tell which terms an order was placed under. No client data; the only personal data is the admin's email. Kept (never deleted).
- Marketing consent (`users.marketing_consent_at`, `marketing_consent_version`, `marketing_opted_out_at`, `marketing_last_sent_at`): when the person agreed to marketing email and the wording version they saw, when they opted out, and when we last sent them one (a time only, not a log of emails; it backs the 24-hour double-send confirmation). Purpose: send marketing email only to people who agreed, and honour an opt-out. Deleted with the account.
  Written by (Task 11): the optional box at sign-up (scan email step, sign-in page, and `mc=1` on the Google and Microsoft buttons of the scan step; recorded only when that sign-in creates the account) with version `2026-12-14` (`CONSENT_VERSION`); the profile toggle "Tips and offers" (on: consent with version `profile-2026-12-14`; off: opt-out); the order dialog's "Don't email me tips and offers" (opt-out); the unsubscribe link and the one-click `List-Unsubscribe` POST (opt-out). An opt-out at or after the consent wins; a later consent re-enables. Eligible for marketing email: not opted out, and consented or with a paid order (`worker/lib/marketing.ts`). `users.product_updates` is no longer read or written (superseded by these fields).
- Unsubscribe token (not stored): the link in a marketing email carries the user id and HMAC-SHA256 of `unsubscribe:<user id>` keyed with the server secret `CODE_PEPPER`, so it works without a sign-in and cannot be made for another account. Purpose: one-click unsubscribe. Nothing about it is kept. A request with a valid token is never rate-limited; only requests with a bad or missing token are, per network, through the keyed network hash (`rate_events`, 24 hours, as for sign-in codes).
- Email activity choice (`users.email_activity`, `email_activity_at`, `email_activity_version`; batch 4, owner decision A1): whether the person allows our email provider Brevo to link opens and clicks of our emails to them (default off), when they last changed it, and the wording version of the toggle they saw (`activity-2026-12-18`, `EMAIL_ACTIVITY_VERSION`; a revoke through the link records `revoke-link`). Written only by the profile toggle "Email activity" and the revoke link (`/email-activity`, `POST /api/marketing/email-activity`). Every send through the mailer passes Brevo `contactPixelTrackingConsent` per recipient: `true` only for an address whose account has it on, `false` for every other address (codes, receipts, order email, admin notices), and `false` for every recipient of a message with more than one (a copied billing address: review I1), so Brevo does not link opens or clicks of those to the person (it either counts them only in aggregate or does not track them). Purpose: see which emails are useful and improve them (consent). The opens and clicks themselves are kept by Brevo, not by us; we store only the choice. Deleted with the account.
- Email activity revoke token (not stored): the link in the footer of an email to a person with Email activity on carries the user id and HMAC-SHA256 of `email-activity:<user id>` keyed with `CODE_PEPPER`; its own purpose prefix, so an unsubscribe token cannot stop tracking and a revoke token cannot unsubscribe. Rate-limited like the unsubscribe token (only bad or missing tokens, per network). Nothing about it is kept.
- Admin note (`users.admin_note`): a free-text internal note about the account, written by the admin. Never shown to the client. Purpose: the owner's working notes. Deleted with the account.
- Marketing choice at sign-up (`pending_identities.marketing`): whether the person ticked the marketing box before their email was confirmed; copied to the consent fields when the account is created. Purpose: record consent once the email is verified. Deleted with the pending identity (as in section E).
- Order terms (`orders.guarantee_days`, `orders.terms_version`): the guarantee length in days and the version of the terms in force when the order was placed. Purpose: a settings change never moves an open order's guarantee. Kept with the order (6 years).
- Order terms, inputs and delivery (`orders.inputs_min`, `orders.inputs_max`, `order_lines.delivery_min`, `order_lines.delivery_max`): the past inputs asked for per workflow and each line's working days to deliver, as sold (plan 4, Task 3, ruling T2-r2: Terms §2 and §8 print them). Null on orders created before the change: the live settings apply to those. Purpose: a settings change never moves a paid order's due date or the inputs it asks for. Kept with the order (6 years).
- Failed job handling (`jobs.handled_at`, `jobs.handled_note`): when the admin dealt with a failed background job by hand or queued it again from the back office, and an optional note (at most 500 characters, written by the admin; a retry records "Retried as job N"). Purpose: a failed job the admin has dealt with no longer puts its order under "Needs me" (plan 4, Task 8, ruling T8-r1). Service data with no client content of its own; kept as the job row is.
- Settings version on analysis rows (`workflows.settings_v`, `scan_facts.settings_v`): the settings version live when a saved or n8n scan was made (null for anonymous scans). Purpose: tell which size limits and prices a scan result was computed under. Kept as the row is: `workflows` until the client deletes the workflow or the account, `scan_facts` as section C.

## Rules for using the data

- Analysis and benchmarks use classes A and B; class C only after redaction (names, emails, phone numbers, URLs, numbers that look like ids are removed before any analysis or embedding).
- **Content:** never quote a client's prompt or describe a workflow so it can be recognised without written permission. Publish aggregates ("in N of M workflows…") only with at least 30 workflows behind the number and at least 5 accounts, or rewritten examples labelled "Example".
- The privacy notice states these purposes (service improvement, benchmarks, publishing aggregated findings) under legitimate interest, and that anyone can object by writing to us; an objection removes their class-B links (`user_id`, `workflow_id`, `order_id` set to null and the `orderId`/`quoteId` event props removed, including `order_outcomes.order_id` and `fix_outcomes.order_id` for that account's orders, and `content_hash` and `instance_hash` on their `scan_facts` rows), stops new collection for that account (`users.analytics_objected`) and excludes that account's stored workflows (class C) from any analysis. The sanitized copies stay as service data (report, orders) until the user deletes the workflow or the account.
- Terms and the DPA allow Datonum to create and use de-identified and aggregated data from the service.
- Feature extraction is versioned. Class-A rows from anonymous scans can't be recomputed later, so extraction collects generously from the start; saved workflows (class C) can be re-extracted when `features_v` changes.
