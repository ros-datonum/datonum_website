# Plan 3b requirements (from Ros, 13 Dec 2026, and the plan 3 carries)

Repo /home/claude/site-v2, branch `site-v2-plan3b` (cut from `site-v2` at 9c80326, the merge of plan 3). Plan 3 is merged into `site-v2`, not deployed, all feature flags off. Plan 4 (back office) comes after this plan and builds on the order and billing core, so this plan lands first.

Ros's standing rules: no polling (event-driven, one-shot timers only, every timer in `src/` marked `// timer-ok:`); never push to `main`; tokens only in components; US English client copy, company voice "we", every new client string through the humanizer before it is final; legal text states exactly what the code does; nothing collected outside `docs/data-catalogue.md`; migrations additive — `0002_orders.sql` has NOT been deployed yet, so it may still be edited in place (decide per change; a new `0003_...` file is also fine). No Russian or sanctioned products. Ros is already registered in ROI/VIES (Spanish NIF-IVA) — never ask about it.

## A. Private individuals can order (Ros, 13 Dec 2026; B2B-only was dropped on 18 Nov 2026)

Today terms §1 say "We sell to businesses only" and billing requires a company name. Change:
1. Billing: the client chooses "business" or "private person". Business: company name required, VAT/tax ID optional (as today). Private person: full name, billing email, address, country; no company, no VAT ID. Stored on the billing row (new column(s)); frozen on the order with the tax treatment.
2. Tax treatment (`worker/lib/tax.ts`, shared with `src/lib/orderView.ts`/billing view):
   - private person in the EU, Spain included → Spanish IVA 21%.
   - private person outside the EU → open question for the gestor: if the service falls under art. 69.Dos LIVA (consultants, engineering, experts…), it is not subject to Spanish VAT; otherwise 21%. Until the gestor answers, default to charging 21% (conservative), behind ONE named constant so flipping it is a one-line change with its invoice note (the note text for the not-subject case is a gestor question too — leave a bracketed placeholder that `npm run prelaunch` catches).
   - businesses: unchanged (non-EU → not subject, note Art. 69.Uno.1.°; EU non-ES with a VIES-valid number → reverse charge; ES and EU without a valid number → 21%).
3. EU consumer rights: a consumer has a 14-day right of withdrawal for services. To start work at once, the checkout for a private person needs an explicit consent checkbox: they ask us to start now and accept that they lose the right of withdrawal once the work is fully delivered; if they withdraw before that, they pay for the work done so far (proportionate). Record the consent (time, wording version) on the order. Terms get a consumer section; a withdrawal path for consumers (how to withdraw within 14 days, refund rule) must exist — it may reuse the existing cancellation/refund flow; spell out how in the plan. The payback guarantee and other terms apply to consumers too unless the plan finds a reason they can't.
4. Price display: site prices are shown "ex. VAT". EU consumer price rules expect consumers to see the final price including tax. This is an OPEN DECISION for Ros — the plan must present 2–3 options with pros/cons and a recommendation, and pick the recommended one as the default so the plan stays executable.
5. Holded: an invoice to a private person is issued to their name and address, no VAT ID; contact created as a person. Credit notes the same.
6. Legal and data: terms (remove "businesses only", consumer section, withdrawal), privacy (billing data of private persons: name, address; legal basis = contract), DPA stays for business clients only (say so), data catalogue (new fields first), launch guard placeholders.
7. Portal UI for the choice: no board covers it; compose from existing tokens and the existing billing form patterns. Copy humanized.

## B. Remove volume discounts (Ros, 11 Dec 2026)
`src/config/pricing.ts` still has `DISCOUNTS = [{from:3,pct:10},{from:5,pct:15}]`. Ros decided on 11 Dec: no volume discount for now; any future discount goes on the invoice as a whole. Remove it everywhere it shows or applies (quote, order lines, scan copy, emails, catalogue wording), keeping the `discount` field shapes only if removing them costs more than leaving them at 0 — plan decides and says why.

## C. VIES (Ros questioned checking "every time"; agreed: check when the number is entered or changed)
1. Re-check on save when the stored answer is `false` (today an unchanged number with a stored false is never checked again).
2. Store the VIES consultation number (requestIdentifier) as proof: VIES returns it when the request carries our own VAT number — new env name `DATONUM_VAT_ID` (name only in `.env.api.example`, value on the VPS). Store it with the check time on the billing row and freeze it on the order.
3. When VIES doesn't answer on save, queue a one-shot re-check job with backoff (a few attempts), event-driven, no polling; the result updates the billing row and publishes a billing event on the stream.
4. At order time keep QA44 (refuse with 503 `vies_unavailable` when still unknown) — confirmed by Ros on 13 Dec 2026 ("fewer orders, less hassle"). Carry C7: apply the same guard to the row reloaded after a concurrent billing save (`ensureVies`, `worker/lib/orders.ts`).

## D. Never-live close (Ros, 13 Dec 2026)
Ros decided on 13 Dec 2026: an order that hasn't gone live 14 days after delivery is closed AUTOMATICALLY (today it is a manual admin action, PF2: `delivered → done`, guarantee void, required note). Add: (1) a client reminder email a few days before the 14-day go-live deadline (default: day 11 after delivery); (2) an automatic close at delivery + 14 days (`delivered → done`, guarantee void, an `order_events` note saying it was closed automatically, actor `system`), with the same side effects the manual close has today (funnel event, spend-proof timers, stream event); (3) a client email when the order is closed this way. Both are jobs queued in `onTransition` on `delivered`; each handler re-checks that the order is still `delivered` and not live, and does nothing otherwise. Decide whether the admin manual close stays (e.g. for an earlier close on the client's request) and say why. Copy humanized; catalogue and the Emails list updated; terms/privacy text that describes the 14-day rule updated to say the close is automatic.

## E. Carries from the plan 3 final review (docs/plans/2026-12-11-site-v2-plan-3-rulings.md, "Carries")
- C1: the `stripe-failed` admin email must check whether a credit note was already approved for that refund; if so it must not tell Ros to refund again from the admin API (that issues a second credit note) and must say how to refund without step 2. Consider giving the admin refund API a flag that skips the credit note, or an explicit "resend refund for this failed refund" path that reuses the credit note — plan decides.
- C2: a failed refund event arriving before `stripe_refund_id` is stored falls back to `refund.metadata.refundId`; a failed refund matching no row sends an admin notice.
- C3: `runRefund` steps 3 and 4 re-check `steps.failed` inside their transactions.
- C4: log `N8N_DENY_IPS` entries the parser skips, at startup.
- C5: make the rollback block in `docs/launch.md` self-contained (umask 077, set_env definition, compose project lookup).
- C6: InputsDialog — no "already have these executions" notice when part of the send stored new files.
- C8: 429 copy names the real window (up to an hour); email 8 "You cancelled" → "You canceled".

## Out of scope
Back office screens (plan 4), classifier (plan 5), deploy/launch steps beyond docs/launch.md edits, `.github/`, Dockerfiles.
