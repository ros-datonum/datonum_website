# Plan 3b rulings (individuals as buyers, VIES proof, withdrawal, automatic never-live close, plan 3 carries)

Executed 13–14 Dec 2026 on branch site-v2-plan3b (9c80326..HEAD). Plan: docs/plans/2026-12-13-site-v2-plan-3b-private-clients-and-fixes.md; requirements: docs/plans/2026-12-13-site-v2-plan-3b-requirements.md. Below, in order: Ros's decisions, every ruling the controller made during execution, findings parked after the final review, carries, open items, and the deferred minor findings. Ledger lines are copied as written.

## Decided by Ros (13 Dec 2026)

- Individuals can buy, not only businesses (B2B-only dropped 18 Nov 2026). Billing has one opt-in checkbox "I’m buying as an individual, not a business"; business is the default.
- Client copy says "individual".
- Price display: option B — the ex.-VAT list price stays the headline, with the individual's price incl. VAT next to it.
- No volume discount (11 Dec 2026).
- VIES is checked when a number is entered or changed; when VIES is still unknown at order time, the order is refused.
- An order not marked live by the end of the 14th day after delivery (Madrid time) closes automatically, with a reminder on day 11 and an email on close.
- Custom quotes carry no payback guarantee.
- Ros is registered in ROI/VIES (Spanish NIF-IVA).

## Rulings

- Ruling PF-B1: Task 1 removes the launch.md §1 discount sentence; Task 11 only verifies it is gone — cost if wrong: none.
- Ruling PF-B2: Task 5 privateHint becomes "We invoice you by name. 21% Spanish VAT is added at checkout." (humanized with the rest) — the plan's draft contradicted option B (prices ex. VAT) — cost if wrong: one string.
- Ruling PF-B3: every "humanizer pass by controller" block is humanized by the controller right before that task's dispatch and handed over as a copy file in the workspace; the implementer uses it verbatim — cost: none.
- Ruling PF-B4: Task 10's tooManyText goes through saveError via an options object (saveError(code, { kind, retryAfter })) — the positional second arg is taken by kind — cost: none.
- Ruling QB1: job payload carries vatKey = HMAC-SHA256(CODE_PEPPER, normalized vatId) (hex) instead of the VAT number; the handler compares it with the row's number hashed the same way; and accountDeletionStatements deletes (not cancels) the account's vies-check jobs; widen scope to worker/lib/accounts.ts — privacy: no VAT number in jobs at all, also after a number change — cost: one HMAC helper.
- Ruling QB2: when VIES answers a requester error (INVALID_REQUESTER_INFO or similar userError about the requester), retry once in the same call without the requester and log the error code (no PII); log the userError code for other non-outage errors; warn once at startup when DATONUM_VAT_ID is set but malformed — a wrong VPS value must not block EU business orders — cost: a check without consultation number until fixed (visible in logs).
- Ruling QB3: null taxLine copy becomes 'We couldn’t check your VAT number just now. We’ll try again over the next day, or you can save again to check now.' (humanized; the chain spans ~14.5 h).
- Ruling QB4: a private order queues an order-received confirmation email (consent + withdrawal block) in markPaid's transaction, independent of Holded, so the art. 8(7)(b) confirmation precedes any work; email 3 keeps its block — cost: one extra email for individuals.
- Ruling QB5: private email 3 shows a 'VAT 21%' row between the lines and 'Total, incl. VAT' — cost: none.
- Ruling QB6: the 'Withdraw from contract' control becomes a visible secondary button (outlined, not a quiet link), still not primary — art. 11a asks for a prominently displayed function; the one-primary rule stays — cost: one style change (final fix wave).
- Ruling QB7: plural wording for multi-workflow orders accepted after a controller humanizer check (plain, matches the singular copy) — cost: none.
- Ruling QB8: the go-live deadline is the END of the Madrid day of deliveredAt + 14 days — the close timer, the guarantee go-live cutoff in the live route (import the shared constant/helper, no duplicate) and the shown date all use it (same pattern as withdrawUntil) — the copy says 'by {date}' — cost: one helper; scope widened to worker/routes/orders.ts.
- Ruling QB9: plural copy 'They weren’t marked live within 14 days, so we closed the order.' and 'If they aren’t marked live by then, we’ll close the order.'; on done, cancel only the reminder key so a successful close job ends 'done'.
- Ruling QB10: a failed refund row with creditStartedAt but no credit-note id counts as 'may have a credit note' — the admin refund route refuses it like one with an id (same 409 + refundId) and the stripe-failed email says to check Holded and use the retry route; the unmatched-failure email is deduped per Stripe refund id, not per event — fold into Task 9's fix round — cost: internal copy only.
- Ruling QB11: a retry whose failed row already completed step 4 skips email 8 and the 'refunded' funnel event (the client was told once; analytics count one refund) — cost: none.
- Ruling QB13: add an admin path to record a withdrawal received by email: POST /api/admin/orders/:id/withdraw { receivedAt } reusing withdrawOrder (window checked at receivedAt, receivedAt ≤ now, actor admin, same emails, same refund rules) + launch.md manual note — terms §15 promises email withdrawal — cost: one admin route (Task 11 fix round, scope widened to worker/lib/withdrawal.ts and worker/routes/admin.ts).
- Ruling QB14: FAQ and llms.txt read PRIVATE_NON_EU_RULE/SPANISH_VAT_PCT instead of hard-coding 21% for individuals, so a flip needs only the terms §6 variant and the email 3 label decision.
- Ruling QB15: withdraw/cancel with a failed refund holding a credit note → queueRetry that row + queueRefund(left − failed.amount) in the same tx — automatic and correct accounting — cost: more refund-path code.
- Ruling QB16: show the individual's incl.-VAT price on the report card, the quote card (grossMinor from the API) and email 9, so terms §5 holds as written — cost: small UI/email changes.
- Ruling QB17: on withdrawal_consent_required the client re-reads billing and redraws with the consent box.

## Parked (task and final reviews)

- admin email withdrawal checks status at record time, so an email received before delivery but recorded after gets 409 — Ruling: lawyer/ops question; launch.md states it; Ros records same day — cost: a late-recorded withdrawal needs a manual refund.
- refundRest break → continue past oversized held rows + test — Ruling: reachable only after Ros's explicit newCreditNote; carry D1 to plan 4's refund work. Cost: an orphaned credit note Ros chose to leave.
- REFUND_WHY.cancelled 'refunded it in full' when only the rest was refunded — Ruling: carry D2 (copy pass before launch). Cost: wording.
- earmarked minors not in the wave (duplicated terms-label markup; one confirm question at a time; e2e ack by subject; e2e scan-private after currency switch; grossMinor vs taxForLines parity test) — Ruling: carry D3, can wait (final review triage). Cost: none functional.

## Carries for plan 4 and before launch

- D1. `refundRest` (worker/lib/refund.ts): continue past a failed held row larger than what is left instead of stopping, and test that branch. Reachable only after an admin refund with `newCreditNote: true`. Plan 4 refund work.
- D2. Email 8 for a client cancel says "we refunded it in full" even when only the rest was refunded; say "the rest" when the amount is below the total. Copy pass before launch, through the humanizer.
- D3. Can wait: duplicated terms-label markup in OrderDialog.ts/Orders.ts; one confirm question open at a time on an order card; e2e finds the withdrawal ack by subject; e2e checks the scan's individual line after a currency switch; a parity test of `grossMinor` against `taxForLines`.
- Launch checks: one real billing save with an EU VAT number, with `DATONUM_VAT_ID` set, stores a `vies_request_id`; Holded accepts `contact_name` on credit notes and person contacts (`is_person`); the gestor questions and lawyer questions in docs/launch.md.

## Open for Ros

- Gestor questions (plan 3b, "Gestor questions"): art. 69.Dos for individuals outside the EU (`PRIVATE_NON_EU_RULE` ships as 21%); electronically supplied service / OSS; Verifactu invoices to individuals without a NIF; foreign VAT registration; a 0% tax key; partial credit notes for withdrawals.
- Lawyer questions (plan 3b, "Conflicts found", last paragraph), including whether a withdrawal emailed before delivery but recorded after it must still be honoured (today the admin path refuses it; record email withdrawals the same day).
- Not yet done (from plan 3): the off-site backup (ai_stack_infra PR #49, R2 token, env file, test restore) and `.env.api` in a password manager.

## Deferred minor findings

- Task 1: minor (deferred): Holded invoice items carry description:null (could drop the key; mirror test relies on null equality). — Status: can wait.
- Task 2: minor (→ final fix wave): business branch of taxTreatment uses literal ratePct 21 (use SPANISH_VAT); private check constraint doesn't require vies_checked_at null; catalogue section I intro says 'file volume' but new bullets are DB rows. — Status: fixed in the final fix wave.
- Task 3: minor (deferred): no real-PG race test for deletion vs a locked vies-check handler; orders.ts:308 comment still says 'few minutes'; plan doc line 158 stale draft copy (superseded by QB3). — Status: the orders.ts comment and the plan line are fixed in the final fix wave (plan text superseded by QB3); the real-PG race test can wait.
- Task 4: minor (deferred → final review): flaky portal e2e n8n.spec.ts:329 in the full run (pre-existing at 29c8309). — Status: can wait (pre-existing flake; passes alone).
- Task 4: minor (deferred): sameBuyer compares company name/VAT id exactly (case/space change → new contact; safe direction). — Status: can wait (errs on the safe side).
- Task 5: minor (→ final fix wave): terms-label markup duplicated in OrderDialog.ts and Orders.ts with a fragile .replace('Terms') link; Orders.ts quote ticks not reset when buyer changes. — Status: quote ticks reset fixed in the final fix wave; the duplicated terms-label markup is carry D3.
- Task 5: minor (deferred): quote row with no billing shows business boxes until reload; repeated kind literals in orderView.test.ts. — Status: can wait.
- Task 6: minor (→ final fix wave): files.test.ts flaky when a random key contains 'etc'. — Status: fixed in the final fix wave.
- Task 6: minor (→ final fix wave): server test at 23:59 Madrid on the last day (expect 200); e2e finds the acknowledgement by subject; refresh the card after a successful withdraw/cancel; 'full amount' wording after an earlier partial refund; close one confirm question when the other opens; QB6 control style. — Status: 23:59 test, card refresh, ack wording and QB6 style fixed in the final fix wave; e2e ack by subject and one confirm at a time are carry D3.
- Task 6: minor (deferred): withdrawal email templates split across orderTimers.ts and withdrawal.ts. — Status: can wait.
- Task 8: minor (→ final fix wave): stale comments orderView.ts:561/592, emails.ts:483 ('GO_LIVE_DAYS after delivery'). — Status: fixed in the final fix wave.
- Task 9: minor (deferred): unmatched email check-then-insert without lock (rare duplicate admin email); emailedBy derived from step 4 only (refunded event could double if failure lands between steps 3 and 4). — Status: can wait.
- Task 7: minor (→ final fix wave): e2e assert scan-private after a currency switch; parity test grossMinor vs taxForLines. — Status: carry D3.
- Task 7: minor (deferred): PRICES fallback to USD in grossMinor; hardcoded '21%' in FAQ/llms.txt. — Status: the hard-coded 21% is resolved by QB14; the USD fallback can wait.
- Task 10: minor (→ final fix wave): stranded doc comment around tooManyText/quoteErrorText in orderView.ts; tautological saveError assertion in billingView.test.ts; stale 'cancelled' test titles in claim.spec.ts and payment.spec.ts. — Status: fixed in the final fix wave.
