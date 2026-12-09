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

Not checked by the guard, still open: `src/lib/quoteView.ts`, the L size scope
"up to [n] connected workflows" (the guard does not scan `src/lib/`).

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
- **Old v1 URLs.** `/services`, `/packages`, `/case-studies/...`, `/about`, `/contact` and the
  other v1 pages are gone and return 404. Add redirects if any of them still get traffic.
- **Deployment marker and checks.** `deploy/verify-site.mjs` and the GitHub workflow check
  `/deployment.json`, which only the nginx image writes. Update CI when it moves to the Worker.

## 5. Until the cutover

Pushing `main` still runs CI and deploys the nginx container to the VPS. Merging `site-v2`
into `main` therefore puts v2 live on the Hetzner site straight away (served by nginx;
`/api/geo` is missing there, so prices fall back to USD). Merge only when the launch guard
passes, or keep `site-v2` unmerged until the Worker cutover.
