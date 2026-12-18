# Launch: datonum.com v2

What has to happen before the v2 site replaces the current one, in order. The list of open
copy items comes from `npm run prelaunch` (state on 9 Dec 2026, after the owner's pricing,
delivery and guarantee decisions); run it again before launch, it must pass.

## 1. Decisions the launch guard is waiting for

`npm run prelaunch` fails with these items. Each bracketed placeholder is visible on the site
until it is replaced. Besides the items below it lists `src/config/tax.ts: [Gestor: article for private clients outside the EU]`
(plan 3b; section 4, "Launch blockers") and `src/content/legal/privacy.md: [Brevo log retention]` (below, "Email provider").

Decided on 9 Dec 2026 and no longer open: sizes count AI nodes (each AI step, its model, its
memory, and one for its tool set; the calm result, the `/custom` file line and HubSpot
`scan_ai_nodes` use the same count); the legal notice shows the NIE; on `/custom` the files stay in
the browser and only the counts are sent (`/custom`). Also decided that day:
- **Prices, delivery and the payback guarantee** are set in `/admin/settings` (the Settings page) since plan 4; the first
  start seeds them from `src/config/pricing.ts`. The shipped defaults, decided that day: prices S $199 / €179 / £149,
  M $690 / €639 / £529, L $1,690 / €1,549 / £1,299 (near the ECB rate of 9 Dec 2026); delivery in working days from the day we
  have the client's past inputs S 5, M 10, L 14–21 (L covers up to 15 AI nodes in one workflow); a guarantee for S and M
  only, when model spend is $300+ a month for S or $1,000+ for M (L has none; Terms §9). The currency switch on the price card
  (USD/EUR/GBP; default from `/api/geo`, a pick is kept in localStorage `currency`) moves every price on the page
  (`src/lib/currencyChoice.ts`). JSON-LD has an offer per size and currency; `/llms.txt` lists them. A change of any of these
  in Settings changes the Terms version (section "Settings and site rebuilds").
- **Session recordings** are kept 30 days (Cookies page; the Umami server deletes them, see
  `deploy/README.md`).

**Legal facts and dates**
- Set `LEGAL_PUBLISHED` in `src/config/legal.ts` to the launch date (ISO, e.g. `'2026-12-15'`).
  Every "Last updated: [date]" in `terms.md`, `privacy.md` and `dpa.md` then shows that day
  ("15 December 2026"); while it is `null` the pages show "[date]" and the guard fails.
- VAT (terms §6, decided 9 Dec 2026): no Spanish VAT for businesses outside the EU (not subject,
  Art. 69.Uno.1.° Ley 37/1992) or for EU businesses with a valid VAT number (reverse charge);
  Spanish VAT for businesses in Spain and for EU businesses without a valid VAT number; individuals pay Spanish VAT (21%)
  wherever they live until the gestor answers (`PRIVATE_NON_EU_RULE`, section 4, "Launch blockers"). Before
  the first EU invoice, confirm with the gestor that you are registered in the ROI (modelo 036);
  without it, EU businesses must be invoiced with Spanish VAT. Not checked by the guard.

**Email provider (sign-in codes and order emails)**
- Confirmed by the owner: Brevo (Sendinblue SAS, France; EU hosting; free plan of 300 emails a
  day, paid plans later). `privacy.md` and `dpa.md` §5 name it.
- `[Brevo log retention]` in `privacy.md` ("How long we keep it", Email activity choice): how long Brevo keeps its email
  logs (opens and clicks) on our plan. Read it in Brevo's documentation or account settings and write it in (section 4,
  step 6). The guard lists it until then.

**Data use (V8, V9, `docs/data-catalogue.md`)**
- Off-site backups (decided 12 Dec 2026): the R2 bucket `datonum-backup-eu` is under EU jurisdiction and the copies are kept
  30 days (`restic forget --keep-within 30d`, encrypted before upload; section 4, step 4). `privacy.md` and `dpa.md` §5 say
  so. Installing the script is a launch blocker.
- `privacy.md`, `terms.md` §12, `dpa.md` §2, the FAQ, Safety, `llms.txt` and the scan note all say: before
  the visitor confirms an email or signs in, only numbers leave the browser; after, a sanitized copy is saved to
  the account. Hosting is stated as Hetzner Online GmbH (Germany, EU servers) with Cloudflare in front.
- `dpa.md` §4 says files are encrypted in transit only. If the VPS disk is encrypted (LUKS or Hetzner volume
  encryption), add "at rest" back.

**Copy that promises features the site lacks** (guard test "no copy promises features the site does not have")

Still guarded: "switch the currency at the top" and "count as one job". Plan 3 built what the other phrases promised,
so the guard no longer lists them: the n8n API connection (FAQ, Safety, `dpa.md`, `privacy.md`), "inputs from your
account" (Safety), "both weeks in your account" (FAQ), "available in your account" and "It's live in your account"
(Terms §8, §9), "accept it in your account" (`/custom`). They are true only once the features are on (section 6,
step 6): turn the features on before or with the launch, never after it. The guard also checks that no portal copy or
email ships a board placeholder (`[n]`, `[5]`, `[$ amount]`, `[Exact terms to confirm]`).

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
codes, sessions and rate events are pruned; order records go 6 years after payment (or the last refund), and client uploads that no
order file row lists are swept. Timed order actions (reminders, file deletions, unpaid orders) are queued jobs, each run when
it is due. A daily `pg_dump` goes to `/data/backups` (the newest 7, none older than 7 days).
No secret goes into Git.

### Launch blockers

Some of these can only be checked after the first deploy: until the merge, `main`'s compose file has no `datonum-api`,
and step 2 says not to start the API by hand. Do the first list before merging and the second after the first deploy.

**Before merge** (tick every line before merging `site-v2` into `main`):

- [ ] Caddy accepts only Cloudflare's IP ranges for datonum.com (`ai_stack_infra` project, step 3).
- [ ] The off-site backup is prepared (step 4): `/etc/datonum-offsite-backup.env` is filled in (root, mode 600) and
  `init` has created the restic repository in the EU-jurisdiction R2 bucket `datonum-backup-eu`. Done on 15 Dec 2026
  (repository `a522239dc6`). The dry-run, the first real run and the cron file wait for the first deploy, because
  `datonum-db` and `datonum-api-data` do not exist before it.
- [ ] `RESTIC_PASSWORD` is in your password manager: without it the off-site copies can't be read.
- [ ] A copy of `.env.api` is in your password manager, outside the backup: without `CODE_PEPPER` and `N8N_KEY_SECRET`
  a restored database has codes and n8n keys nobody can use. Update the copy whenever `.env.api` changes.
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
- [ ] Section 6, steps 1 to 6 are done (Stripe, the Cloudflare webhook rule, Holded, the n8n secret, the values in
  `.env.api`, and `PUBLIC_FEATURES` in `.env` and `FEATURES` in `.env.api` set to `orders,billing,n8n`; nothing is
  restarted before the merge), and the Holded tax keys and credit-note series are confirmed with the gestor (step 3).
  The site copy promises orders, inputs and the n8n connection, so the first deploy must turn them on.
- [ ] The gestor's questions of plan 3b are answered ([`Gestor questions`](plans/2026-12-13-site-v2-plan-3b-private-clients-and-fixes.md#gestor-questions-tax-only-the-gestor-can-answer))
  and the `[Gestor: …]` placeholder in `src/config/tax.ts` (`PRIVATE_NON_EU_NOTE`) is replaced with the article they give.
  `npm run prelaunch` lists it until then. Today individuals outside the EU pay Spanish VAT
  (`PRIVATE_NON_EU_RULE = 'spanish-vat'`). If the gestor confirms art. 69.Dos and you flip it to `'not-subject'`, the FAQ and
  `llms.txt` follow the constant by themselves. Two things are still yours: terms §6 gets the sentences "Individuals in the EU
  pay Spanish VAT at the current rate. Individuals outside the EU pay no Spanish VAT." in place of "Individuals pay Spanish
  VAT at the current rate, wherever they live.", and you decide what an individual's 0% order shows: email 3's "Total, incl. VAT"
  label, and the order dialog's total, whose label reads "ex. VAT · {currency}" at 0% (`orderDialogView` in `src/lib/orderView.ts`)
  and whose small print (`taxNote`) is `PRIVATE_NON_EU_NOTE` itself, the invoice's Spanish note, shown to the client as written.
- [ ] `LEGAL_PUBLISHED` is set to the launch date (section 1), Ros has approved the legal pages (the Task 16 proposal
  in the commit `docs: orders launch steps, processors and copy guard`, and the plan 3b legal text in the commit
  `docs(legal): individuals, withdrawal, automatic close; launch guard and launch steps`), the lawyer's questions are answered or
  accepted as open ([`Conflicts found`](plans/2026-12-13-site-v2-plan-3b-private-clients-and-fixes.md#conflicts-found-requirements-vs-code-terms-or-law-and-the-resolution-in-this-plan),
  last paragraph: delivery vs "fully performed", consent required to order, the terms as a PDF, the model form's address,
  third parties' data in an individual's inputs, Spain's label for the withdrawal button), and `npm run prelaunch` passes.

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
- [ ] The off-site backup runs (step 4, "Off-site backup after the first deploy"): dry-run, one real run, the cron
  file installed, one test restore of the dump, and the Kuma monitor "Datonum off-site backup" resumed.
- [ ] The live stream works through Cloudflare and Caddy: signed in, open `/account/orders`, and in the browser's
  network tab `/api/stream` (type `eventsource`) gets its first event at once and stays open for 5 minutes or more (the
  API sends a comment line every 25 s, under Cloudflare's 100 s idle limit). Save your billing details in a second tab:
  the first tab's page updates without a reload. Or from a shell with a session cookie:
  `curl -sN -H 'Cookie: <your session cookie>' https://datonum.com/api/stream` prints `: hb` every 25 s.
- [ ] The features are on (section 6, step 6): `/api/orders` answers 401 signed out (not 404), and the Orders page shows
  when signed in.
- [ ] Section 6, step 7: a full test order in Stripe test mode, then one small live order, refunded.
- [ ] One real billing save with an EU VAT number, with `DATONUM_VAT_ID` set, stores a `vies_request_id`
  (`select vies_valid, vies_request_id from billing where user_id = '<your id>';`). The names of the requester fields in the
  VIES request were confirmed only from a secondary source, so this is the first proof they are right.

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

   `SITE_URL`, `MAIL_FROM` and `ADMIN_EMAILS` are public and already set in `docker-compose.yml` (and the same in
   `docker-compose.staging.yml`). `ADMIN_EMAILS` is `hello@datonum.com,ros@datonum.com`: either address signs in to
   `/admin`, and both get the admin emails (failed jobs and the admin notices). The first address is the Reply-To of lead
   emails, so keep `hello@` first. To change the list, edit both compose files and deploy.
   `DATONUM_VAT_ID` (your Spanish NIF-IVA, `ES…`) goes into `.env.api` too (section 6, step 5): the API sends it to VIES as
   the requester, so each check of a client's VAT number returns a consultation number that is stored as proof. Without it
   VIES checks still run, but without a number.
   `TEST_HOOKS` and `JOBS` must never be set there (`TEST_HOOKS` exposes sign-in codes).
2. Do not start the API by hand: the first deploy of the merged branch (step 5) creates `datonum-db`, builds and
   starts `datonum-api`, and the API creates and migrates its schema at start. After that deploy,
   `docker compose ps` should show `datonum-db` and `datonum-api` `healthy`. The `datonum-api-data` volume is
   created by that first start, with the right owner (the image's `node` user, uid 1000). Only if the volume
   already exists from an earlier manual run as root, fix its owner once, before the first deploy:
   `docker run --rm -v datonum-api-data:/data alpine chown -R 1000:1000 /data`.
3. Cloudflare and Caddy.
   - Done on 12 Dec 2026 (Ros approved): SSL/TLS mode Full (strict) and minimum TLS 1.2 for datonum.com; datonum.com,
     lab.datonum.com and llm.datonum.com load through Cloudflare afterwards (no 525/526). A WAF custom rule blocks
     paths that start with `//` (an open redirect on v1). Nothing to do here; keep them when changing the zone.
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
4. Backups. The API writes a nightly `pg_dump` to `/data/backups` on the `datonum-api-data` volume (03:47 UTC, the
   newest 7 kept). The off-site copy is `scripts/backup-offsite-datonum.sh` in the `ai_stack_infra` repo (PR #49, merged
   15 Dec 2026): nightly at 04:10 UTC it takes a fresh `pg_dump -Fc` of `datonum-db` (checked with
   `pg_restore --list` before upload) and backs it up with the `datonum-api-data` user files (workflows, order inputs,
   spend proofs, deliverables) to the Cloudflare R2 bucket `datonum-backup-eu` (EU jurisdiction) with restic, encrypted
   before upload, then runs `restic forget --keep-within 30d --prune`. It leaves out `/data/backups` (the fresh dump
   replaces it), `datonum-db-data` and the `.env.*` files. The bucket has no lifecycle rule: age-based deletion breaks a
   restic repository, so restic's `forget` is the only expiry. The privacy page says off-site copies are kept up to 30
   days. Install it as that repo's `host/README.md` says ("Datonum off-host backup"): the R2 token for that bucket,
   `/etc/datonum-offsite-backup.env`, `init`, `dry-run`, one real run, then the cron file. That is a launch blocker.

   The env file and `init` are done (15 Dec 2026, repository `a522239dc6`). Before the first deploy the dry-run stops
   with `ERROR: Docker volume not found: datonum-api-data`, which is expected: `main` runs only the static site. Do not
   install the cron file before the first deploy, or it fails every night.

   **Off-site backup after the first deploy.** Once `docker ps` shows `datonum-api` and `datonum-db`:

   ```sh
   cd /opt/ai_stack_infra && git pull
   sudo bash scripts/backup-offsite-datonum.sh dry-run    # takes a dump, shows what would be uploaded
   sudo bash scripts/backup-offsite-datonum.sh            # first real run
   sudo bash scripts/backup-offsite-datonum.sh restic snapshots   # one snapshot, tag datonum
   sudo install -m 644 host/cron.d/datonum-offsite-backup /etc/cron.d/datonum-offsite-backup
   ```

   Then the test restore from that repo's `host/README.md` ("Restore a dump"), never into `datonum-db`. After the
   first night, `sudo journalctl -t datonum-offsite-backup --since yesterday` ends with
   `Datonum off-host backup completed`. Cron does not report a failed run, so the script pings `HEARTBEAT_URL` after a
   good run: the Uptime Kuma push monitor "Datonum off-site backup" (status.datonum.com, monitor 12, goes down after
   26 hours without a ping). It was created paused on 15 Dec 2026; resume it after the first real run. Kuma has no
   notification channel yet, so a down monitor shows only on the dashboard until one is set up.

   Not in any backup: `.env.api`, `.env.db` and the restic password. Keep all three in your password manager. A restore
   without `CODE_PEPPER` and `N8N_KEY_SECRET` leaves the sign-in code hashes and the sealed n8n keys unusable (every
   n8n client reconnects), and without the restic password the repository can't be read.

   Pre-deploy dumps (`~/.local/state/datonum-website-deploy/<commit>/pre-deploy*.dump`) are only pruned while a deploy
   runs, but the privacy page promises they are gone after 30 days. Install this daily clean-up in the deploy user's
   crontab (`crontab -e` as that user); it is a launch blocker:

   ```cron
   23 4 * * * find "$HOME/.local/state/datonum-website-deploy" -mindepth 2 -maxdepth 2 -type f -name 'pre-deploy*.dump' -mtime +28 -delete
   ```

   Check it with `crontab -l | grep pre-deploy`.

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
   - Email activity (owner decision A1, 18 Dec 2026): Brevo → Settings → Contacts → "Per-contact pixel tracking consent":
     **Yes**; "Track contacts whose consent is unknown": **No**. Every send passes `contactPixelTrackingConsent` per
     recipient (`true` only for a person who turned on Email activity in their profile, `false` for everyone else), so
     Brevo links opens and clicks only to people who agreed and counts the rest without a name. Then fill
     `[Brevo log retention]` in `privacy.md` with how long Brevo keeps its email logs on our plan (the launch guard lists
     it until then).
7. Google Cloud OAuth client (type Web application): authorized redirect URI
   `https://datonum.com/api/auth/google/callback`; scopes `openid`, `email`, `profile`. Put the id and secret in
   `.env.api` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
8. Microsoft Entra app registration: supported account types "multi-tenant and personal Microsoft
   accounts"; redirect URI (Web) `https://datonum.com/api/auth/microsoft/callback`. Under Token
   configuration add the optional ID-token claim `xms_edov`. Without it, work-tenant users always
   take the email-code step. Put the id and secret in `.env.api` as `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET`.
   `MICROSOFT_CLIENT_SECRET` takes the secret's **Value** column from Certificates & secrets, which Entra shows only once,
   when the secret is created. It is not the **Secret ID** column (a GUID such as `1a2b3c4d-…`): with the Secret ID every
   Microsoft sign-in fails, and the API logs `oauth callback failed microsoft token_http_…:invalid_client`. Check on the
   VPS, in the folder with `.env.api` (prints a line only when the value is a GUID):
   ```bash
   [[ $(grep '^MICROSOFT_CLIENT_SECRET=' .env.api | cut -d= -f2-) =~ ^[0-9a-f-]{36}$ ]] && echo "Secret ID, not Value"
   ```
   A lost Value cannot be shown again: create a new secret and use its Value.
9. Stripe, Holded and the n8n connection: section 6.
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

### Settings and site rebuilds

Prices, sizes, delivery days, the guarantee and the input limits live in the back office (`/admin/settings`). The site is
static, so a Save asks GitHub Actions to run the website workflow on `main` again; the deploy job then runs
`deploy/github-deploy.sh` for the commit that is already live. When the API serves a newer settings version than the
site's `deployment.json`, the script rebuilds the website only (`--no-cache`, so the build fetches the settings again),
starts it and checks that `deployment.json` carries the new version. It never touches the API container, the database
or the dumps.

- A failed build leaves the running site as it was, and the run fails.
- A failed start or check puts the image from just before the rebuild back, and the run fails.
- A later `rollback` of that commit restores the site as it was before the settings change and leaves the API running.
- If the script cannot read the settings version from the API, it treats that as no change: the run reports the commit
  deployed, as before, and logs one line. The site picks the settings up at the next Save or deploy.

1. `SETTINGS_URL`. Add `SETTINGS_URL=https://datonum.com/api/settings` to the production `.env` on the VPS (the
   site build file next to `.env.api`) **only after the first plan-4 deploy is live**. Before that, `/api/settings` does
   not exist and every build would fail. Without the line the build uses the built-in defaults (version 0). The first
   Save after that then produces a rebuild that cannot pass its check, so it is rolled back and the run fails.
2. `GITHUB_DEPLOY_TOKEN` (the API uses it to start the workflow). On GitHub: Settings → Developer settings → Personal
   access tokens → Fine-grained tokens → Generate new token.
   - Resource owner: the owner of `ros-datonum/datonum_website`.
   - Expiration: one year. Put a renewal reminder in your calendar a week before.
   - Repository access: Only select repositories → `ros-datonum/datonum_website`.
   - Permissions: Repository permissions → Actions: Read and write. Nothing else. GitHub adds Metadata: Read-only by
     itself; leave it.

   The repository name is not secret: `GITHUB_REPO=ros-datonum/datonum_website` is already in `docker-compose.yml`
   (`environment:`); change it there only if the repository moves.

   Put it in `.env.api` as `GITHUB_DEPLOY_TOKEN=…` and in your password manager, then restart the API with the
   `--force-recreate` block in section 6 (or let the next deploy pick it up). An expired or wrong token does not stop a
   Save: the new settings are stored and served, and the settings page shows the failed rebuild request.
3. Watching a rebuild. The settings page links to the workflow's runs:
   <https://github.com/ros-datonum/datonum_website/actions/workflows/website.yml>. A Save shows there as a run
   triggered by `workflow_dispatch`. In its `deploy` job, the deploy step logs
   `Settings changed (site <old>, API <new>); rebuilding the website only.` before `DEPLOY_RESULT=deployed`. A run
   without that line found the site already at the API's version. To check by hand:
   `node deploy/verify-site.mjs --commit <live commit> --settings <version>` (the version is on the settings page).

### Plan 4 launch checks (back office, settings, marketing)

Run these after the first plan-4 deploy is live, in this order.

1. `SETTINGS_URL` is set in the VPS `.env` (step 1 above), and only now, after the first plan-4 deploy. Do this before
   the Save in check 2: without it the rebuild builds the committed defaults (version 0), the check fails and the
   deploy rolls back.
2. `GITHUB_DEPLOY_TOKEN` is in `.env.api` and the API was recreated (step 2 above). In `/admin/settings` make a small Save
   and confirm one `website.yml` run starts (`workflow_dispatch`), logs `Settings changed (...)`, and that
   `node deploy/verify-site.mjs --commit <live commit> --settings <version>` passes. Then save the old value back.
3. One-click unsubscribe from a real mailbox: send yourself a lead email from `/admin/scans` to a test account that has
   agreed to marketing, press the mail client's own Unsubscribe button (Gmail and Apple Mail show one for
   `List-Unsubscribe-Post`), and check the person shows as opted out in the back office and `/unsubscribe` says so.
4. Unsubscribe requests that come by email (the `mailto:` in the header, or a reply saying stop) are handled by hand: find
   the person in `/admin/clients` and record the opt-out, or reply that it is done. Nothing processes that mailbox.
5. Ros approves the plan-4 privacy and Terms text before `LEGAL_PUBLISHED` is set: the marketing row, the retention line
   for the Tips and offers choice, the rights sentence, the guarantee, delivery and inputs tokens (they print the settings
   values), the Terms §9 off-state sentence ("Fixes ordered now come with no payback guarantee. If an order you already placed
   states a guarantee, it still applies as stated."), and the order dialog's "Don't email me tips and offers" opt-out, which
   is the notice for existing clients.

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

## 6. Orders and the n8n connection

Plan 3 (orders, billing, the n8n connection) ships off: every route behind a flag answers 404 and the portal hides it
until step 6. Steps 1 to 6 set values before the merge and are launch blockers ("Before merge" in section 4); the first
deploy of the merged branch applies them, and step 7 follows it. Do them
in this order. Every value goes into `.env.api` on the VPS (names only in `.env.api.example`), never into Git.

1. **Stripe, in test mode first.**
   - API key: a restricted key with **Checkout Sessions: Write** and **Charges and Refunds: Write** (Stripe groups refunds with charges; write includes read). That is
     everything the API calls: `checkout.sessions.create`, `retrieve` and `expire` (`worker/lib/stripe.ts`), and
     `refunds.list` on the order's payment intent and `refunds.create` (`worker/lib/refund.ts`). Payment intents and
     charges are only read from webhook events, so the key needs no access to them. If Stripe refuses the first test
     checkout with a permission error, add the one permission its message names. Put the key in `STRIPE_SECRET_KEY`.
   - Tax rate: Products → Tax rates → a Spanish IVA rate, **exclusive, 21%** (not inclusive, no other percentage). Its
     `txr_…` id goes in `STRIPE_TAX_RATE_ES`. The orders add 21% per line on top of the net amounts; after creating a
     session the API compares Stripe's total with the order's, and on any difference expires the session and answers
     502 `stripe_mismatch` (nothing is charged). A wrong rate therefore refuses every Spanish order until it is fixed.
   - Webhook: an endpoint `https://datonum.com/api/stripe/webhook`, API version
     `2026-11-18.endive` (the one the bundled Stripe SDK uses), with exactly the five events the API handles
     (`worker/routes/stripe.ts`): `checkout.session.completed` (marks the order paid), `checkout.session.expired` and
     `payment_intent.payment_failed` (recorded), `charge.refunded` (a refund made in the Dashboard emails the admins; the
     site's own refunds are already recorded), `refund.updated` (a refund of ours that Stripe reports `failed` after
     accepting it: the refund stops counting against the order, the order's status stays, and a "Refund needs attention"
     email goes to the admins). The API reads `refund.failed` and `charge.refund.updated` the same way, so subscribing to
     them too does no harm. Other events are acknowledged and ignored. The endpoint's signing secret (`whsec_…`) goes in
     `STRIPE_WEBHOOK_SECRET`.
2. **Cloudflare, for the webhook.** Stripe can't solve a challenge; the signature is the check. Security → WAF →
   Custom rules → a rule with the expression
   `(http.request.method eq "POST" and http.request.uri.path eq "/api/stripe/webhook")` and the action **Skip**: all
   remaining custom rules, rate limiting rules and managed rules (and Super Bot Fight Mode, on a paid plan). Put it
   first in the list. **Bot Fight Mode** (the free plan's setting, Security → Bots) cannot be skipped by any WAF rule;
   it only stays out of a request that an IP Access rule matched first. If it is on, either turn it off for datonum.com
   or add IP Access rules that allow Stripe's webhook addresses (the list on docs.stripe.com/ips). Check it in step 7:
   in Stripe, the endpoint's deliveries answer 200. `/api/stream` needs no rule: Cloudflare passes
   `text/event-stream` through, and the 25 s heartbeat keeps it under Cloudflare's 100 s idle limit.
3. **Holded.** An API key in `HOLDED_API_KEY`; the id of the invoice numbering series in
   `HOLDED_SERIES_ID`; the id of the treasury account that Stripe payouts reach in `HOLDED_TREASURY_ID`; optionally the
   credit-note (factura rectificativa) series in `HOLDED_CREDIT_SERIES_ID` (empty: Holded's default credit-note series).
   With the gestor, before the first real invoice:
   - ROI registration (modelo 036) before the first EU invoice; without it, EU businesses must be invoiced with
     Spanish VAT (section 1).
   - Tax keys for the not-subject and reverse-charge lines (models 303 and 349). Today those lines carry no Holded
     tax key, only the printed legal note. List the account's keys with

     ```sh
     curl -s -H "Authorization: Bearer $HOLDED_API_KEY" 'https://api.holded.com/api/v2/taxes/keys-by-country?country=ES'
     ```

     If the gestor wants a key, it is a one-line change per treatment in `TAX_KEYS` in `worker/lib/holded.ts`
     (`'reverse-charge': []`, `'not-subject': []`).
   - Credit notes as facturas rectificativas. Holded's API has no field that links a credit note to its invoice, so
     the invoice number goes in the credit note's description ("Refund, order #1001, invoice F260001") and notes
     ("Corrects invoice F260001."). Confirm that is enough, and whether a separate series is needed
     (`HOLDED_CREDIT_SERIES_ID`).

   **When an "Invoice needs attention" email arrives.** Holded's API has no searchable document reference (checked in
   Task 7), so the invoice job (`worker/lib/invoiceJob.ts`) sets a marker (`orders.holded_invoice_started_at`) before
   it creates the invoice and never creates one blindly a second time. It stops, with that email, when the marker is
   set but no invoice id was saved ("It may or may not be in Holded"), or when Holded's total differs from the order's
   (the draft is left unnumbered, or the numbered invoice gets no payment). The job does not retry on its own, no
   payment is recorded in Holded and the client gets no order email until a person resolves it. In `psql` on
   `datonum-db` (`docker exec -it datonum-db psql -U datonum datonum`), with the order id from the email:

   ```sql
   -- "It may or may not be in Holded": search Holded for "Order #<number>" (the invoice's description).
   -- Found: save Holded's id for that invoice (the job then numbers it if it is still a draft, and records the payment).
   update orders set holded_invoice_id = '<holded invoice id>' where id = '<order id>' and holded_invoice_id is null;
   -- Not found: clear the marker, so the job creates it.
   update orders set holded_invoice_started_at = null where id = '<order id>' and holded_invoice_id is null;
   -- A different total: correct the draft (or the invoice, with a corrective invoice if it was sent) in Holded first.

   -- Then queue the job again. The notification wakes the runner at once; nothing polls, so without it the job would
   -- wait for the next unrelated wake-up.
   with j as (
     update jobs set status = 'queued', attempts = 0, locked_until = null, last_error = null,
       run_at = (extract(epoch from clock_timestamp()) * 1000)::bigint
     where id = (select max(id) from jobs where dedupe_key = 'invoice:<order id>' and status = 'failed')
       and not exists (select 1 from jobs where dedupe_key = 'invoice:<order id>' and status = 'queued')
     returning id)
   select pg_notify('jobs', id::text) from j;
   ```

   The query prints one row when it queued the job, and none when a job for that key is already queued. A "Refund
   needs attention" email works the same way with the dedupe key `refund:<refund id>` (its "invoice-wait" text carries
   the query with the refund's key). When it says the credit-note draft has a different total, the draft is in Holded,
   unnumbered, with its id saved on the refund: correct it there, then queue the job again; it checks the total again
   and numbers that same draft.
4. **The n8n connection.** `N8N_KEY_SECRET` seals the stored n8n API keys (`openssl rand -base64 32`). Keep a copy in
   your password manager: the nightly dumps hold only sealed keys, so a restore needs it, and changing it makes every
   stored key unreadable (every client then reconnects). `N8N_DENY_IPS` is the VPS's own public IPv4 and IPv6,
   comma-separated: the fetch guard never connects to them. Entries are single addresses or CIDR subnets, IPv4 or
   IPv6. For IPv6, list the VPS's whole /64 (Hetzner gives each server one, shown in the Hetzner console, for example
   `2a01:4f8:c012:3456::/64`): any address in it reaches the VPS. The commands below read both from the VPS's route
   table, not from a web service such as `ifconfig.co`, which can answer the VPS with a Cloudflare challenge page instead
   of an address.
5. **Add the names to `.env.api`** on the VPS, before the merge. Only the files change here: until the merged branch is
   deployed, `main`'s compose has no `datonum-api`, so nothing is restarted now. Secrets are typed at a hidden prompt,
   so they stay out of the shell history. `set_env FILE NAME VALUE` replaces a name that is already there (an empty one
   from `.env.api.example`) instead of adding a second line. An existing `N8N_KEY_SECRET` is never replaced: a new one
   would make every stored n8n key unreadable.

   ```sh
   cd /path/to/datonum-website
   umask 077
   set_env() { { grep -v "^$2=" "$1" || true; printf '%s=%s\n' "$2" "$3"; } > "$1.new" && mv "$1.new" "$1"; }
   read -rsp 'STRIPE_SECRET_KEY: ' v; echo; set_env .env.api STRIPE_SECRET_KEY "$v"
   read -rsp 'STRIPE_WEBHOOK_SECRET: ' v; echo; set_env .env.api STRIPE_WEBHOOK_SECRET "$v"
   read -rp 'STRIPE_TAX_RATE_ES (txr_...): ' v; set_env .env.api STRIPE_TAX_RATE_ES "$v"
   read -rsp 'HOLDED_API_KEY: ' v; echo; set_env .env.api HOLDED_API_KEY "$v"
   read -rp 'HOLDED_SERIES_ID: ' v; set_env .env.api HOLDED_SERIES_ID "$v"
   read -rp 'HOLDED_CREDIT_SERIES_ID (Enter for none): ' v; set_env .env.api HOLDED_CREDIT_SERIES_ID "$v"
   read -rp 'HOLDED_TREASURY_ID: ' v; set_env .env.api HOLDED_TREASURY_ID "$v"
   read -rp 'DATONUM_VAT_ID (ES…): ' v; set_env .env.api DATONUM_VAT_ID "$v"
   grep -q '^N8N_KEY_SECRET=.' .env.api || set_env .env.api N8N_KEY_SECRET "$(openssl rand -base64 32 | tr -d '\n')"
   set_env .env.api N8N_DENY_IPS "$(ip -4 route get 1.1.1.1 | grep -oP 'src \K\S+')$(v6=$(ip -6 route get 2606:4700:4700::1111 2>/dev/null | grep -oP 'src \K\S+' | cut -d: -f1-4); [ -n "$v6" ] && printf ',%s::/64' "$v6")"
   unset v
   stat -c '%a' .env.api                                      # 600
   grep -c '^[A-Z0-9_]*=' .env.api                            # one line per name
   grep -o '^[A-Z0-9_]*=' .env.api | sort | uniq -d           # prints nothing (no name twice)
   grep '^N8N_DENY_IPS=' .env.api                             # the IPv4 and the IPv6 /64, e.g. N8N_DENY_IPS=5.75.164.133,2a01:4f8:…::/64
                                                              # (check it in the Hetzner console); no IPv6: only the IPv4
   ```

   Then copy `N8N_KEY_SECRET` (and the new `.env.api`) into the password manager. Missing values never stop the API:
   the routes that need them answer 503 `{"error":"unavailable"}`.
6. **Turn the features on, together, with the first deploy.** Before the merge, set both lists; the first deploy of the
   merged branch then builds the site with `PUBLIC_FEATURES` (the Dockerfile copies `.env` into the build) and starts
   the API with `FEATURES` from `.env.api`:

   ```sh
   cd /path/to/datonum-website
   umask 077
   set_env() { { grep -v "^$2=" "$1" || true; printf '%s=%s\n' "$2" "$3"; } > "$1.new" && mv "$1.new" "$1"; }
   set_env .env PUBLIC_FEATURES orders,billing,n8n
   set_env .env.api FEATURES orders,billing,n8n
   grep '^PUBLIC_FEATURES=' .env; grep '^FEATURES=' .env.api
   ```

   After that first deploy (section 4, "After the first deploy"): `curl -s https://datonum.com/api/health` returns
   `{"ok":true,"db":true}`, `curl -s -o /dev/null -w '%{http_code}\n' https://datonum.com/api/orders` prints 401 (on;
   404 means `FEATURES` did not reach the API), and `/account/orders` shows the Orders page when signed in.

   **Changing a flag later.** A flag that is off answers 404 on its routes and the portal hides what uses it. The API
   reads `FEATURES` when it starts; the site has `PUBLIC_FEATURES` baked in at build. A re-run of the deploy workflow
   does not rebuild anything when the site and the API are already at the current commit, so rebuild the site by hand
   (or let the next commit's deploy pick the new `.env` up). Edit both lists with `set_env` as above. Turning a feature
   on: run the API block first, then the site block (the portal never shows a part whose routes are off). Turning one
   off: the site block first, then the API block. Undo a mistake the same way, with the list put back.

   ```sh
   # API: restart with the new .env.api.
   cd /path/to/datonum-website
   project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' datonum-website)
   docker compose --project-name "$project" up -d --force-recreate --no-deps datonum-api
   curl -s https://datonum.com/api/health                                   # {"ok":true,"db":true}
   ```

   ```sh
   # Site: rebuild with the commit's id (the deploy script compares it), then replace the container.
   cd /path/to/datonum-website
   git status --porcelain            # must print nothing: the site image is built from this working tree
   project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' datonum-website)
   docker compose --project-name "$project" build --build-arg "DEPLOY_SHA=$(git rev-parse HEAD)" datonum-website
   docker compose --project-name "$project" up -d --no-deps --no-build datonum-website
   docker exec datonum-website wget -qO- http://127.0.0.1/deployment.json   # the same commit as `git rev-parse HEAD`
   ```
7. **A full test order in Stripe test mode** (card `4242 4242 4242 4242`, any future date, any CVC). While Stripe is
   in test mode, point `HOLDED_SERIES_ID` (and `HOLDED_CREDIT_SERIES_ID`) at a test series in Holded and agree with the
   gestor what happens to those test documents. Run at least one order with two or more lines for a Spanish business
   (Spanish VAT), plus one reverse-charge and one not-subject order. For each, check:
   - Pay, and the orders page moves to "Payment received" without a reload (the live stream).
   - Holded: the contact and the invoice exist; the draft was numbered through `/approve` in the series you set
     (`number_line_id`); the invoice shows as paid; Holded's answer for the invoice always carried `payments_pending`
     (an approved invoice without it makes the job fail and retry, never count as paid); the invoice PDF attached to
     the order email opens (the PDF answer form Holded returns).
   - Per-line tax: Stripe's tax on each line (the payment's line items), Holded's per line and the order's are the same
     (`select kind, size, amount_minor, tax_minor from order_lines where order_id = '<order id>' order by id;`).
   - The reverse-charge and not-subject invoices print their legal note, with the tax keys the gestor chose.
   - Inputs (an upload, and one picked from an n8n execution), delivery, "It's live", the measurement and done.
   - A partial refund (credit note for that amount; the order status stays) and a full refund (credit note, status
     `refunded`, refund email with the credit-note PDF).

   Then switch the three Stripe values (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` of a live endpoint set up as in
   step 1, `STRIPE_TAX_RATE_ES` of a live rate) and the Holded series to the real ones, recreate the API, and repeat
   one small real order, refunded.
8. **Backups.** The API's nightly `pg_dump` (7 days) and the off-site copy's fresh dump hold every order table, the
   billing snapshots, the queued jobs (so scheduled reminders and deletions survive a restore) and the sealed n8n keys.
   The off-site copy also holds the `datonum-api-data` files: inputs, spend proofs and deliverables. Invoices and credit
   notes themselves live in Holded. Deleted files leave the off-site copy when its snapshots expire (30 days).
9. **Deploy.** Nothing new in `deploy/github-deploy.sh`. The first deploy with this branch takes the usual pre-migration
   `pg_dump`, the API applies `0002_orders.sql` at start, and a failed health check restarts the previous API image on
   the new schema: 0002 only adds tables, columns, indexes and one foreign key, on `funnel_events.order_id`. If the
   plan 2 schema is already live when 0002 is first deployed, check before that deploy (both must print 0):

   ```sql
   select count(*) from funnel_events where order_id is not null;   -- the new foreign key needs it
   select (select count(*) from scan_facts where jsonb_typeof(facts) = 'string')
        + (select count(*) from funnel_events where jsonb_typeof(props) = 'string');   -- JSON stored as strings (QA10)
   ```

   `0002_orders.sql` was edited in place on this branch; after its first deploy it never changes again, and new schema
   goes in `0003_…`. The nginx change (`location = /api/stream`, unbuffered) ships in the website image.

   **After a rollback to the plan 2b API image.** That image's nightly retention run (03:17 UTC) deletes dormant accounts
   without looking at orders, so it could delete an account with an active order or an open claim window. Until this
   branch's image is deployed again, stop its housekeeping. That also stops the API's own nightly `pg_dump` (03:47 UTC);
   the off-site copy (04:10 UTC, section 4, "Backups") still takes its own:

   ```sh
   cd /path/to/datonum-website
   umask 077
   set_env() { { grep -v "^$2=" "$1" || true; printf '%s=%s\n' "$2" "$3"; } > "$1.new" && mv "$1.new" "$1"; }
   project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' datonum-website)
   set_env .env.api JOBS off
   docker compose --project-name "$project" up -d --force-recreate --no-deps datonum-api
   ```

   Once this branch's image is back, remove the line and recreate the API:

   ```sh
   cd /path/to/datonum-website
   umask 077
   project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' datonum-website)
   grep -v '^JOBS=' .env.api > .env.api.new && mv .env.api.new .env.api
   docker compose --project-name "$project" up -d --force-recreate --no-deps datonum-api
   ```
10. **CI.** No new service: the existing `check` job runs the new tests (`npm test`, `npm run test:pg`,
    `npm run test:e2e:portal`). If the job hits its timeout, raise it (snippet in "CI steps for Ros" below).

**Withdrawal received by email.** Terms §15 lets an individual withdraw by email to legal@datonum.com. The button covers the
click only, so when such an email arrives, record it as an admin (until the admin screens exist, with a session cookie):

```sh
curl -s -X POST https://datonum.com/api/admin/orders/<order id>/withdraw \
  -H 'Cookie: __Host-dn_session=<your admin session cookie value>' -H 'Origin: https://datonum.com' \
  -H 'Content-Type: application/json' \
  -d "{\"receivedAt\": $(date -d 'TZ="Europe/Madrid" 2026-12-17 14:05' +%s%3N)}"
```

`receivedAt` is when the email reached you, in milliseconds since 1970, not in the future and not before the payment. The
14-day window is checked at that time, so an email that arrived in time still counts when you record it later. Otherwise the
call behaves like the button: 409 `not_withdrawable` outside the window or after delivery, the client gets the
acknowledgement, a withdrawal before inputs is refunded in full, and after inputs the day-10 reminder starts from
`receivedAt` and you set the share (`POST /api/admin/orders/<order id>/refund` with reason `withdrawal`).

## 7. Staging (staging.datonum.com)

### What it is

Staging is a permanent second copy of the v2 stack (website, API and database) on the production VPS, behind the same
Caddy and Cloudflare, at `staging.datonum.com`. It is deployed by the production deploy script,
`deploy/github-deploy.sh`, with a staging prefix, so every staging deploy also exercises the production deploy path
(snapshots, image tags, health probe, pre-migration dump, rollback), and it follows whichever branch you pass
(`site-v2` by default). It has its own containers (`datonum-staging-website`, `datonum-staging-api`,
`datonum-staging-db`), images, volumes (`datonum-staging-db-data`, `datonum-staging-api-data`), network
(`datonum_staging_internal`) and secrets, and shares nothing with production. Design:
`docs/plans/2026-12-15-site-v2-staging-design.md`.

Do 7.1 to 7.3 first. The `ai_stack_infra` pull request #62 ("Add staging.datonum.com and a second n8n lab
hostname") must be merged before 7.4 (7.1, step 5): until Caddy serves `staging.datonum.com`, nothing there is
reachable through Cloudflare.

### 7.1 One-time setup on Cloudflare

1. DNS: add two proxied (orange cloud) A records to the VPS address, the same one `datonum.com` uses:
   `staging` in the datonum.com zone and `n8n-lab` in the deflateddata.com zone. The second is the n8n lab's other
   hostname (`n8n-lab.deflateddata.com`): the n8n guard refuses every `*.datonum.com` host, so staging tests the n8n
   connection through a name outside that domain.
2. Access (Zero Trust, team `datonum.cloudflareaccess.com`): create a self-hosted application `staging.datonum.com`
   with the reusable policy "Donna Auth" (Allow).
3. Four Bypass applications, each with the reusable policy "OAuth" (a Bypass, Everyone policy; if it does not exist,
   create one the same way):
   - `staging.datonum.com/api/stripe/webhook` (Stripe's test webhooks cannot sign in);
   - `staging.datonum.com/api/settings` (the site build on the VPS fetches the settings through Cloudflare);
   - `staging.datonum.com/api/marketing/unsubscribe` (a mail client's one-click unsubscribe comes from Gmail's or
     Apple's servers, not your browser; the URL carries a signed token).
   - `staging.datonum.com/api/marketing/email-activity` (the "Stop tracking" button on `/email-activity`, opened from
     the footer link of an email to a person with Email activity on; the request carries a signed token). If the person
     who opens the link is not signed in to Access, the page `staging.datonum.com/email-activity` and its assets
     (`/_astro/*`, `/fonts/*`) need a Bypass too; staging testers are signed in, so this one path is enough for them.
     Caddy's own list of paths that pass without an Access token (in `ai_stack_infra`) needs the same path.
4. Open the `staging.datonum.com` application and copy its Audience (AUD) tag. Put it in
   `/opt/ai_stack_infra/stacks/core/.env` as `STAGING_CF_ACCESS_AUD=<tag>` **before** the `ai_stack_infra` pull request
   is merged: Caddy also checks the Access token on staging, and with the variable unset it refuses every request
   except the bypass paths. The same file can set `DATONUM_STAGING_DOMAIN` (default `staging.datonum.com`) and
   `N8N_LAB_ALT_DOMAIN` (default `n8n-lab.deflateddata.com`); leave them unset.
5. Merge `ai_stack_infra` pull request #62 ("Add staging.datonum.com and a second n8n lab hostname"), and only after
   step 4: merging it into that repository's `main` deploys Caddy, so confirm the Audience tag is in place first. Then,
   from any machine:

   ```sh
   curl -sI https://staging.datonum.com
   curl -s -o /dev/null -w '%{http_code}\n' https://staging.datonum.com/api/settings
   ```

   The first answers with a redirect to `datonum.cloudflareaccess.com` (Access is in front). The second is a Bypass
   path, so it reaches Caddy: `502` is the expected answer until the staging stack runs (7.4).

### 7.2 Providers

- Stripe: the sandbox **Datonum staging** in the main Stripe account (created 15 Dec 2026, a copy of the live
  account's settings). In it: the webhook destination `datonum-staging` to `https://staging.datonum.com/api/stripe/webhook`
  with the same API version and events as production (section 6, step 1), whose signing secret is
  `STRIPE_WEBHOOK_SECRET`; the Spanish 21% exclusive tax rate `txr_1UmzmnL1Iot8nFqdrVRLi5Pl` (`STRIPE_TAX_RATE_ES`); and
  the restricted key `datonum-staging-api` with the same two permissions as production (`STRIPE_SECRET_KEY`).
- Google: project `datonum-website` (organization datonum.com, owner `ros@datonum.com`), Google Auth Platform app
  "Datonum" (External, in production, logo submitted for brand verification on 15 Dec 2026), Web client
  `datonum.com sign-in` with both redirect URIs, `https://datonum.com/api/auth/google/callback` and
  `https://staging.datonum.com/api/auth/google/callback`. Staging and production share the client.
- Microsoft: Entra tenant "Datonum" (`rosdatonum.onmicrosoft.com`), app registration "Datonum", client id
  `4c9c4e54-fba5-45e8-8c9b-c5aa18a6c52a`, account types "Any Entra ID tenant + personal Microsoft accounts" (the API
  uses the `/common` endpoint), Web redirect URIs `https://datonum.com/api/auth/microsoft/callback` and
  `https://staging.datonum.com/api/auth/microsoft/callback`. Staging and production share it, and so share its client
  secret. `MICROSOFT_CLIENT_SECRET` is the secret's **Value** (shown only once, when it is created), not its **Secret ID**
  (a GUID); the check in section 4, step 8 tells them apart:
  `[[ $(grep '^MICROSOFT_CLIENT_SECRET=' .env.api | cut -d= -f2-) =~ ^[0-9a-f-]{36}$ ]] && echo "Secret ID, not Value"`.
  A client secret expires (Entra shows the date next to it): replace it before then in both `.env.api` files, or
  Microsoft sign-in stops.
  - 18 Dec 2026: staging's `MICROSOFT_CLIENT_SECRET` held the Secret ID, so Microsoft sign-in failed on staging. A new
    secret was created and its Value put in staging's `.env.api`. Production uses the same app registration, so the
    production `.env.api` takes the new Value too.

The API builds both from `SITE_URL` (`worker/lib/oauth.ts`), which the staging Compose file sets to
`https://staging.datonum.com`.

### 7.3 VPS setup

Everything here runs as the deploy user (`deploy`, the one that deploys production), except the first command, which
needs `sudo`. The deploy user already has access to the repository.

1. Create the directory for the deploy user, then clone into it and tell Git to ignore the two secret files (the
   deploy script refuses a checkout with untracked files). Use a normal clone, not `--single-branch`, so that
   `git fetch origin <branch>` updates `origin/<branch>`:

   ```sh
   sudo install -d -o deploy -g deploy /opt/datonum-staging
   git clone "$(git -C /opt/datonum_website remote get-url origin)" /opt/datonum-staging
   cd /opt/datonum-staging
   git checkout -b site-v2 origin/main
   printf '/.env.api\n/.env.db\n' >> .git/info/exclude
   ```

   The checkout is on `main`'s commit under the name `site-v2` on purpose: the first deploy then takes the same step
   production's first v2 deploy will take.
2. `.env` (the website build; production's has more). Copy production's `.env` and keep only what staging needs, or write
   it fresh:

   ```sh
   cd /opt/datonum-staging
   umask 077
   printf 'PUBLIC_FEATURES=orders,billing,n8n\n' > .env
   ```

   Leave out every `PUBLIC_HUBSPOT_*`, `PUBLIC_UMAMI_*` and `PUBLIC_LINKEDIN_*` value: staging must not send test data
   to HubSpot, Umami or LinkedIn. `SETTINGS_URL` comes after the first v2 deploy (7.4, step 4).
3. `.env.db` and `.env.api`, with new secrets (never copy `CODE_PEPPER`, `N8N_KEY_SECRET` or the database password
   from production). The commands are the ones from section 4, "One-time setup", step 1 and section 6, step 5; take
   `.env.api.example` from `site-v2`, because the checkout is still on `main`:

   ```sh
   cd /opt/datonum-staging
   umask 077
   DB_PASSWORD=$(openssl rand -hex 24)
   printf 'POSTGRES_PASSWORD=%s\n' "$DB_PASSWORD" > .env.db
   git fetch -q origin site-v2
   git show origin/site-v2:.env.api.example > .env.api
   sed -i "s#CHANGE_ME#$DB_PASSWORD#" .env.api
   set_env() { { grep -v "^$2=" "$1" || true; printf '%s=%s\n' "$2" "$3"; } > "$1.new" && mv "$1.new" "$1"; }
   set_env .env.api CODE_PEPPER "$(openssl rand -base64 32 | tr -d '\n')"
   set_env .env.api N8N_KEY_SECRET "$(openssl rand -base64 32 | tr -d '\n')"
   set_env .env.api FEATURES orders,billing,n8n
   set_env .env.api N8N_DENY_IPS "$(ip -4 route get 1.1.1.1 | grep -oP 'src \K\S+')$(v6=$(ip -6 route get 2606:4700:4700::1111 2>/dev/null | grep -oP 'src \K\S+' | cut -d: -f1-4); [ -n "$v6" ] && printf ',%s::/64' "$v6")"
   read -rsp 'STRIPE_SECRET_KEY (restricted key of the staging sandbox, rk_test_…): ' v; echo; set_env .env.api STRIPE_SECRET_KEY "$v"
   read -rsp 'STRIPE_WEBHOOK_SECRET (the staging endpoint): ' v; echo; set_env .env.api STRIPE_WEBHOOK_SECRET "$v"
   read -rp 'STRIPE_TAX_RATE_ES (test-mode txr_...): ' v; set_env .env.api STRIPE_TAX_RATE_ES "$v"
   read -rp 'DATONUM_VAT_ID (ES…, as production): ' v; set_env .env.api DATONUM_VAT_ID "$v"
   read -rsp 'BREVO_API_KEY (as production): ' v; echo; set_env .env.api BREVO_API_KEY "$v"
   read -rp 'GOOGLE_CLIENT_ID (as production): ' v; set_env .env.api GOOGLE_CLIENT_ID "$v"
   read -rsp 'GOOGLE_CLIENT_SECRET: ' v; echo; set_env .env.api GOOGLE_CLIENT_SECRET "$v"
   read -rp 'MICROSOFT_CLIENT_ID (as production): ' v; set_env .env.api MICROSOFT_CLIENT_ID "$v"
   read -rsp 'MICROSOFT_CLIENT_SECRET (the Value, not the Secret ID): ' v; echo; set_env .env.api MICROSOFT_CLIENT_SECRET "$v"
   unset v
   grep '^N8N_DENY_IPS=' .env.api                             # e.g. N8N_DENY_IPS=5.75.164.133,2a01:4f8:…::/64, never HTML
   stat -c '%a' .env.api .env.db                              # 600 and 600
   grep -o '^[A-Z0-9_]*=' .env.api | sort | uniq -d           # prints nothing (no name twice)
   git status --porcelain --untracked-files=all               # prints nothing
   ```

   Leave all four `HOLDED_*` names empty (Holded has no sandbox, and its invoice job approves invoices that Verifactu
   reports), leave `GITHUB_DEPLOY_TOKEN` empty (a settings Save on staging is followed by running the deploy command by
   hand), and never add `TEST_HOOKS` or `JOBS`. Keep `DATABASE_URL` as `.env.api.example` has it: inside the staging
   network the database answers to `datonum-db`.
4. Put copies of `.env`, `.env.api` and `.env.db` in the password manager under "staging". As in production they are in
   no backup; staging is not backed up at all (7.7).

### 7.4 Bootstrap and first deploy (the rehearsal)

Production today runs only the static website of `main`. The bootstrap gives staging the same starting point, and the
first deploy then makes the transition production will make: no previous API image, a new database, the first
migration.

Always run `deploy/staging.sh` from the target commit, never from the checkout (the checkout may still be on `main`,
whose deploy script knows only the production names). It refuses the branch `main` and any commit whose deploy script
lacks the staging guard (exit 2), so it can never act on a production container.

1. Bootstrap, once. It needs the checkout on `site-v2` at `origin/main`'s commit, clean, with `.env`, `.env.api` and
   `.env.db` non-empty and no staging container yet. It builds and starts `datonum-staging-website` with the static
   site of that commit:

   ```sh
   cd /opt/datonum-staging && git fetch -q origin && git show origin/site-v2:deploy/staging.sh | bash -s -- bootstrap
   ```

   Expect `BOOTSTRAP_RESULT=ok`. Then `https://staging.datonum.com/` (signed in through Cloudflare Access) shows the
   current `main` site.
2. The first deploy of `site-v2`:

   ```sh
   cd /opt/datonum-staging && git fetch -q origin && git show origin/site-v2:deploy/staging.sh | bash -s -- deploy
   ```

   Expect `DEPLOY_RESULT=deployed`. If it fails, run `rollback <sha>` for the commit it tried, as production's
   workflow does after a failed deploy (`.github/workflows/website.yml`), then read both outputs before deploying
   again. Take the commit before anything fetches again:

   ```sh
   cd /opt/datonum-staging && git rev-parse origin/site-v2    # the commit the failed deploy tried
   cd /opt/datonum-staging && git fetch -q origin && git show origin/site-v2:deploy/staging.sh | bash -s -- rollback <that sha>
   ```

   Expect exit 0. It prints `ROLLBACK_RESULT=restored` when it put an older image back or stopped the new API,
   otherwise that the previous images are already running, or that there is nothing to roll back (the deploy stopped
   before it recorded a backup). When the deploy says the API did not answer `/api/health`, a one-off run of the
   built API image prints why it did not start:

   ```sh
   cd /opt/datonum-staging && docker compose -p datonum-staging -f docker-compose.staging.yml run --rm --no-deps -T datonum-staging-api node --input-type=module -e "import { startServer } from '/app/server.mjs'; startServer({ port: 8787, dataDir: '/data', env: process.env }).then(() => process.exit(0), (e) => { console.error(e?.name, e?.code, e?.message); process.exit(1); })"
   ```
3. The checks from section 4, "After the first deploy", with the staging names:
   - `/api/health` answers `{"ok":true,"db":true}`: open `https://staging.datonum.com/api/health` in the signed-in
     browser (`curl` gets Cloudflare's Access login page), or on the VPS
     `docker exec datonum-staging-api node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>r.text()).then(console.log)"`.
     In `/opt/datonum-staging`, `docker compose -p datonum-staging -f docker-compose.staging.yml ps` shows
     `datonum-staging-db` and `datonum-staging-api` `healthy`.
   - `docker run --rm -v datonum-staging-api-data:/data alpine stat -c '%u' /data` prints `1000`.
   - The production containers were not touched: `docker ps --format '{{.Names}} {{.Status}}'` shows `datonum-website`
     (and, once production has the API, `datonum-api` and `datonum-db`) with the uptime they had before.
4. Now add the settings address to the staging `.env`, so the next build reads the settings through the API:

   ```sh
   cd /opt/datonum-staging && printf 'SETTINGS_URL=https://staging.datonum.com/api/settings\n' >> .env
   ```

   It is the Bypass path from 7.1, so the build on the VPS can fetch it.

### 7.5 Rollback rehearsal

Do this once, after the first deploy has succeeded (the failed deploy in (a) needs a previous API image to go back to).
It uses a throwaway branch that is never merged. Below, "the `deploy` command" and "the `switch` command" are the
`staging.sh` lines of 7.4 and 7.7, with the branch named.

(a) A failed deploy.

1. On your workstation, off `site-v2`:

   ```sh
   git switch site-v2 && git pull
   git switch -c staging-rollback-test
   ```

   In `worker/index.ts`, in the `/api/health` handler (line 55), change `db = row?.ok === 1;` to
   `db = row?.ok === 2;`. The query still works, but the endpoint now answers `{"ok":false,"db":false}`, so the API
   never becomes healthy. Commit and push the branch: `git commit -am 'test: break health' && git push -u origin staging-rollback-test`.
   Note this commit (B below): `git rev-parse HEAD`.
2. On the VPS:

   ```sh
   cd /opt/datonum-staging && git fetch -q origin && git show origin/site-v2:deploy/staging.sh | bash -s -- switch staging-rollback-test
   cd /opt/datonum-staging && git fetch -q origin && git show origin/staging-rollback-test:deploy/staging.sh | bash -s -- deploy staging-rollback-test
   ```

   Expect the deploy to fail with `API rollout failed; the website was not changed.` and a non-zero exit, with no
   `DEPLOY_RESULT=deployed`. Then check that the previous API image is healthy again: in `/opt/datonum-staging`,
   `docker compose -p datonum-staging -f docker-compose.staging.yml ps` shows `datonum-staging-api` `healthy`, and
   `/api/health` answers `{"ok":true,"db":true}`.
3. Roll B back, as production's workflow does after any failed deploy (`.github/workflows/website.yml` runs
   `rollback <sha>`):

   ```sh
   cd /opt/datonum-staging && git fetch -q origin && git show origin/staging-rollback-test:deploy/staging.sh | bash -s -- rollback <B sha> staging-rollback-test
   ```

   Expect exit 0, the lines `Previous image is already running.` and `Previous API image is already running.`, and no
   `ROLLBACK_RESULT` line: step 2 already put the previous API back, and the website never changed. It also points
   `datonum-staging-website:latest` back at the running website image; the failed deploy had left its new build
   under that tag.

(b) A rollback after a good deploy.

1. On your workstation, on the same branch, undo the breaking change and push:
   `git revert HEAD --no-edit && git push`. The code at that commit is healthy again.
2. On the VPS, run `deploy staging-rollback-test` as in (a). Expect `DEPLOY_RESULT=deployed`. Note the commit it
   deployed: `git -C /opt/datonum-staging rev-parse HEAD`.
3. Roll that commit back:

   ```sh
   cd /opt/datonum-staging && git fetch -q origin && git show origin/staging-rollback-test:deploy/staging.sh | bash -s -- rollback <that sha> staging-rollback-test
   ```

   Expect `ROLLBACK_RESULT=restored`, and the API and website running the images from before that commit.

(c) Clean up.

```sh
cd /opt/datonum-staging && git fetch -q origin && git show origin/site-v2:deploy/staging.sh | bash -s -- switch site-v2 --reset
cd /opt/datonum-staging && git fetch -q origin && git show origin/site-v2:deploy/staging.sh | bash -s -- deploy
cd /opt/datonum-staging && git branch -D staging-rollback-test
git push origin --delete staging-rollback-test    # on your workstation
```

`switch --reset` moves only the checkout (never Docker), so the `deploy` after it is what puts `site-v2` back on the
containers. Expect `DEPLOY_RESULT=deployed`.

### 7.6 Test pass

Sign in through Cloudflare Access first. Tick each line; a finding becomes a fix on `site-v2` before the merge to `main`.

- [ ] Scan a workflow with the email code: the code arrives, the report email arrives (this spends the Brevo quota of 300
  a day that production shares; keep it short).
- [ ] Sign in with Google, and with Microsoft.
- [ ] An order in Stripe test mode (card `4242 4242 4242 4242`) up to payment: the order shows as paid after the webhook,
  and the endpoint's deliveries in Stripe answer 200. The invoice step shows "needs attention" in the back office:
  there is no Holded on staging, which is expected.
- [ ] The n8n connection: connect `https://n8n-lab.deflateddata.com` with a lab API key, and pick one input from an
  execution.
- [ ] The back office: orders, scans and leads, clients, settings.
- [ ] A settings Save in `/admin/settings`, then run the `deploy` command from 7.4: the output has
  `Settings changed (site <old>, API <new>); rebuilding the website only.` and the site shows the new version
  (`node deploy/verify-site.mjs --commit <live commit> --settings <version>` against staging needs the Access token, so
  check the settings page and the site by eye). Then save the old value back and deploy again.
- [ ] Marketing consent, a lead email from `/admin/scans`, and the one-click Unsubscribe button of a real mailbox
  (Gmail or Apple Mail); the person shows as opted out and `/unsubscribe` says so.
- [ ] `/api/stream` through Cloudflare: signed in, open `/account/orders`; the network tab shows `/api/stream` open for
  5 minutes or more, and a billing save in a second tab updates the first.

Known gaps on staging, both checked once in production after launch (sections 4 and 6): HubSpot forms (the scan's "email
me the link" and `/custom` show their send-failed state, because staging has no HubSpot values) and Holded.

### 7.7 Routine use

- Deploy the branch staging follows (`site-v2`): the command in 7.4, step 2.
- Test another branch (a later plan's integration branch): `switch <branch>` (add `--reset` if the checkout does not
  descend from it), then `deploy <branch>`, both run from that branch's `deploy/staging.sh`:

  ```sh
  cd /opt/datonum-staging && git fetch -q origin && git show origin/<branch>:deploy/staging.sh | bash -s -- switch <branch>
  cd /opt/datonum-staging && git fetch -q origin && git show origin/<branch>:deploy/staging.sh | bash -s -- deploy <branch>
  ```

  Go back with `switch site-v2 --reset` and a `deploy`.
- Change `docker-compose.yml` and `docker-compose.staging.yml` together: a test in `tests/deployment.test.mjs` fails
  when they drift apart.
- Staging is not backed up, and its data is test data. Nothing in these steps removes the
  `datonum-staging-*` volumes.

## Changes from the boards

Values and copy that differ from the design boards, and why.

**Estimates in another currency: two rules, both on purpose** (batch 4, review M2). The scan's dollar estimate is in USD list
prices. There are no exchange rates on the site; each currency's price is set by hand in Settings.
- **Lead email** (`estimateIn` in `src/lib/quoteView.ts`, used by `worker/lib/leadEmail.ts`): the saving is written in the
  currency of the price next to it, converted at the rate that size's settings prices imply (EUR price ÷ USD price), in whole
  units. A EUR client with an M fix and a $712 estimate reads "about €659 a month" next to "€639". The ratio of price to saving
  (the payback) is the one the report shows in dollars. No size, USD, or no price in that currency: USD for both.
- **Payback guarantee check** (QA1, `worker/lib/pricing.ts`): the USD estimate is compared as the same number with the
  size's minimum spend in the order's currency ("$1,000, or the same in EUR or GBP"), not converted.
- The report page itself shows its dollar view in USD in every currency.

Do not merge one rule into the other without deciding it: the guarantee threshold is a published, same-number rule; the
email figure is a sentence next to a price.

**Dark-theme tokens** (`src/styles/tokens.css`). Text on `--sf2` was 3.97:1. Each value is the
smallest step towards white that passes 4.5:1 on `--bg`, `--bg2`, `--sf` and `--sf2`
(`tests/unit/contrast.test.ts`). That change left the light theme as it was.

| Token (dark) | Board | Now | On `--sf2` |
|---|---|---|---|
| `--tx3` | `#9DB0C3` | `#ABBBCB` | 3.97 → 4.51:1 |
| `--ac` | `#4FBFB2` | `#69C9BE` | 3.97 → 4.51:1 |

`--ac` is also the dark primary button colour; its button text (`--acT`) goes from 8.6 to 9.8:1.

**Control edges, both themes** (Dec 2026 contrast audit, `tests/audit/contrast-audit.mjs`). Secondary buttons
drew their edge with `--e1`'s 1px ring and fields with `--line2`, both about 1.3–2.4:1 against the ground, under
the 3:1 that WCAG 1.4.11 asks of a control's edge; the dark checkbox (drawn by Chrome) was 2.9:1. A new token,
`--ctl`, is the edge of every control: secondary and icon buttons (`.btnq`, `.bs`, the theme switch), fields,
checkboxes and radios (now drawn in `base.css`), selected tabs, the price-size cards and the cookie banner's
buttons. Secondary buttons also sit one step off the card (`--sf2`). Placeholders use `--tx3`.

| Token | Theme | Was | Now | Worst ground |
|---|---|---|---|---|
| `--ctl` (new) | dark | – | `#97A8BA` | 3.63:1 (`--sf2`); 3.12:1 on `--sf2` under `--scan` |
| `--ctl` (new) | light | – | `#668099` | 3.61:1 (`--bg2`); 3.30:1 on `--bg2` under `--scan` |
| `--errRing` | dark | 55% `#D0573F` (1.4–2.1:1) | `#E39687` | 3.78:1 (`--sf2`) |
| `--errRing` | light | 55% `#D0573F` (2.0–2.1:1) | `#D0573F` | 3.61:1 (`--bg2`) |
| `--scan` | dark | teal 14% | teal 10% | `--tx3` on it over `--sf`: 4.28 → 4.58:1 |

Under forced colours (Windows High Contrast) the browser draws checkboxes and radios again (`base.css`), since forced
colours drop the box-shadow edge and the masked tick. Code-digit boxes keep the `--acx` focus outline on top of their
ring, the error ring included.

**Steps animation** (`src/components/v2/Steps.astro`). The board loops the 1-2-3 sequence
forever. It now plays three times (about 31 s) and rests with every step lit (WCAG 2.2.2).

**Scan copy not on the boards**
- A note the scan can't decide on (a Code or HTTP node feeding a scheduled model, or no filter
  before the model) shows as a quiet "Check:" line: what the scan found, then what to check.
- A calm "No cost hotspots" result with such a note adds: "The scan can’t see inside one step, so
  check the note below."
- A failed send (HubSpot down, network, missing config) says "We couldn’t send it just now. Try
  again in a minute." "Check the address and try again." stays for an address HubSpot refuses.

**Plan 3b changes**
- The order dialog has no discount row: the volume discount is gone.
- Screens without a board: the buyer choice in billing ("I’m buying as an individual, not a business"), the consent box
  for starting at once, the "Withdraw from contract" control with its confirm step, and the go-live deadline line on the
  order card.
- Emails not on the Emails board: the order-received email for individuals (consent and withdrawal block), the go-live
  reminder, the never-live close, the withdrawal acknowledgement, and the VAT row and private block in individuals' email 3.
- Admin notices: withdrawal, withdrawal refund due, unmatched failed refund.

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
separate check that the bundle builds (drop it if you prefer). Plan 3 adds no service and no step: the same `check` job
runs the new unit and worker tests (`npm test`), the real-Postgres tests (`npm run test:pg`) and the portal e2e
(`npm run test:e2e:portal`, now about 120 tests). The job's 15-minute timeout is likely too short for all of it; if a run
is cancelled, raise it under `check:`:

```yaml
  check:
    timeout-minutes: 30
```
 The portal specs use `channel: 'chrome'`, which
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
-- class B: remove the links (columns and the orderId/quoteId props) and the two fingerprints; the rows stay as de-identified numbers
update scan_facts    set user_id = null, workflow_id = null, content_hash = null, instance_hash = null where user_id = (select id from users where email = 'person@example.com');
update funnel_events set user_id = null, workflow_id = null, order_id = null, props = props - 'orderId' - 'quoteId' where user_id = (select id from users where email = 'person@example.com')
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
