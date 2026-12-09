# Launch: datonum.com v2

What has to happen before the v2 site replaces the current one, in order. The list of open
copy items comes from `npm run prelaunch` (state on 9 Dec 2026, after the final review
fixes); run it again before launch, it must pass.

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
- `src/components/v2/Pricing.astro`: "[10]%" from 3 workflows and "[15]%" from 5.
- `src/config/pricing.ts`: `DISCOUNTS` and `DISCOUNTS_CONFIRMED = false`. While the flag is false
  the scan result shows the saving as "[−10%, to confirm]" (built in code, so the placeholder
  search cannot see it; the guard test "the volume discount is confirmed" fails instead). Set it to
  `true` once the percentages are final: the label then reads "−10%".

**Size unit: AI size points or plain AI nodes** (guard test "the size unit is decided")
- The copy prices S, M and L by "0–2 / 3–6 / 7–15 AI nodes" (Pricing, the quote, `/custom`,
  `/llms.txt`, terms). The scanner sizes a workflow by size points: each root AI node, plus its
  chat models, plus its memory, plus 1 when it has tools. A single agent with a model, a memory and tools is 4 points
  (size M), though it is one AI node.
- Two places already use root AI nodes only, whatever you decide: the calm result "It has N AI
  node(s)" and the HubSpot property `scan_ai_nodes` (sum of root AI nodes over the workflows).
- Decide the unit (PRODUCT.md, Open decisions), align either the copy or the scanner, then set
  `SIZE_UNIT_CONFIRMED = true` in `src/config/pricing.ts`. The copy is unchanged until then.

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

**Copy that promises plan 2/3 features** (guard test "no copy promises accounts, the n8n API,
emailed reports or other plan 2/3 features")

The boards describe the full product; plan 1 ships less. These phrases are verbatim from the
boards and stay until you choose the wording. The guard lists every file and line:
- "your account": there are no accounts until plan 2 (FAQ, Safety, `/custom`, and the legal
  pages, which describe sign-in, saved scans and delivery in the account).
- "n8n API": the site has no n8n API connection yet; work runs from exported files (FAQ,
  Safety, `dpa.md`, `privacy.md`).
- "comes to your email" (scan email step, `src/lib/scanView.ts`) and "to your inbox" (Steps,
  `/llms.txt`): nothing emails the report. It opens on the page after the email is given; you
  can follow up by hand from HubSpot (§2).
- "Switch the currency at the top" (FAQ): only USD is set, and the currency label is in the
  pricing card, not at the top of the page.
- "Keys and pinned data are removed" (`src/pages/custom.astro` only): on `/custom` the files
  never leave the browser, so nothing is removed from anything that is sent; only the summary is.
- "count as one job" (FAQ): the quote prices each workflow separately by its own size; nothing
  joins connected workflows into one job.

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
  A noindexed page has no canonical link, and `deploy/verify-site.mjs` requires one on `/insights`
  after an nginx deploy: drop `/insights` from its route list in the same change.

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
   the `*.workers.dev` preview URL. This is the same Worker that gets the custom domain in
   step 4, so after the cutover `deploy:preview` is a production deploy. Before using it for
   previews again, give previews their own Worker name or a wrangler environment
   (`env.preview` in `wrangler.jsonc`, `wrangler deploy --env preview`).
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

## Changes from the boards

Values and copy that differ from the design boards, and why.

**Dark-theme tokens** (`src/styles/tokens.css`). Text on `--sf2` was 3.97:1. Each value is the
smallest step towards white that passes 4.5:1 on `--bg`, `--bg2`, `--sf` and `--sf2`
(`tests/unit/contrast.test.ts`). The light theme is unchanged.

| Token (dark) | Board | Now | On `--sf2` |
|---|---|---|---|
| `--tx3` | `#9DB0C3` | `#ABBBCB` | 3.97 → 4.51:1 |
| `--ac` | `#4FBFB2` | `#69C9BE` | 3.97 → 4.51:1 |

`--ac` is also the dark primary button colour; its button text (`--acT`) goes from 8.6 to 9.8:1.

**Steps animation** (`src/components/v2/Steps.astro`). The board loops the 1-2-3 sequence
forever. It now plays three times (about 31 s) and rests with every step lit (WCAG 2.2.2).

**Scan copy not on the boards**
- A note the scan can't decide on (a Code or HTTP node feeding a scheduled model, or no filter
  before the model) shows as a quiet "Check:" line: what the scan found, then what to check.
- A calm "No cost hotspots" result with such a note adds: "The scan can’t see inside one step, so
  check the note below."
- A failed send (HubSpot down, network, missing config) says "We couldn’t send it just now. Try
  again in a minute." "Check the address and try again." stays for an address HubSpot refuses.
