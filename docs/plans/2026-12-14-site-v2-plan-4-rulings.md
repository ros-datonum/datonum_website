# Plan 4 rulings (back office, settings, marketing consent)

Executed 14–15 Dec 2026 on branch site-v2-plan4 (a1bd336..HEAD). Spec: docs/plans/2026-12-14-site-v2-plan-4-backoffice-design.md (approved by Ros 14 Dec 2026). Plan: docs/plans/2026-12-14-site-v2-plan-4-backoffice.md; its rulings W1–W13 stand as written there. Below: every ruling the controller made during execution, what was parked after the final review, carries, open items for Ros, and the deferred minor findings.

## Decided by Ros (14 Dec 2026)

Recorded in the design doc, items 1–7: everything on the Backoffice boards except "Opened" and "Emails sent"; no volume discount block; consent by a separate optional checkbox, clients may be emailed unless they opt out, unsubscribe link in every marketing email; the lead email is sent from the back office; only the lead template and sender are editable among emails; the guarantee period is editable; settings apply to the API at once and the site rebuilds itself after Save (approach 1).

## Rulings

- PF4-1: `worker/routes/adminCore.ts` (admin-only, no feature flag) is mounted before the `orders`-flagged admin router; unmatched paths fall through. Cost if wrong: one mount moved.
- PF4-2: `termsVersion` = the version of the latest settings save that changed what the Terms print, else 0; `termsUpdatedAt` its date. Cost: none.
- PF4-3: consent and opt-out are tested from the client side in Task 11; the admin Scans row states are tested in Tasks 10 and 12. Cost: none.
- PF4-4: client-facing copy is humanized by the controller and handed to implementers verbatim. Cost: none.
- T2-r1: a saved workflow keeps its stored size until it is scanned again. Cost: none.
- T2-r2: each order freezes its delivery days per line and its inputs range (as well as the guarantee period and Terms version), because the Terms print them. Cost: four nullable columns.
- T3-r1: the n8n pick count and the payment banner use the order's frozen values. Cost: none.
- T5-r0: when the API's settings version cannot be read, the deploy shortcut assumes no change and logs one line. Cost: a missed rebuild until the next Save.
- T7-r1: the Refunded tab = status `refunded`, or `cancelled` with a finished refund; the Orders badge shows Active. Cost: none.
- T8-r1: failed jobs always have an action: Retry (re-queue the same job; a timed-out last attempt keeps its lease) and Mark handled (`jobs.handled_at`, `handled_note`). Cost: two routes, two columns.
- T8-r2: the board's order search and the workflow export download are in scope. Cost: one parameter, one route.
- T11-r1: accepting a custom quote offers the same unticked opt-out as an order (LSSI 21.2). Cost: one checkbox.
- T11-r2: the order-dialog checkbox "Don't email me tips and offers." plus the privacy row is the notice to clients that we may email them; no extra sentence. On Ros's legal approval list. Cost if wrong: one sentence later.
- T11-r3: a one-click unsubscribe with a valid token is never rate-limited (mail providers post from shared addresses); bad or missing tokens are. Cost: none.
- T12-r1: lead email drafts never send a broken or false sentence: `{hotspots}` renders "1 place"/"4 places"; a sentence whose variable has no truthful value (no estimate, custom size, 0 hotspots) is left out and the dialog says so; the saving shows as "US$…" next to a non-USD price. The default subject and one body sentence changed accordingly. Cost: default copy Ros can rewrite in Settings.
- T15-r1: the client page has "Record unsubscribe" for unsubscribe requests that arrive by email. Cost: one route, one button.
- F-r1: the final review's findings were fixed in one wave.
- F-r2: the browser sends the Terms version it showed with every order and quote acceptance; the server refuses with 409 `terms_changed` when the live Terms version differs, so the terms a client saw are the terms frozen on the order. Cost: one reload for a client mid-order during a Terms change.
- F-r3: a normal commit deploy fails (and rolls back) when the API's settings version is readable and differs from the site's, instead of publishing default prices. Cost: pushes fail loudly until `SETTINGS_URL` is set on the VPS (docs/launch.md says when).
- Save sends the version the form was loaded from; the server refuses a stale Save with 409 and the page offers Reload.

## Parked after the final review (carry to the next plan)

- R1. `src/islands/AdminScans.ts` reloads on `scan`/`client` events but not on `order_paid`, so a lead who pays keeps a stale row until a reconnect. Add `order_paid` to the filter.
- R2. `deploy/github-deploy.sh` normal-path settings check treats a briefly unreadable site marker as a mismatch. Skip the check when the marker value is empty.
- Can wait: stacked JSDoc in `src/lib/adminApi.ts`; the retry path for an already-running commit skips the F-r3 check; pages cached from before the deploy show a generic error instead of the `terms_changed` message for one deploy cycle; the settings cache assumes one API process.

## Open for Ros (before launch)

- Approve the plan 4 legal text: the privacy rows for tips and offers and for client notes, the retention lines and the rights sentence; the Terms tokens for the guarantee, delivery and inputs; the §9 sentence used when no size has a guarantee; the order-dialog opt-out as the notice for clients (T11-r2). Whether refunded or withdrawn buyers still count as clients for LSSI 21.2 is a question for the lawyer.
- Launch checks in docs/launch.md "Plan 4 launch checks": set `SETTINGS_URL` after the first plan 4 deploy, then `GITHUB_DEPLOY_TOKEN` and one Save that rebuilds the site; test one-click unsubscribe from a real mailbox; unsubscribe requests by email are recorded with "Record unsubscribe".
- Carried from plan 3b and still open: the gestor questions, the lawyer questions, the off-site backup (ai_stack_infra PR #49), `.env.api` in the password manager, `LEGAL_PUBLISHED` on launch day.

## Deferred minor findings (can wait)

- Task 1: duplicate import in tests/worker/settings.test.ts.
- Task 3: no route-level tests for a raised minimum spend, a claim on day 151 of a 120-day order, or the spend-proof recheck on 120 days (unit tests pin the logic).
- Task 4: unused parameter in `spend()` in src/config/legal.ts; no built-HTML check for leaked guarantee markers; the §9 hard-code regex is narrow; privacy guarantee lines are not gated when no size has a guarantee.
- Task 5: an unreadable site marker with a readable API version triggers a rebuild (untested).
- Task 6: `publishAdmin` inside the try in `requestSiteDeploy` can report `internal` after the state was stored.
- Task 7: indentation in worker/lib/n8n.ts; no test for the n8n-sync scan event; CSS rule order in admin.css; accounts created by a quote publish no client event.
- Task 8: a list reload drops older pages; AdminOrders.ts is large (the panel could split out); failed-job time shows `run_at`.
- Task 9: the refund dialog does not follow live events while open (the server stays authoritative); step 3 label after earlier partial refunds.
- Task 10: the scans query reads all anonymous scan facts per page; revisit if the table grows.
- Task 12: two simultaneous sends could both pass the 24-hour check (the UI prevents it); the "Left out" note lists variables the template may not use.
- Task 13: the Holded contact link relies on URL encoding (a pattern check would be stricter); the client's workflows list caps at 200 without a notice.
- Task 14: the settings e2e restores only the S and M USD prices; the Terms notice hides while another field is invalid; focus after Reload.
- Flaky tests to watch: pg QA2 LISTEN-reconnect; refund.test "cancel: the failed partial refund is retried"; portal n8n.spec.ts:329 and payment.spec.ts:71.
