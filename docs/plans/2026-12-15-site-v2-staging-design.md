# Staging for datonum.com v2 — design

Status: approved by Ros on 15 Dec 2026 (builder check done; its questions answered in this version).

## Intent

The v2 stack (static site in nginx, Hono API, Postgres 17) and `deploy/github-deploy.sh` have never run on real
Docker: the workspace has none, and the deploy script is tested only against a stub `docker`
(`tests/deployment.test.mjs`). Ros's rule is that nothing reaches `main` (which deploys production) until it is ready.
Without staging, the first real run of the images, the migrations and the deploy script would be the production
launch.

Staging is a permanent second copy of the v2 stack on the same Hetzner VPS, behind the same shared Caddy and
Cloudflare, at `staging.datonum.com`. It is deployed **by the production deploy script itself**, so every staging
deploy also exercises the production deploy path (snapshots, image tags, health probe, marker check, pre-migration
dump, rollback). It stays after launch: plans 5 and later go through staging before `main`.

## Goals

- G1. Run the `site-v2` branch on the VPS as `staging.datonum.com`, with its own containers, images, volumes,
  network and secrets, and walk the launch checks on it (scan, sign-in, orders in Stripe test mode, n8n against
  the lab at `n8n-lab.deflateddata.com`, back office, settings Save and settings rebuild, unsubscribe, SSE through Cloudflare).
- G2. Deploy staging with `deploy/github-deploy.sh`, parameterised, so its real Docker calls are proven before launch.
- G3. The first staging deploy rehearses the production first deploy: staging starts with the static website of the
  current `main` commit (no API, no database), then `site-v2` is deployed over it, the same transition production
  will make. A deliberate failed deploy on staging proves the rollback.
- G4. Staging is reachable only by Ros (Cloudflare Access), except the paths machines and mail clients need
  (Decisions).

## Non-goals

- No CI for staging: `.github/` is not edited. Ros (or Claude on Ros's request) runs one command on the VPS.
- No Holded on staging (decided 15 Dec 2026): Holded has no sandbox and the invoice job approves invoices, which
  Verifactu reports. Without `HOLDED_API_KEY` the invoice step answers `unavailable` and the order shows as needing
  attention in the back office. Holded is proven in production by the one small live order already in
  `docs/launch.md` section 6, step 7.
- No change to the n8n guard. `worker/lib/n8nGuard.ts` refuses every `*.datonum.com` host by design, so staging tests
  the n8n connection against the existing lab through a second hostname outside `datonum.com` (Decisions).
- No off-site backup of staging. `scripts/backup-offsite-datonum.sh` (ai_stack_infra) stays pointed at production.
- No blue-green or zero-downtime for staging.
- No GitHub-dispatched rebuild from staging: `GITHUB_DEPLOY_TOKEN` stays empty there; a settings Save on staging is
  followed by running the staging command, which takes the deploy script's settings-rebuild path.

## Anti-goals (a failure even if staging works)

- A1. Anything on staging resolves to, inspects, tags, stops, rebuilds or dumps a production container, image,
  volume or network. In particular: no staging container may carry the DNS name `datonum-website`, `datonum-api` or
  `datonum-db` on any network that production containers or Caddy use.
- A2. Production deploy behaviour changes. With no staging variables set, `github-deploy.sh` must do exactly what it
  does today; all 62 deployment tests pass unchanged.
- A3. Real invoices, real charges, or test data in HubSpot, Umami or LinkedIn.
- A4. Staging indexed by search engines or open to the public (sign-ups would spend the Brevo daily quota of 300,
  which production shares).
- A5. Staging and production sharing a secret (`CODE_PEPPER`, `N8N_KEY_SECRET`, database password, session data).

## Constraints

- Never push to `main`. Repository work goes in a branch off `site-v2`, PR into `site-v2`.
- Do not edit `.github/` or the website `Dockerfile`.
- Secrets exist only on the VPS. Claude never types keys or passwords; Ros creates them.
- Ros's manual steps go into `docs/launch.md` (a new "Staging" section).
- Caddy config lives in `ai_stack_infra` (`stacks/core/caddy/Caddyfile`), PR there.
- VPS resources are tight-ish (Ros wants to cut usage): staging adds one Postgres and one Node process.

## Approaches considered

1. **A separate simple `deploy/staging.sh` with a Compose overlay.** Quick, leaves the production script alone, but
   proves only the app, not the production deploy path, and an overlay keeps the service names, so the staging
   website would get the `datonum-website` alias on `ai_stack_public_proxy` (A1). Rejected.
2. **Parameterise `github-deploy.sh` and deploy staging with it** (chosen by Ros, 15 Dec 2026). Every staging deploy
   exercises the production path, rollback included. Costs a change to a production-critical script, guarded by
   defaults equal to today's values and by tests.
3. **Blue-green like the Deflated Data staging.** More moving parts than one user's staging needs. Rejected.

## Decisions (Ros, 15 Dec 2026)

- Permanent staging.
- Access: Cloudflare Access (Zero Trust is already set up; team `datonum.cloudflareaccess.com`). Reuse the existing
  reusable policy "Donna Auth" (Allow) for `staging.datonum.com`, and Bypass for `staging.datonum.com/api/stripe/webhook`
  (Stripe test webhooks) and `staging.datonum.com/api/settings` (the site build on the VPS fetches settings through
  Cloudflare). Same pattern as the existing `donna` apps.
- n8n on staging (Ros, 15 Dec 2026): the existing n8n lab (`lab-n8n`, today `lab.datonum.com`) gets a second
  hostname outside `datonum.com`; no code change. *Claude's call:* `n8n-lab.deflateddata.com` (deflateddata.com is
  already on this Cloudflare account and Caddy). Proxied through Cloudflare, so its DNS answers are Cloudflare
  addresses and the guard's VPS-address check (`N8N_DENY_IPS`) does not refuse it. Caddy block like `lab.datonum.com`
  (Cloudflare-only, the lab's own login).
- *Claude's call, after the builder check:* a third Bypass for `staging.datonum.com/api/marketing/unsubscribe`, so a
  mail client's one-click `List-Unsubscribe-Post` (sent from Gmail's or Apple's servers, not Ros's browser) reaches the
  API. The URL carries an HMAC token signed with `CODE_PEPPER`; nothing is listed or read through it.
- *Claude's call:* Caddy also verifies the Access JWT (`Cf-Access-Jwt-Assertion`) for staging, as the Paperclip block
  in the Caddyfile does with `jwtauth`, with the Bypass paths exempt. Without it a request routed through another
  Cloudflare zone to the VPS would skip Access (A4). The staging Access app's audience tag goes into the Caddy env.
- No Holded on staging (see Non-goals).
- Approach 2.

## Design

### 1. `docker-compose.staging.yml` (repository root)

A full Compose file, not an overlay, so the service names differ:

| Production service / container | Staging service / container |
| --- | --- |
| `datonum-website` | `datonum-staging-website` |
| `datonum-api` | `datonum-staging-api` |
| `datonum-db` | `datonum-staging-db` |

- Images: `datonum-staging-website`, `datonum-staging-api` (never the production tags, or a staging build would
  overwrite `datonum-website:latest`).
- Volumes: `datonum-staging-db-data`, `datonum-staging-api-data` (pinned with `name:`).
- Internal network: `datonum_staging_internal`. On this network only, the API carries the alias `datonum-api` and the
  database the alias `datonum-db`, so `nginx.conf` (`http://datonum-api:8787`) and a `DATABASE_URL` host of
  `datonum-db` work unchanged. Production containers are not on this network.
- The website joins `ai_stack_public_proxy` with its own service name only.
- `SITE_URL: https://staging.datonum.com`; `MAIL_FROM`, `ADMIN_EMAILS`, `GITHUB_REPO` as production.
- Everything else (read-only root, cap_drop, healthchecks, tmpfs, logging caps, `depends_on`) identical to
  `docker-compose.yml`.
- **Drift test** (in `tests/deployment.test.mjs` or a sibling): both files parsed; after mapping the names above and
  the listed value differences, they are equal. A change to `docker-compose.yml` that is not mirrored fails CI.

### 2. `deploy/github-deploy.sh` parameters

New optional variables, each defaulting to today's literal value:

- `DATONUM_DEPLOY_PREFIX` (default `datonum`): service and container names `${prefix}-website|api|db`, image tags
  `${prefix}-website:latest|rollback-<sha>`, `${prefix}-api:…`. The script keeps assuming container name = service name.
- `DATONUM_DEPLOY_BRANCH` (default `main`): the branch the checkout must be on and is fetched from
  (`git fetch origin <branch>`, `origin/<branch>` must equal the target).
- `COMPOSE_FILE` is honoured as Docker Compose already honours it; the script must not override it, and every
  `docker compose` call (including the `config --no-env-resolution` snapshots) must see the staging file when it is set.
  The snapshot is self-contained, so rollback works the same.
- `DATONUM_DEPLOY_ROOT` and `DATONUM_DEPLOY_STATE` already exist; staging uses `/opt/datonum-staging` and
  `$HOME/.local/state/datonum-staging-deploy`.

Everything the production deploy does (pre-migration `pg_dump`, `--no-recreate` database, API-first-deploy marker,
settings rebuild, pruning, rollback) runs unchanged for staging. Tests: the existing suite passes untouched (A2);
new tests run the stub-docker scenarios with the staging variables and assert that no `docker` call names a
`datonum-website|api|db` container or a `datonum-website|api` image tag.

### 3. `deploy/staging.sh` (run on the VPS as the deploy user)

`deploy/staging.sh deploy [branch]` (branch default `site-v2`) fetches `origin/<branch>`, takes its SHA, exports the
staging variables and runs **the target commit's** deploy script, as production does
(`git show <sha>:deploy/github-deploy.sh | bash -s -- deploy <sha>`; production pipes it over SSH from
`deploy/actions-ssh.sh`). So each staging deploy tests the script that production will run, and the checkout's older
script (at bootstrap: `main`'s, which knows only the production names) never runs. `staging.sh` itself is run from the
target commit too (`git show origin/<branch>:deploy/staging.sh | bash -s -- …`), so it works while the checkout is at
`main`. After launch staging follows whichever branch is passed; plans 5 and later pass their integration branch. `deploy/staging.sh rollback <sha>` does the same for
rollback. It prints the script's `DEPLOY_RESULT`. It is the only staging entry point Ros needs, run on the VPS as the
deploy user (`docs/launch.md` section 7):

```sh
cd /opt/datonum-staging && git fetch -q origin && git show origin/site-v2:deploy/staging.sh | bash -s -- deploy
```

The deploy script refuses a checkout that is not a fast-forward; moving staging to another branch is a documented
manual reset.

### 4. First deploy as a rehearsal (G3)

Staging is bootstrapped the way production stands today: the static website of the current `main` commit running as
`datonum-staging-website`, no API, no database. Then `deploy/staging.sh deploy` deploys `site-v2` over it, which takes
the same path production's first v2 deploy will take (no previous API image, first database, first migration). How
the bootstrap gets a staging Compose file at a commit that has none is the builder's call, under two rules: the
deploy script's clean-checkout check must still pass, and nothing may be left that the next deploy would trust
wrongly. Then one deliberate failing deploy (for example a commit on a throwaway branch whose API fails its health
check, deployed with `DATONUM_DEPLOY_BRANCH` pointing at it) proves the automatic rollback, and staging is reset to
`site-v2`.

### 5. VPS setup (Ros, documented in `docs/launch.md`, section "Staging")

- Clone into `/opt/datonum-staging` (deploy user), `.git/info/exclude` for `.env.api` and `.env.db`.
- `.env` for the build: `PUBLIC_FEATURES=orders,billing,n8n`, `SETTINGS_URL=https://staging.datonum.com/api/settings`
  (after the first v2 staging deploy, as in production), and **no** `PUBLIC_HUBSPOT_*`, `PUBLIC_UMAMI_*` or
  `PUBLIC_LINKEDIN_*` values (A3).
- `.env.api`: new `CODE_PEPPER`, `N8N_KEY_SECRET`; Brevo key as production; Stripe **test** keys and the staging
  webhook secret; Google and Microsoft client values as production; no Holded values; `FEATURES=orders,billing,n8n`;
  `N8N_DENY_IPS` as production; `DATONUM_VAT_ID` as production; empty `GITHUB_DEPLOY_TOKEN`. `TEST_HOOKS` unset.
- `.env.db`: a new password.
- Volume ownership check (uid 1000) as in production.

### 6. Caddy (ai_stack_infra PR)

A `staging.datonum.com` block: `import cloudflare_ips`, `abort @not_cloudflare`, `import security_headers`,
`header X-Robots-Tag "noindex, nofollow"`, `reverse_proxy datonum-staging-website:80`. No go-links, no access log.

### 6b. n8n lab hostname (ai_stack_infra, same PR)

A `n8n-lab.deflateddata.com` block identical to `lab.datonum.com` (Cloudflare IPs only, `reverse_proxy lab-n8n:5678`),
the proxied DNS record in the deflateddata.com zone, and the lab's n8n settings checked so it answers on both hosts
(its API is called by the staging API only; the editor stays on `lab.datonum.com`).

### 7. Cloudflare and providers (Ros, with Claude in the browser where no secret is typed)

- DNS: `staging` proxied A record to the VPS.
- Access: app `staging.datonum.com` with "Donna Auth"; two Bypass apps for the paths above.
- Stripe test mode: a webhook endpoint `https://staging.datonum.com/api/stripe/webhook` with the same events as
  production; the test tax rate for ES 21%.
- Google and Microsoft OAuth: add the staging redirect URIs.

### 8. The staging test pass

A checklist in `docs/launch.md` (staging section) mirroring "After the first deploy" and "Plan 4 launch checks",
minus Holded and the GitHub dispatch, plus: the rollback rehearsal, a settings Save followed by
`deploy/staging.sh deploy` (settings-rebuild path), and the volume, healthcheck and SSE checks. Findings become fixes
on `site-v2` before the merge to `main`.

## Known gaps on staging (Claude's calls)

- **HubSpot forms.** No `PUBLIC_HUBSPOT_*` on staging (A3), so the scan's "email me the link" step and the `/custom`
  request form show their send-failed state there. Both are checked once in production after launch with Ros's own
  address (contact deleted after).
- **CI.** `.github/workflows/website.yml` runs only for `main`, and `.github/` is not edited. The new deployment tests
  (staging parameters, Compose drift) run in the workspace before every PR into `site-v2` is merged, as all suites do now.

## Left to the builder

- How the bootstrap in Design 4 provides the staging Compose file at the `main` commit.
- The exact form of the drift test (parse YAML vs normalised `docker compose config` output).
- How the rollback rehearsal's failing commit is produced and cleaned up.
- Where the shared wrapper logic sits, as long as production's invocation (`bash -s -- deploy <sha>` via
  `deploy/actions-ssh.sh`) is unchanged.
