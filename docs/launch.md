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
the browser and only the counts are sent (`/custom`). Also decided that day:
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
- Confirmed by the owner: Brevo (Sendinblue SAS, France; EU hosting; free plan of 300 emails a
  day, paid plans later). `privacy.md` and `dpa.md` §5 name it.

**Data use (V8, V9, `docs/data-catalogue.md`)**
- Open in `privacy.md` and `dpa.md` §5: `[R2 region]` (where the off-site backups sit) and `[n]` (days off-site backups are kept). Set them with the R2 bucket and its lifecycle rule, then replace the placeholders.
- `privacy.md`, `terms.md` §12, `dpa.md` §2, the FAQ, Safety, `llms.txt` and the scan note all say: before
  the visitor confirms an email or signs in, only numbers leave the browser; after, a sanitized copy is saved to
  the account. Hosting is stated as Hetzner Online GmbH (Germany, EU servers) with Cloudflare in front.
- `dpa.md` §4 says files are encrypted in transit only. If the VPS disk is encrypted (LUKS or Hetzner volume
  encryption), add "at rest" back.

**Copy that promises plan 2/3 features** (guard test "no copy promises accounts, the n8n API,
emailed reports or other plan 2/3 features")

The boards describe the full product; plan 1 ships less. These phrases are verbatim from the
boards and stay until you choose the wording. The guard lists every file and line:
- Plan 2 ships sign-in, saved scans, the report email and the profile, so "your account" is
  no longer guarded as a whole. These lines still promise plan 3 and stay guarded: "inputs from
  your account" (Safety), "both weeks in your account" (FAQ), "available in your account" and
  "It's live in your account" (Terms §8, §9), "accept it in your account" (`/custom`).
- "n8n API": the site has no n8n API connection yet; work runs from exported files (FAQ,
  Safety, `dpa.md`, `privacy.md`).
- "comes to your email" and "to your inbox" are true since plan 2: the API emails the
  report after the code step.

**Insights**
- New Insights articles on the n8n AI cost topic (to write).

The eight v1 articles are in `docs/insights-v1-drafts/` (not built); their URLs 301 to `/` on
nginx (`nginx.conf`; `public/_redirects` keeps the same list for the e2e test). While `src/content/insights/` is empty, `/insights` is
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

**Who sends the full report.** Since plan 2 the API emails it (see "4. Accounts on the VPS"). HubSpot only
gets the contact and the scan summary. Contacts with `scan_request = link` asked for the link to
the scan by email instead.

## 3. Umami

In `.env`:
- `PUBLIC_UMAMI_SRC=https://umami.datonum.com/script.js`
- `PUBLIC_UMAMI_WEBSITE_ID=` the website ID from the Umami dashboard
- `PUBLIC_UMAMI_DOMAINS=datonum.com` (Umami ignores visits on other hosts, such as a local
  preview)

The script renders only when the first two are set. It sets no cookies and runs without consent.

Session recording is consent-gated (analytics category of the cookie banner):
- `PUBLIC_UMAMI_RECORDER_SRC=https://umami.datonum.com/recorder.js` (check the path on the Umami
  server); it renders only with `PUBLIC_UMAMI_WEBSITE_ID` set.

LinkedIn Insight Tag (marketing category): `PUBLIC_LINKEDIN_PARTNER_ID`.

## 4. Accounts on the VPS

The API (`datonum-api`, Node 22) and the database (`datonum-db`, Postgres 17) run next to the site on the
Hetzner VPS, behind the shared Caddy and Cloudflare. nginx serves the static site and proxies `/api/*` to the API
over `datonum_internal`; `/api/geo` stays in nginx. Files (sanitized workflows) are on the `datonum-api-data` volume.
Retention (03:17 UTC, in the API): accounts unused for 12 months are deleted with their workflows and files; expired
codes, sessions and rate events are pruned. A daily `pg_dump` goes to `/data/backups` (the newest 7, none older than 7 days).
No secret goes into Git.

### Launch blockers

Some of these can only be checked after the first deploy: until the merge, `main`'s compose file has no `datonum-api`,
and step 2 says not to start the API by hand. Do the first list before merging and the second after the first deploy.

**Before merge** (tick every line before merging `site-v2` into `main`):

- [ ] Caddy accepts only Cloudflare's IP ranges for datonum.com (`ai_stack_infra` project, step 3).
- [ ] The dumps leave the box: the server backup to Cloudflare R2 includes `datonum-api-data`
  (the `/data/backups` dumps and the files), and `datonum-db-data` only with `datonum-db` stopped (step 4).
- [ ] The pre-deploy dump clean-up is installed for the deploy user: the daily cron line in step 4 (the privacy page
  promises pre-deploy dumps are gone after 30 days, and the deploy script only prunes while a deploy runs).
- [ ] Cloudflare "Add visitor location headers" is on (step 3).
- [ ] `.env.api` and `.env.db` exist on the VPS (step 1), and `.git/info/exclude` lists them (step 0).
- [ ] The API image builds in time. Warm the build cache from a temporary clone of this branch, so the first deploy does not
  hit the 20-minute job timeout in `.github/workflows/website.yml` on a cold cache (`docker build` does not touch the running site):

  ```sh
  git clone --branch site-v2-accounts --depth 1 "$(git -C /path/to/datonum-website remote get-url origin)" /tmp/datonum-api-warm
  cd /tmp/datonum-api-warm && docker build -f Dockerfile.api -t datonum-api:warm . && cd / && rm -rf /tmp/datonum-api-warm
  ```

  BuildKit reuses the `npm ci` layer when the deploy builds the same lockfile. Remove the image afterwards if you
  like (`docker image rm datonum-api:warm`).
- [ ] `LEGAL_PUBLISHED` is set to the launch date (section 1) and `npm run prelaunch` passes.

**After the first deploy** (the deploy itself is the safety net: if the API is not healthy, the deploy fails and the
old site keeps serving; with no previous API image the deploy fails before the website is rolled out, the API is
stopped, and the current site keeps serving unchanged):

- [ ] `curl https://datonum.com/api/health` returns `{"ok":true,"db":true}`, and `docker compose ps` shows
  `datonum-db` and `datonum-api` `healthy`.
- [ ] `docker compose config --no-env-resolution` on the VPS shows absolute `env_file` paths; the rollback depends on it.
  (The deploy script already refuses a Compose without that flag, and each snapshot is validated with `config -q` before
  anything changes.)
- [ ] The `datonum-api-data` volume is owned by the `node` user, uid 1000:
  `docker run --rm -v datonum-api-data:/data alpine stat -c '%u' /data` prints `1000`.
- [ ] After the first 03:47 UTC run, `/data/backups/last-success` holds that day's time (see "Checking the backups" below).

### One-time setup

0. Before creating any secret file, tell Git on the VPS checkout to ignore them. `deploy/github-deploy.sh`
   refuses a checkout with untracked files, and the checkout's `.gitignore` does not list them until this
   branch is merged and deployed:

   ```sh
   cd /path/to/datonum-website
   printf '/.env.api\n/.env.db\n' >> .git/info/exclude
   git status --porcelain --untracked-files=all   # must print nothing about .env.api or .env.db
   ```

   The volume names `datonum-db-data` and `datonum-api-data` and the network `datonum_internal` are pinned with
   `name:` in `docker-compose.yml`, so the commands below hit the real volumes whatever the Compose project name is.
1. Create the secret files next to `docker-compose.yml` on the VPS (never in Git; both are ignored by Git and
   by Docker builds). Generate the values on the server. The database password is hex (`openssl rand -hex 24`) so it
   needs no URL-encoding in `DATABASE_URL`; `CODE_PEPPER` is `openssl rand -base64 32` (changing it invalidates codes in
   flight):

   ```sh
   cd /path/to/datonum-website
   DB_PASSWORD=$(openssl rand -hex 24)
   umask 077
   printf 'POSTGRES_PASSWORD=%s\n' "$DB_PASSWORD" > .env.db
   cp .env.api.example .env.api
   sed -i "s#CHANGE_ME#$DB_PASSWORD#" .env.api
   sed -i "s#^CODE_PEPPER=.*#CODE_PEPPER=$(openssl rand -base64 32 | tr -d '\n')#" .env.api
   # Then edit .env.api and paste BREVO_API_KEY, GOOGLE_CLIENT_ID/SECRET, MICROSOFT_CLIENT_ID/SECRET.
   ```

   `SITE_URL`, `MAIL_FROM` and `ADMIN_EMAILS` are public and already set in `docker-compose.yml`.
   `TEST_HOOKS` and `JOBS` must never be set there (`TEST_HOOKS` exposes sign-in codes).
2. Do not start the API by hand: the first deploy of the merged branch (step 5) creates `datonum-db`, builds and
   starts `datonum-api`, and the API creates and migrates its schema at start. After that deploy,
   `docker compose ps` should show `datonum-db` and `datonum-api` `healthy`. The `datonum-api-data` volume is
   created by that first start, with the right owner (the image's `node` user, uid 1000). Only if the volume
   already exists from an earlier manual run as root, fix its owner once, before the first deploy:
   `docker run --rm -v datonum-api-data:/data alpine chown -R 1000:1000 /data`.
3. Cloudflare and Caddy.
   - In the Cloudflare dashboard for datonum.com, turn on the Managed Transform "Add visitor location
     headers" (Rules, Settings, Managed Transforms). Without it `CF-IPCity` is never sent.
   - Rate limits. In Security, WAF, Rate limiting rules, add two rules for `datonum.com` (the API also limits
     codes per address and per network, but this stops floods before they reach it). Suggested thresholds, adjust with
     real traffic:
     - `POST /api/auth/code`: 5 requests per 10 minutes per IP, then block for 10 minutes.
     - `POST /api/scans/anonymous`: 30 requests per minute per IP, then block for 10 minutes.
   - Lock Caddy to Cloudflare. The API trusts `CF-Connecting-IP`, `CF-IPCountry` and `CF-IPCity`, which nginx
     forwards as received. If the origin answers requests that did not come through Cloudflare, anyone can set
     those headers and dodge the rate limits. In the `ai_stack_infra` project (not here), restrict the
     datonum.com site in Caddy to Cloudflare's published ranges (https://www.cloudflare.com/ips-v4 and
     `/ips-v6`), for example:

   ```caddy
   datonum.com {
       @not_cloudflare not remote_ip <ips-v4 and ips-v6 ranges, space separated>
       respond @not_cloudflare 403
       reverse_proxy datonum-website:80
   }
   ```

   (or `trusted_proxies` plus a firewall rule on the VPS for ports 80 and 443). Refresh the ranges when
   Cloudflare changes them.
4. Backups. The server backup (Ros's off-box target is Cloudflare R2) must include the `datonum-api-data` volume
   (the nightly dumps in `/data/backups` and the workflow files) and `datonum-db-data`. Prefer the dumps for the
   database: a file copy of `datonum-db-data` while Postgres runs is inconsistent, so copy that volume only with
   `datonum-db` stopped. To ship the dumps on their own, from a daily cron:

   ```sh
   docker run --rm -v datonum-api-data:/data:ro -v "$PWD":/out alpine tar czf /out/datonum-backups.tgz -C /data backups
   ```

   The dumps and files hold user data: keep the R2 bucket private and encrypted.

   Pre-deploy dumps (`~/.local/state/datonum-website-deploy/<commit>/pre-deploy*.dump`) are only pruned while a deploy
   runs, but the privacy page promises they are gone after 30 days. Install this daily clean-up in the deploy user's
   crontab (`crontab -e` as that user); it is a launch blocker:

   ```cron
   23 4 * * * find "$HOME/.local/state/datonum-website-deploy" -mindepth 2 -maxdepth 2 -type f -name 'pre-deploy*.dump' -mtime +28 -delete
   ```

   Check it with `crontab -l | grep pre-deploy`. The server's off-box copy of the nightly dumps must also expire
   within 7 days.

   **Checking the backups.** The API keeps the newest 7 nightly dumps, none older than 7 days. After each good run it
   writes an ISO timestamp to `/data/backups/last-success`:

   ```sh
   docker exec datonum-api cat /data/backups/last-success   # should be less than 26 hours old
   docker exec datonum-api ls -l /data/backups
   docker logs datonum-api 2>&1 | grep 'backup failed'      # exit code, signal and the first pg_dump error line
   ```

   A failed run keeps the earlier dumps and leaves `last-success` as it was, so a stale time means backups are failing.
   Stale `*.partial` files from a crashed run are removed at the start of the next run.
5. Deploy script. A push to `main` runs `deploy/github-deploy.sh`, which, in order: checks that `.env.api`
   and `.env.db` exist and are non-empty (create them in step 1 before merging); starts `datonum-db`
   with `up -d --no-recreate` and waits for it; takes a `pg_dump` into
   `~/.local/state/datonum-website-deploy/<commit>/pre-deploy.dump` when the schema already exists (last 3 kept, and none older than 30 days: the privacy page says so);
   builds and starts `datonum-api` and waits for `/api/health` to be `{"ok":true,"db":true}`; then rolls out the
   website as before. If the API is not healthy, the previous API image is restarted (or, on the first deploy, the
   API is stopped), the deploy fails and the website is untouched. `rollback` restores the previous website and API
   images. Details: `deploy/github-actions.md`. The VPS Docker Compose must support
   `docker compose config --no-env-resolution` and print absolute `env_file` paths (the script says so if not).
   Nothing in `.github/` has to change for this.

   Optional `.github/workflows/website.yml` change (Ros): once the API is live, make the public check require it.
   In the step "Verify public deployment" replace the command with

   ```yaml
   run: node deploy/verify-site.mjs --commit "$DEPLOY_SHA" --require-api
   ```

   Leave the CI step "Verify container serves this commit" as it is: that container runs without the API and
   passes with the default check (JSON 503 `{"error":"unavailable"}` on `/api/health`).
6. Email. Brevo (Sendinblue SAS, France, EU hosting), named in `privacy.md` and `dpa.md`.
   - Verify the sender domain `datonum.com` in Brevo: add the SPF include it shows, the DKIM record and a DMARC
     record in Cloudflare DNS, then check it shows as verified.
   - Create an API key and paste it as `BREVO_API_KEY` in `.env.api`.
   - The free plan sends 300 emails a day, and every sign-in code and report email counts. Watch the Brevo dashboard
     in the first weeks and move to a paid plan before the quota keeps a visitor from getting a code.
7. Google Cloud OAuth client (type Web application): authorized redirect URI
   `https://datonum.com/api/auth/google/callback`; scopes `openid`, `email`, `profile`. Put the id and secret in
   `.env.api` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
8. Microsoft Entra app registration: supported account types "multi-tenant and personal Microsoft
   accounts"; redirect URI (Web) `https://datonum.com/api/auth/microsoft/callback`. Under Token
   configuration add the optional ID-token claim `xms_edov`. Without it, work-tenant users always
   take the email-code step. Put the id and secret in `.env.api` as `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET`.
9. Stripe (plan 3, while `FEATURES` has `orders`). Put the secret key in `.env.api` as `STRIPE_SECRET_KEY` (a restricted
   key needs write access to Checkout Sessions and Refunds). The webhook endpoint listens to `checkout.session.completed`,
   `checkout.session.expired`, `payment_intent.payment_failed` and `charge.refunded` (a refund made in the Dashboard
   emails you; the site's own refunds are already recorded). Create the Spanish IVA tax rate in the Dashboard as **exclusive, 21%**
   (Products → Tax rates; not inclusive, no other percentage) and put its `txr_…` id in `STRIPE_TAX_RATE_ES`. The order
   totals already add 21% per line on top of the net amounts; with an inclusive rate or another percentage Stripe's total
   would differ, and checkout refuses every Spanish order with 502 `stripe_mismatch` (nothing is charged) until it is fixed.
10. One-time check on the VPS after the first deploy (the site's own container is `datonum-website`):
   - `curl -s https://datonum.com/api/health` returns `{"ok":true,"db":true}`.
   - Sign in with your own address, run a scan, and check the report email arrives.
   - `docker stop datonum-api`: `curl -s -o /dev/null -w '%{http_code}\n' https://datonum.com/` prints 200, and
     `curl -si https://datonum.com/api/health` is a 503 with `{"error":"unavailable"}`. Then `docker start datonum-api`.
   - `docker stop datonum-db`: `/api/health` is a 503 with `{"ok":false,"db":false}`. Then
     `docker start datonum-db` and `docker restart datonum-api` (it exits if it cannot reach the database at start).
   - `docker compose ps` shows both `healthy` again.

Unverified in the workspace (no Docker daemon): the images, the PGDG install, the compose stack and the deploy
script's real Docker calls (`--no-recreate`, `pg_dump`, health probe, `config --no-env-resolution`) have not run; the
deploy script is tested against a stub `docker` (`tests/deployment.test.mjs`).

## 5. Until you merge

Pushing `main` runs CI and deploys the stack to the VPS (`deploy/github-deploy.sh`), so merging `site-v2`
into `main` puts v2 live at once: nginx serves the site, the API answers `/api/*`. `/api/geo` answers from
Cloudflare's `CF-IPCountry` header (passed through Caddy; `XX` when it is missing), and the old v1 URLs 301 to `/`.
The `/go/*` short links stay in the VPS Caddy (`deploy/go-links.caddy`); Caddy is still in the path, so nothing to move.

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

Merge only when the launch guard passes, the VPS `.env` is updated and the "Before merge" blockers above are ticked.
Then watch the first deploy and tick the "After the first deploy" list. If the API does not become healthy the
deploy fails before the website is rolled out, the API is stopped and the current site keeps serving unchanged
(main's nginx has no `/api` locations and v1 has no code step); fix the cause and re-run the workflow for the same commit. Until you merge, keep
`site-v2` unmerged.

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

## CI steps for Ros (`.github/workflows/website.yml`)

I did not edit `.github/`. The `check` job now needs a Postgres service and five more steps. Add the
`services` block under `check:` (next to `runs-on`) and the steps after `npm run build`. `TEST_DATABASE_URL`
points at a server where the user may create databases: `npm run test:pg` and the portal e2e each create and
drop their own databases there.

```yaml
    services:
      postgres:
        image: postgres:17
        env:
          POSTGRES_PASSWORD: ci
        ports:
          - 5432:5432
        options: >-
          --health-cmd "pg_isready -U postgres"
          --health-interval 5s
          --health-timeout 5s
          --health-retries 10
    env:
      TEST_DATABASE_URL: postgres://postgres:ci@127.0.0.1:5432/postgres
```

```yaml
      - run: npm test
      - run: npm run test:pg
      - run: npm run build:api
      - run: docker build -f Dockerfile.api -t datonum-api:ci .
      - run: npm run test:e2e:portal
```

`npm run test:e2e:portal` builds the site and the API bundle itself, so `npm run build:api` before it is a
separate check that the bundle builds (drop it if you prefer). The `check` job's 15-minute timeout may be tight once
Postgres, `npm run test:pg`, `npm run test:e2e:portal` and the API image build are added; raise `timeout-minutes` on that job
(for example to 25) if a run is cancelled. The portal specs use `channel: 'chrome'`, which
the `ubuntu-latest` runner already has. The site e2e (`npm run test:e2e`) is not in the workflow today; add
`- run: npm run test:e2e` if you want it there.


## Analytics objection (V9, by hand)

The privacy page says: write to legal@datonum.com to object. An objection does three things (ruling AQ2): it removes the
links from the person's class-B facts, events and delivery outcomes (data catalogue section F: `order_outcomes`,
`fix_outcomes`), it stops new collection for the account, and it keeps the account's stored workflows out of any
analysis. It does not delete the sanitized copies: they stay as service data (report, orders) until the person deletes the workflow or the account. Reply by email once done; we answer within one month.

For the account with that email, in `psql` on `datonum-db` (`docker exec -it datonum-db psql -U datonum datonum`):

```sql
begin;
update users set analytics_objected = true where email = 'person@example.com';
-- class B: remove the links and the two fingerprints; the rows stay as de-identified numbers
update scan_facts    set user_id = null, workflow_id = null, content_hash = null, instance_hash = null where user_id = (select id from users where email = 'person@example.com');
update funnel_events set user_id = null, workflow_id = null, order_id = null where user_id = (select id from users where email = 'person@example.com')
  or order_id in (select id from orders where user_id = (select id from users where email = 'person@example.com'));
-- section F: the delivery outcomes lose the link to the person's orders; the rows stay as de-identified numbers
update order_outcomes set order_id = null where order_id in (select id from orders where user_id = (select id from users where email = 'person@example.com'));
update fix_outcomes   set order_id = null where order_id in (select id from orders where user_id = (select id from users where email = 'person@example.com'));
commit;
```

From then on the API writes no `scan_facts`, `funnel_events`, `order_outcomes` or `fix_outcomes` for that account. Orders,
their files, measurements, claims and refunds are service data and stay as they are. Every analysis query over stored
workflows (class C, prompt text) must join `users` and filter `not analytics_objected`. The saved workflows, the report
and rescans keep working. The text goes only when the person deletes the account or the workflow.
