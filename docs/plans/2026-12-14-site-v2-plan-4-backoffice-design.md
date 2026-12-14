# Site v2, plan 4: the back office (design)

Status: approved by Ros on 14 Dec 2026; built and merged into `site-v2` (PR #7). Rulings made while building: `docs/plans/2026-12-14-site-v2-plan-4-rulings.md`. Branch `site-v2-plan4`, cut from `site-v2` at a1bd336.

## Intent

Ros runs the business from the back office. He does not look at the database or call the API by hand; every fact he needs about an order, a client or a scan, and every action he takes on them, is on a back-office screen. Plans 3 and 3b built the admin API for orders, refunds, claims, withdrawals and quotes; plan 4 puts the screens on top of it and adds what the design canvas has that the API does not: scans and leads, clients, settings, and a marketing email to leads.

Success: Ros can take an order from paid to done, refund it, answer a lead and change a price without leaving the back office, and every screen stays current by itself.

## Spec

- Design canvas https://claude.ai/artifact/2ku4AWNUJCyJyco54NAMje, boards **Backoffice** (pages Orders, Scans and leads, Clients, Settings) and **Backoffice-Refund**. The boards are the source for layout and copy, with the changes in "Decided by Ros" below.
- Admin API: `worker/routes/admin.ts` (plans 3 and 3b), rulings in `docs/plans/2026-12-11-site-v2-plan-3-rulings.md` and `docs/plans/2026-12-13-site-v2-plan-3b-rulings.md`.
- Data catalogue: `docs/data-catalogue.md`.
- Design system: the tokens in `src/styles/`, DESIGN.md (project doc `claude/datonum-design-system-DESIGN-2026-12.md`).

## Decided by Ros (14 Dec 2026)

1. Scope: everything on the Backoffice boards. Exceptions: no "Opened" column and no "Emails sent" list for now (we do not log sent emails or track opens).
2. No "Volume discount" block in Settings (the discount was dropped on 11 Dec 2026).
3. Marketing consent: a separate checkbox at sign-up. It is optional and starts unticked. Clients who paid for an order can also get marketing email without it, unless they opted out (LSSI art. 21.2). Every marketing email carries an unsubscribe link.
4. The "Email" button on a lead sends from the back office: a dialog with a subject and a text pre-filled from the scan, sent through Brevo. The unsubscribe link is added automatically.
5. Of the email texts, only the marketing template for leads (and the sender) can be edited in Settings. Transactional emails stay in code.
6. The guarantee period (90 days today) is editable in Settings, like the rest of the guarantee.
7. Settings take effect at once on the server, for new orders and quotes. The site rebuilds and redeploys by itself after "Save" and shows the new values within a few minutes (approach 1 below). Instant prices on the static pages can come later.

## Goals

- Every admin API action has a control on a screen; every admin read has a view.
- The Orders list and the order panel refresh from the `admin` and `order` stream events (R29, QA32), never on a timer.
- Settings for prices, size limits, delivery days, guarantee, input limits, the sender and the lead template, stored on the server and used by the API at once.
- A lead email that is legal to send: only to people who consented or are paying clients who did not opt out, always with a working unsubscribe link.

## Non-goals

- Email open tracking and a sent-email log (Ros, item 1).
- Editing transactional email texts (item 5).
- Runtime prices on the static pages (item 7; can be added on top later).
- The analytics left in the data catalogue for plan 4 (tokens per AI node, error rate, duration, corrections requested, the one-question rating, section G aggregates). They are not on the boards; they move to plan 5 with the classifier.
- More than one admin, roles or permissions. `ADMIN_EMAILS` stays the access list.

## Anti-goals

- A back office that polls. Every refresh comes from a stream event, a reconnect or Ros's own action.
- A Settings change that silently changes the price of an order already created or a quote already sent.
- A marketing email that reaches someone who did not consent or who unsubscribed.
- A site build that publishes old prices because the API did not answer.
- Any action that can issue a second credit note for the same refund (the plan 3 and 3b guards stay in force).

## Constraints

- Never push to `main`; it deploys. PRs go into `site-v2`.
- Do not edit `.github/` or the website `Dockerfile`.
- No secrets in Git; new secrets go in `.env.api` on the VPS and are listed in `.env.api.example` and `docs/launch.md`.
- Tokens only, no literal hex or font-family in a component; light and dark themes; WCAG AA in both. No pills, no eyebrows, no glow.
- Back-office copy is US English. It is internal, so it does not need the humanizer, but the lead email template default, the consent checkbox, the unsubscribe page and every privacy or terms change do.
- No polling anywhere (Ros, standing rule).
- Feature flags stay off in committed config.

## Approaches considered (Settings to the site)

1. **Settings in the database; "Save" triggers a redeploy (chosen).** The API reads settings from Postgres, so new orders and quotes use them at once. Save triggers the existing `Website checks and deployment` workflow with `workflow_dispatch` on `main`. During the build the site fetches the settings from the API; on the VPS a failed fetch fails the build, so the live site keeps its old pages instead of publishing old prices. Cost: the static pages lag by a few minutes; one GitHub token on the VPS that can only run workflows of this repository.
2. **Approach 1 plus runtime prices in the browser.** The pricing block and the order calculator fetch settings live; the redeploy updates the HTML for search engines and llms.txt. Instant for visitors, but more work, and for a few minutes search engines and visitors see different numbers. Can be added on top of 1 later.
3. **"Save" commits to the repository.** Git stays the source of truth with a history of changes, but the API only gets the new values when its own container is rebuilt by hand on the VPS, so even orders do not change at once, and the system would hold a token that can write to `main`. Rejected.

## Design

### Access and shell

- Feature flags (ruling, controller, builder check): the back office shell, Scans and leads, Clients, Settings, the lead email, the consent checkbox, the unsubscribe page and `GET /api/settings` need no flag; the admin routes for them are mounted outside `requireFeature('orders')`. Order and refund screens and their routes keep following `orders`, and are hidden while it is off. Cost if wrong: one mount moved.

- Pages under `/admin` (`/admin`, `/admin?order=<id>` as a deep link that opens the panel, `/admin/scans`, `/admin/clients`, `/admin/client?id=<id>`, `/admin/settings`; query strings because nginx and the e2e static server serve no dynamic path segment), static Astro pages with islands like the portal, `noindex`, excluded from the sitemap and llms.txt.
- The API already checks `ADMIN_EMAILS` on every `/api/admin/*` route. A signed-in non-admin who opens `/admin` sees a plain not-found page; a signed-out visitor goes to sign-in and comes back.
- Left navigation as on the board: Orders (count of active), Scans and leads (count), Clients (count), Settings; the admin's name and Sign out.
- Desktop first. On a phone the list stacks and the order panel opens full screen.

### Orders

- List with the board's tabs: Active, Needs me, Measuring, Done, Refunded, All, each with a count. "Needs me" means the admin has to act: paid and not started, inputs received, a claim open, a failed job or refund, a quote accepted, a withdrawal or close to confirm. The list reads `GET /api/admin/orders` (extended with what the tabs and columns need: sizes per line, amount, due date) and refreshes on stream events.
- Order panel (`GET /api/admin/orders/:id`): client, workflow(s) with size and hotspots, payment with the Holded invoice number, status control, files from the client with download, send a reminder, deliverables upload, testing figures, measurement, hours, fixes, internal note (`orders.admin_note`), the event history, refunds with their steps, the claim with "close without refund", and the admin withdrawal path (date received). Each control calls the existing route; errors show inline.
- Status control shows only the transitions the server allows for the current status; "Done" before the go-live deadline is refused by the server as today.
- Custom quote: a "New quote" action that calls `POST /api/admin/quotes` (title, workflow and AI-node counts, amount, currency, delivery days, last day to accept). Quotes are listed on the client page.

### Refund

- The Backoffice-Refund dialog, opened from "Refund order". Reasons: guarantee (default amount from the claim, as QA36), partial (amount entered), other. It shows the three steps (Stripe refund, Holded credit note for the invoice, status and client email) and calls `POST /api/admin/orders/:id/refund`. A failed refund shows its retry (`POST /api/admin/refunds/:id/retry`), which reuses the credit note.
- Carry D1 is fixed here: `refundRest` continues past a failed held row larger than what is left, with a test of that branch.

### Scans and leads

- Every scan, newest first, paged. Signed-in scans come from `workflows` (one row per account, with its workflows, hotspots, sizes, whether the report was opened from `funnel_events` `report_opened`, and the order it became). Anonymous scans come from `scan_facts` with `source = 'anonymous'`; they have no visitor id, so each is its own row ("No email yet"), with the numbers the facts hold. They are not grouped.
- "Not ordered · N days" counts from the first scan of the account.
- "Email" shows only for people the marketing rule allows (below); for others the row says why not ("No consent").

### Lead email

- Dialog: To (the lead's email, read only), Subject, Text. Subject and text are filled from the template in Settings, with variables for the first name if known, the workflow name, the hotspot count, the estimated saving per month and the size and price. Ros edits and sends.
- Sent through the existing Mailer from the marketing sender in Settings, `reply-to` Ros's address. The server appends the unsubscribe footer; the admin cannot remove it.
- The server re-checks eligibility at send time. One email per lead per send action; a second send to the same person within 24 hours asks for confirmation.

### Marketing consent and unsubscribe

- Every place an account is created by the visitor gets the same optional, unticked checkbox: the scan's email-code step and its Google and Microsoft buttons (the main source of leads, which is what the scan-then-email sequence is for), and the sign-in page (Auth board) for a first sign-in. For provider sign-in the choice is carried with the pending scan and saved when the account is created. Accounts created by an admin quote get no consent. Ruling (controller, builder check): without the scan step almost every lead would show "No consent". Copy goes through the humanizer; default draft: "Email me tips and offers about my workflows. You can unsubscribe at any time."
- Stored on `users`: when consent was given and the wording version (as with the withdrawal consent), and when the person opted out. The Profile toggle "Product updates" becomes this same setting, so turning it off is an opt-out and turning it on is a consent with the profile wording.
- Paying clients: the order dialog states that we may email them about similar services and that they can opt out, with the opt-out in the same place. After their first paid order they are eligible unless they opted out.
- Eligible for a marketing email = not opted out, and either consented or has at least one paid order.
- Unsubscribe link: a signed token per user, a one-click page that sets the opt-out with no sign-in, and the `List-Unsubscribe` and `List-Unsubscribe-Post` headers.

### Clients

- List of accounts that have paid at least once, or every account with a filter (Clients, All). Search by email or company.
- Client page as on the board: contact, sign-in methods and last seen (`identities`, `users.last_seen_at`), billing (kind, name, VAT number and its VIES state, city), n8n connection and last sync, model spend from the latest spend proof, totals paid and refunded, internal notes (new `users.admin_note`), "Open in Holded" (one link per distinct `orders.holded_contact_id` of the account's orders; the invoice job may create more than one contact per account), marketing state (consented, client, opted out), and tabs for orders, scans, invoices and credit notes, and quotes.

### Settings

- One settings record in Postgres, versioned: every Save stores a new version with who and when; the API caches the current one in memory and reloads it on Save (single process).
- Fields: prices by size in USD, EUR and GBP (ex. VAT, whole units); size limits (AI-node points for S, M and L; above L the site offers a custom quote); delivery working days per size as a range (`min`–`max`, equal for a single number; L is 14–21 today); guarantee (days to pay back, minimum monthly model spend per size, the sizes that carry it); input limits (past inputs per workflow, MB per uploaded file); the marketing sender name and address; the lead email template (subject and text). The board's "Volume discount" block is dropped.
- Validation on the server: whole positive numbers, sensible bounds, the sender address on our domain, every template variable known. "Discard" reverts the form; "Save" applies.
- What reads the settings: every server path that today imports `src/config/pricing.ts`, the size thresholds the server's scanner uses, the guarantee rules, the upload limits, and the lead email. The committed `src/config/pricing.ts` values become the seed and the build fallback.
- Size limits: a saved workflow keeps the size stored at its last scan until it is scanned again (a re-scan or an n8n sync), so a client's report and the price of an unordered workflow change only when they rescan; the new limits apply to every new scan. The scanner records the settings version with each scan (`scan_facts` and `workflows`), so a size can always be traced to the limits that produced it. Ruling (controller, builder check): re-sizing stored workflows would silently move prices clients already saw. Cost if wrong: a one-off re-scan job.
- Guarantee period (Ros, item 6): editable. Everything that today assumes 90 days derives from the order's own period: the claim opening day (`CLAIM_OPENS_DAYS`), the measurement weeks (period ÷ 7, rounded up; 13 for 90), the end of the claim window (30 days after the last day of the period; the 30 stays fixed), the copy that names the period (`GUARANTEE` in `src/lib/quoteView.ts`, the report, the order dialog, the emails, Terms §9). Bounds: 30 to 365 days. Tests cover the current 90 and at least one other value (for example 60 and 120) through the claim, measurement and email paths.
- Orders and quotes already created keep their prices and guarantee terms: order lines already store the guarantee minimum and whether the line is guaranteed; plan 4 adds the guarantee period to the order, so a later change never moves an open guarantee window.
- Terms version: a Save that changes anything the Terms state (the guarantee period, the minimum spends, the sizes that carry it, the delivery days in §8, the 10–20 inputs in §2) makes a new Terms version dated that day. "Last updated" on the Terms page shows the later of `LEGAL_PUBLISHED` and that date. Each order records the Terms version in force when it was created; the admin order panel shows the version and its date, and the values of every version stay in the settings history, so the Terms an order accepted can be reconstructed. Price and size-limit changes do not change the Terms text.

### Site rebuild after Save

- `GET /api/settings` (public, no feature flag, `no-store` like every API answer; only the build reads it) returns the values the static site shows and the settings version. `npm run build` first runs a script that fetches it when `SETTINGS_URL` is set and writes a generated settings file the pages import; when `SETTINGS_URL` is not set (local, CI, PR checks) it uses the committed values. When it is set and the fetch fails, the build fails, so the live site keeps its old pages.
- `SETTINGS_URL` goes in the VPS `.env` that the website build already copies. It is set only after the first plan-4 deploy is live (a `docs/launch.md` step): on that deploy the old API has no `/api/settings` yet, and the website image builds before the new API starts.
- Save calls GitHub's `workflow_dispatch` for `website.yml` on `main` with a fine-grained token (`GITHUB_DEPLOY_TOKEN`, Actions: write on this repository only) from `.env.api`. The Settings page shows "Site update started" and links to the run; a failed dispatch shows an error and "Try again", and the API values are live either way.
- The deploy script needs a settings-only path (builder check, 14 Dec 2026): today `deploy/github-deploy.sh` stops early when the website and API already run the dispatched commit, and Docker would reuse the cached `npm run build` layer because nothing in the build context changed. Ruling (controller): plan 4 changes `deploy/github-deploy.sh` and `tests/deployment.test.mjs`, not `.github/` or the `Dockerfile`. When the commit is already live, the script compares the settings version in the live site's deployment marker with the API's current version and, if they differ, rebuilds only the website image without the build cache, records the settings version in the marker, and verifies the site serves it. Rollback stays per commit; a settings rebuild that fails leaves the running website untouched. Cost if wrong: a deploy-script change Ros reviews with the PR.
- The Terms (§9 guarantee) and every page that names a price, a size range, a delivery time or the guarantee read them from the generated settings at build time, so the legal text and the site never disagree after a deploy.

### Data and privacy changes

- One additive migration, `worker/db/pg/0003_backoffice.sql` (`0002` is frozen after its first deploy): settings table with versions; `users` marketing consent, wording version and opt-out times, and `admin_note`; the guarantee period and the Terms version on `orders`; Terms versions (date and the settings version that made them).
- Privacy policy and data catalogue: marketing email (consent or existing client, opt-out, what we keep), internal notes on clients, the unsubscribe token. These texts need Ros's approval before launch, like the plan 3b text.

## Left to the builder

- Exact API shapes for the new reads (scans, clients, settings) and extensions to the orders list.
- Page and island structure, components reused from the portal.
- Paging size and sort keys.
- The default lead template text (through the humanizer) and the exact variables.
- Bounds for settings validation.

## Open questions for Ros

None. The builder check (14 Dec 2026) raised five; four are settled above as controller rulings (deploy path, where the consent checkbox goes, stored sizes, feature flags) and Ros decided the fifth (the guarantee period is editable).
