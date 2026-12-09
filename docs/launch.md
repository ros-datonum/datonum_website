# Launch: datonum.com v2

What has to happen before the v2 site replaces the current one, in order. The list of open
copy items comes from `npm run prelaunch` (state on 9 Dec 2026); run it again before launch,
it must pass.

## 1. Decisions the launch guard is waiting for

`npm run prelaunch` fails with these items. Each bracketed placeholder is visible on the site
until it is replaced.

**Delivery time per size**
- `src/components/v2/Faq.astro`: "[n] working days for S, [n] for M and [n] for L".
- `src/components/v2/Pricing.astro`: "Delivery: [n] working days".
- `src/content/legal/terms.md` §7: "Delivery takes [n] working days for S, [n] for M and [n] for L".

**Payback guarantee terms (the $300+ monthly spend condition)**
- `src/components/v2/Pricing.astro`: "[Terms to agree, incl. the $300+ monthly spend condition]".
- `src/components/v2/Faq.astro` and `src/components/v2/Safety.astro`: "[Exact terms to confirm]".
- `src/content/legal/terms.md` §9: "[Confirm the method and the threshold.]".

**Volume discount**
- `src/components/v2/Pricing.astro`: "[10]%" from 3 workflows and "[15]%" from 5
  (also `DISCOUNTS` in `src/config/pricing.ts`, marked "not confirmed").

**Custom request reply time**
- `src/pages/custom.astro`: "We reply with a fixed quote within [1] working day."

**Legal facts and dates**
- `src/content/legal/legal.md`: "[NIF]".
- `src/content/legal/terms.md`, `privacy.md`, `dpa.md`: "Last updated: [date]".
- `src/content/legal/terms.md` §6: VAT wording, "[Confirm with your gestor.]".
- `src/content/legal/terms.md` §7: closing an order after 60 days without inputs, "[Proposal: confirm.]".

**Email provider (sign-in codes and order emails)**
- `src/content/legal/privacy.md`: "[Email provider]" and its "[region]".
- `src/content/legal/dpa.md` §5: "[email provider]".

**HubSpot as a processor**
- `src/content/legal/privacy.md`: HubSpot row, "[if kept]".

**Cookie page promises a banner the site does not have**
- `src/content/legal/cookies.md` mentions "the banner" and a "Cookie settings" footer link.
  v2 has no banner (no marketing cookies, Umami is cookieless). Edit those sentences, or add
  a banner and the footer link.

**EUR and GBP prices** (not a guard failure today: both are unset, so the site shows USD only)
- `src/config/pricing.ts`: fill in all three sizes for a currency to switch it on.

**L size scope**
- `src/lib/quoteView.ts`: "7–15 AI nodes · up to [n] connected workflows".

**Insights articles: rewrite or unpublish (case-study, package and "we build" claims)**

The eight articles in `src/content/insights/` are v1 writing. They cite case studies, sell
fixed-price packages that no longer exist (Inbox Desk, Team Answers, Doc Intake) and talk about
workflows "we build". PRODUCT.md allows none of that. The launch guard lists every line
(test "insights articles make no case-study, v1 package or "we build" claims"):
- `ai-document-processing.md`
- `ai-knowledge-assistant.md`
- `human-in-the-loop-ai.md`
- `recruitment-job-intake-automation.md`
- `shared-inbox-ai-triage.md`
- `temp-agency-timesheet-automation.md`
- `what-is-ai-workflow-automation.md`
- `what-to-automate-with-ai.md`

Links in them that pointed to removed v1 pages now go to `/`, but their link text still names
the old pages. Until you decide, the articles stay out of `/llms.txt`. They are still built,
listed at `/insights` and in the sitemap. Decide one of:
- publish as they are (and accept the claims),
- noindex them and drop them from the sitemap until they are rewritten, or
- delete the files (an empty folder noindexes `/insights` and drops it from the sitemap by itself).

## 2. HubSpot

The site posts to the HubSpot Forms API from the browser (no tracking script, no cookie).

1. Create these contact properties (group "Datonum scan"), single-line text unless noted:
   - `scan_workflows` (number): workflows in the scan
   - `scan_ai_nodes` (number): AI nodes found
   - `scan_sizes`: sizes per workflow, comma-separated, e.g. `S,M`
   - `scan_rules`: hotspot rule ids that matched, comma-separated
   - `scan_request`: `link` when a phone visitor asked to have the link emailed
   - `scan_workflows_declared`: "How many workflows?" on the custom request
   - `scan_largest_ai_nodes`: "AI nodes in the largest one" on the custom request
   - `message` (multi-line text): HubSpot has this one by default; check it exists
2. Create two forms and add the fields as hidden or visible fields:
   - **Scan form**: `email`, `scan_workflows`, `scan_ai_nodes`, `scan_sizes`, `scan_rules`, `scan_request`.
   - **Custom request form**: `firstname`, `email`, `company`, `scan_workflows_declared`,
     `scan_largest_ai_nodes`, `message`, plus the four scan fields.
3. Put the IDs in `.env` (see `.env.example`):
   - `PUBLIC_HUBSPOT_PORTAL_ID` (account ID)
   - `PUBLIC_HUBSPOT_SCAN_FORM` (scan form GUID)
   - `PUBLIC_HUBSPOT_CUSTOM_FORM` (custom request form GUID)
4. After the preview deploy, run one scan with your own email and send one custom request;
   check both contacts and their properties in HubSpot.

**Who sends the full report.** The site says "the report comes to your inbox", but in plan 1
nothing sends it automatically: a scan only creates or updates the HubSpot contact with the
scan summary. You send the report by hand from HubSpot (from the contact's `scan_*`
properties) until plan 3 adds the emails. Contacts with `scan_request = link` asked for the
link to the scan by email instead.

## 3. Umami

In `.env`:
- `PUBLIC_UMAMI_SRC=https://umami.datonum.com/script.js`
- `PUBLIC_UMAMI_WEBSITE_ID=` the website ID from the Umami dashboard
- `PUBLIC_UMAMI_DOMAINS=datonum.com` (Umami ignores visits on other hosts, such as the
  `workers.dev` preview)

The script renders only when the first two are set. There is no session recorder in v2.

## 4. Cloudflare Worker

All `PUBLIC_*` values are built into the pages, so `.env` must be filled in on the machine
that runs the build.

1. `npx wrangler login` (once).
2. `npm run deploy:preview`: builds and deploys the Worker `datonum-website`. Wrangler prints
   the `*.workers.dev` preview URL.
3. On the preview: run a scan, check the currency (`/api/geo` answers there), check
   `/robots.txt`, `/sitemap-index.xml`, `/llms.txt` and a missing page (404).
4. Cutover: Cloudflare dashboard → Workers & Pages → `datonum-website` → Settings →
   Domains & Routes → Add → Custom domain `datonum.com` (and `www.datonum.com` if used).
   Cloudflare replaces the existing DNS record for that hostname, so this step is the DNS
   switch. The Hetzner/nginx site keeps running until then; to roll back, remove the custom
   domain and restore the old DNS record.

Before the cutover, also decide:
- **Short links.** `/go/*` redirects live in the VPS Caddy (`deploy/go-links.caddy`). After
  the switch, Caddy is no longer in the path and those links 404. Move them to a Worker rule
  or a `_redirects` file first.
- **Old v1 URLs.** `public/_redirects` sends the removed v1 pages (`/about`, `/approach`,
  `/ai-vs-automation`, `/what-we-automate`, `/contact`, `/case-studies/*`, `/services/*`,
  `/packages/*`, `/onboarding/*`, `/service-terms`) to `/` with a 301 on the Worker. nginx
  ignores this file, so on the VPS those URLs return 404 until the cutover.
- **Deployment marker and checks.** `deploy/verify-site.mjs` and the GitHub workflow check
  `/deployment.json`, which only the nginx image writes. Update CI when it moves to the Worker.

## 5. Until the cutover

Pushing `main` still runs CI and deploys the nginx container to the VPS
(`deploy/github-deploy.sh`). Merging `site-v2` into `main` therefore puts v2 live on the
Hetzner site straight away, served by nginx. From that moment:
- `/api/geo` is missing there, so prices fall back to USD;
- the old v1 URLs return 404 (`_redirects` works only on the Worker);
- lead capture depends on the VPS `.env`, see below.

**Before merging, update the production `.env` on the VPS.** The deploy builds from the `.env`
already on the server, and the Dockerfile bakes it into the pages. That file still has the v1
names (see `deploy/README.md`, also v1). Without the new names every scan email and custom
request fails.
1. Add `PUBLIC_HUBSPOT_SCAN_FORM` and `PUBLIC_HUBSPOT_CUSTOM_FORM` (keep `PUBLIC_HUBSPOT_PORTAL_ID`).
2. Set `PUBLIC_UMAMI_SRC=https://umami.datonum.com/script.js`, `PUBLIC_UMAMI_WEBSITE_ID` and
   `PUBLIC_UMAMI_DOMAINS=datonum.com`.
3. Remove the v1 ones: `PUBLIC_HUBSPOT_FORM_GUID`, `PUBLIC_HUBSPOT_REGION`,
   `PUBLIC_UMAMI_RECORDER_SRC`, `PUBLIC_LINKEDIN_PARTNER_ID`.

Merge only when the launch guard passes and the VPS `.env` is updated, or keep `site-v2`
unmerged until the Worker cutover.
