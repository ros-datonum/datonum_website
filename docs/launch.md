# Launch: datonum.com v2

What has to happen before the v2 site replaces the current one, in order. The list of open
copy items comes from `npm run prelaunch` (state on 9 Dec 2026, after the owner's pricing,
delivery and guarantee decisions); run it again before launch, it must pass.

## 1. Decisions the launch guard is waiting for

`npm run prelaunch` fails with these items. Each bracketed placeholder is visible on the site
until it is replaced.

Decided on 9 Dec 2026 and no longer open: sizes count AI nodes (each AI step, its model, its
memory, and one for its tool set; the calm result, the `/custom` file line and HubSpot
`scan_ai_nodes` use the same count); the volume discount is 10% from 3 workflows and 15% from 5
(`DISCOUNTS_CONFIRMED = true`); the legal notice shows the NIE; on `/custom` the files stay in
the browser and only the counts are sent. Also decided that day:
- **Prices in EUR and GBP** (`src/config/pricing.ts`, near the ECB rate of 9 Dec 2026): S €179 /
  £149, M €639 / £529, L €1,549 / £1,299. The currency switch on the price card (USD/EUR/GBP;
  default from `/api/geo`, a pick is kept in localStorage `currency`) moves every price on the
  page: the quote, the step prices and the scan rows and totals (`src/lib/currencyChoice.ts`).
  JSON-LD has an offer per size and currency; `/llms.txt` lists all three.
- **Delivery** (`DELIVERY_DAYS`), in working days from the day we have the client's past
  inputs: S 5, M 10, L 14–21. L covers up to 15 AI nodes in one workflow.
- **Payback guarantee** (`GUARANTEE_MIN_SPEND`, Terms §9): S and M only, when model spend is
  $300+ a month for S or $1,000+ for M; L has none. The price card shows it for S and M and
  "No payback guarantee on L." for L; the scan marks S and M rows.
- **Session recordings** are kept 30 days (Cookies page; the Umami server deletes them, see
  `deploy/README.md`).

**Legal facts and dates**
- Set `LEGAL_PUBLISHED` in `src/config/legal.ts` to the launch date (ISO, e.g. `'2026-12-15'`).
  Every "Last updated: [date]" in `terms.md`, `privacy.md` and `dpa.md` then shows that day
  ("15 December 2026"); while it is `null` the pages show "[date]" and the guard fails.
- VAT (terms §6, decided 9 Dec 2026): no Spanish VAT for businesses outside the EU (not subject,
  Art. 69.Uno.1.° Ley 37/1992) or for EU businesses with a valid VAT number (reverse charge);
  Spanish VAT for businesses in Spain and for EU businesses without a valid VAT number. Before
  the first EU invoice, confirm with the gestor that you are registered in the ROI (modelo 036);
  without it, EU businesses must be invoiced with Spanish VAT. Not checked by the guard.

**Email provider (sign-in codes and order emails)**
- `src/content/legal/privacy.md`: "[Email provider]" and its "[region]".
- `src/content/legal/dpa.md` §5: "[email provider]".
- Recommended: Brevo (EU company and EU hosting, free plan of 300 emails a day, paid plans
  later). Pending the owner's confirmation; then fill in "Brevo" and its region.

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

**Insights**
- New Insights articles on the n8n AI cost topic (to write).

The eight v1 articles are in `docs/insights-v1-drafts/` (not built); their URLs 301 to `/` on the
Worker (`public/_redirects`) and on nginx. While `src/content/insights/` is empty, `/insights` is
noindexed, has no canonical and stays out of the sitemap. The launch guard still checks any new
article for case-study, v1 package and "we build" claims.

## 2. HubSpot

The site posts to the HubSpot Forms API from the browser. The HubSpot tracking code (cookie
`hubspotutk`) loads only after marketing consent in the cookie banner; with that consent each
form post also carries `hutk`, so HubSpot links the visits to the contact.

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
   - `PUBLIC_HUBSPOT_REGION=eu1`: the portal is in the EU1 data centre (app-eu1.hubspot.com), so
     forms post to `https://api-eu1.hsforms.com` (the default, `na1`, posts to `api.hsforms.com`).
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

The script renders only when the first two are set. It sets no cookies and runs without consent.

Session recording is consent-gated (analytics category of the cookie banner):
- `PUBLIC_UMAMI_RECORDER_SRC=https://umami.datonum.com/recorder.js` (check the path on the Umami
  server); it renders only with `PUBLIC_UMAMI_WEBSITE_ID` set.

LinkedIn Insight Tag (marketing category): `PUBLIC_LINKEDIN_PARTNER_ID`.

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
- **Old v1 URLs.** The removed v1 pages (`/about`, `/approach`, `/ai-vs-automation`,
  `/what-we-automate`, `/contact`, `/case-studies/*`, `/services/*`, `/packages/*`,
  `/onboarding/*`, `/service-terms`) and the eight unpublished v1 articles go to `/` with a 301,
  from `public/_redirects` on the Worker and from the same list in `nginx.conf` on the VPS.
  Keep the two lists in step.
- **Deployment marker and checks.** `deploy/verify-site.mjs` and the GitHub workflow check
  `/deployment.json`, which only the nginx image writes. Update CI when it moves to the Worker.

## 5. Until the cutover

Pushing `main` still runs CI and deploys the nginx container to the VPS
(`deploy/github-deploy.sh`). Merging `site-v2` into `main` therefore puts v2 live on the
Hetzner site straight away, served by nginx. nginx has every feature the Worker has:
`/api/geo` answers from Cloudflare's `CF-IPCountry` header (passed through Caddy; `XX` when it
is missing), and the old v1 URLs 301 to `/`. Lead capture and the trackers depend on the VPS
`.env`, see below.

**Before merging, update the production `.env` on the VPS.** The deploy builds from the `.env`
already on the server, and the Dockerfile bakes it into the pages. That file still has the v1
names (see `deploy/README.md`, also v1). Without the new names every scan email and custom
request fails.
1. Add `PUBLIC_HUBSPOT_SCAN_FORM` and `PUBLIC_HUBSPOT_CUSTOM_FORM` (keep `PUBLIC_HUBSPOT_PORTAL_ID`),
   and set `PUBLIC_HUBSPOT_REGION=eu1`.
2. Set `PUBLIC_UMAMI_SRC=https://umami.datonum.com/script.js`, `PUBLIC_UMAMI_WEBSITE_ID` and
   `PUBLIC_UMAMI_DOMAINS=datonum.com`.
3. Keep (or set) the consent-gated trackers: `PUBLIC_UMAMI_RECORDER_SRC`,
   `PUBLIC_LINKEDIN_PARTNER_ID`. Remove the v1 `PUBLIC_HUBSPOT_FORM_GUID`.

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
