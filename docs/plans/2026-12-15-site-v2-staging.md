# Staging for datonum.com v2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A permanent `staging.datonum.com` on the production VPS, deployed by the production deploy script with a
staging prefix, so the v2 images, migrations and deploy path run for real before `site-v2` reaches `main`.

**Architecture:** `deploy/github-deploy.sh` gets two optional variables (container/image prefix, branch) whose defaults
are today's literals; a full `docker-compose.staging.yml` with distinct service names runs the stack under the prefix
`datonum-staging`; `deploy/staging.sh` (bootstrap, deploy, switch, rollback) runs the target commit's deploy script on
the VPS. Caddy (ai_stack_infra) serves `staging.datonum.com` behind Cloudflare Access with JWT verification, and a
second hostname for the n8n lab. Ros's steps go into `docs/launch.md`.

**Tech Stack:** bash, Docker Compose, Node 22 `node:test` (`tests/deployment.test.mjs`, `tests/fixtures/fake-docker.cjs`),
js-yaml, Caddy with the `jwtauth` plugin (ai_stack_infra `stacks/core/caddy-image`), Cloudflare Zero Trust Access.

**Spec:** `docs/plans/2026-12-15-site-v2-staging-design.md` (approved 15 Dec 2026).

## Global Constraints

- Work on branch `site-v2-staging` cut from `site-v2`; PR into `site-v2`. Never push to `main` (it deploys production).
- ai_stack_infra work on branch `feat/datonum-staging`; merging its `main` deploys Caddy, so that merge waits for Ros.
- Do not edit `.github/` or the website `Dockerfile`. `Dockerfile.api`, `nginx.conf` and `docker-compose.yml` are not
  changed by this plan.
- With no staging variable set, `deploy/github-deploy.sh` behaves exactly as today: every existing test in
  `tests/deployment.test.mjs` passes **unedited** (only `tests/fixtures/fake-docker.cjs` may change, backwards compatible).
  Production still runs it as `bash -s -- deploy <sha>` from `deploy/actions-ssh.sh`.
- Staging names, exactly: prefix `datonum-staging`; services and containers `datonum-staging-website`,
  `datonum-staging-api`, `datonum-staging-db`; images `datonum-staging-website`, `datonum-staging-api`; volumes
  `datonum-staging-db-data`, `datonum-staging-api-data`; network `datonum_staging_internal`; Compose project
  `datonum-staging`; checkout `/opt/datonum-staging`; state `$HOME/.local/state/datonum-staging-deploy`;
  `SITE_URL: https://staging.datonum.com`; default branch `site-v2`.
- No staging container may carry the name or alias `datonum-website`, `datonum-api` or `datonum-db` on any network
  except `datonum_staging_internal` (API alias `datonum-api`, database alias `datonum-db` there only).
- Secrets never in Git; Claude never types a key or password. Ros's manual steps go into `docs/launch.md`.
- No polling (CLAUDE.md) is unaffected: nothing here runs on a timer.
- Docs in US English, plain; follow the existing `docs/launch.md` style (numbered steps, `sh` blocks).

## Review Focus

1. **Prefix forgotten.** Someone runs the staging Compose file through the deploy script with the default prefix (or a
   staging prefix with the production Compose file): the script would inspect and tag production containers. Expected:
   refused before any `docker` call. Test in Task 1.
2. **Bootstrap at a commit without the staging file.** The deploy script snapshots `docker compose config` before its
   fast-forward merge, while the checkout is still at `main`, where `docker-compose.staging.yml` does not exist.
   Expected: bootstrap places the file as a Git-ignored copy so the snapshot works, `git status` stays empty and the
   merge overwrites the ignored copy. Test in Task 3.
3. **Bootstrap run twice, or after a deploy.** Expected: refused when any `datonum-staging-*` container exists, nothing
   rebuilt. Test in Task 3.
4. **Unsafe branch or prefix values** (spaces, `..`, `;`, leading `-`). Expected: refused before Git or Docker runs.
   Tests in Tasks 1 and 3.
5. **Production Compose changes without the staging file.** Expected: the drift test fails. Test in Task 2.

---

### Task 1: Parameterise `deploy/github-deploy.sh` (prefix, branch) and make the fake Docker prefix-aware

**Files:**
- Modify: `deploy/github-deploy.sh` (lines 9-15 variables; line 161 branch check; lines 190-191 and 389-390 fetch and
  compare; image tag literals at lines 224, 289, 299; messages naming `datonum-api` may use `$api_service`)
- Modify: `tests/fixtures/fake-docker.cjs` (container slots by prefix; project label from world)
- Test: `tests/deployment.test.mjs` (append a `// --- staging parameters ---` section; existing tests untouched)

**Interfaces:**
- Produces: environment contract of `github-deploy.sh`:
  - `DATONUM_DEPLOY_PREFIX` (default `datonum`, must match `^[a-z][a-z0-9-]{0,30}[a-z0-9]$`): `service=${prefix}-website`,
    `api_service=${prefix}-api`, `db_service=${prefix}-db`, `image=${prefix}-website:latest`,
    `api_tag=${prefix}-api:latest`, rollback tags `${prefix}-website:rollback-<sha>`, `${prefix}-api:rollback-<sha>`.
  - `DATONUM_DEPLOY_BRANCH` (default `main`, must match `^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$` and contain no `..`):
    the checkout must be on it; `git fetch origin <branch>`; `origin/<branch>` must equal the target (both checks).
  - Guard: when `COMPOSE_FILE` is set, it must equal `docker-compose.staging.yml` and the prefix must be
    `datonum-staging`; when the prefix is not `datonum`, `COMPOSE_FILE` must be `docker-compose.staging.yml`. Otherwise
    exit 2 with `Staging and production settings are mixed` before any `git` or `docker` call.
  - Unchanged: `DATONUM_DEPLOY_ROOT`, `DATONUM_DEPLOY_STATE`, arguments, `DEPLOY_RESULT=` / `ROLLBACK_RESULT=` lines.
- Produces (fixture): `fake-docker.cjs` reads `st.prefix` (default `'datonum'`) and `st.project` (default
  `'datonum_website'`); container names other than `${prefix}-website|api|db` → FORBIDDEN; it logs
  `# COMPOSE_FILE=<value>` for every `compose` call when the variable is set.

- [ ] **Step 1: Write the failing tests** (append to `tests/deployment.test.mjs`)

  Add a `stagingFixture(opts)` built on `bingFixture` that: names the Git branch `site-v2` instead of `main` (the fake
  `git` updates `refs/remotes/origin/site-v2`), writes world `{prefix:'datonum-staging', project:'datonum-staging',
  tags:{'datonum-staging-website:latest':…,'datonum-staging-api:latest':…}}`, and sets env
  `DATONUM_DEPLOY_PREFIX=datonum-staging`, `DATONUM_DEPLOY_BRANCH=site-v2`, `COMPOSE_FILE=docker-compose.staging.yml`.
  Tests:
  - `staging: a full deploy uses only datonum-staging names and the site-v2 branch` — status 0,
    `DEPLOY_RESULT=deployed`; no logged call matches `/\bdatonum-(website|api|db)\b/` or `datonum_website`; the
    order assertions of the first deploy test hold with `datonum-staging-*` names; rollback tags are
    `datonum-staging-website:rollback-<sha>` and `datonum-staging-api:rollback-<sha>`; every compose call is logged
    with `# COMPOSE_FILE=docker-compose.staging.yml`.
  - `staging: rollback <sha> restores datonum-staging images only` — after a deploy, `run('rollback', target)` prints
    `ROLLBACK_RESULT=restored`, no production name in the log.
  - `staging: the checkout must be on DATONUM_DEPLOY_BRANCH` — checkout on `main`, branch `site-v2` → non-zero,
    stderr `/Server checkout must be on site-v2/`, no docker call.
  - `staging: superseded is judged against origin/<branch>` — the fake `git` moves `origin/site-v2` on the second
    fetch → `DEPLOY_RESULT=superseded`.
  - `deploy: mixed staging and production settings are refused before git or docker` — three cases
    (`COMPOSE_FILE` staging + default prefix; prefix staging + no `COMPOSE_FILE`; `COMPOSE_FILE=other.yml`), each exit 2,
    stderr `/Staging and production settings are mixed/`, empty docker log, `git` stub never called.
  - `deploy: unsafe prefix or branch values are refused` — prefixes `Datonum`, `a b`, `-x`, `x;y`; branches `a..b`,
    `-x`, `a b`, `x;y` → exit 2, no docker or git call.

- [ ] **Step 2: Run them to verify they fail**

  Run: `node --test tests/deployment.test.mjs`
  Expected: the new tests fail (production names in the log, `must be on main`, no refusal); all existing tests pass.

- [ ] **Step 3: Implement** the variables, validation and guard at the top of the script (after the SHA check, before
  `mkdir -p "$state_root"`), replace the literals listed under Files, and update `fake-docker.cjs` (`slot()` by
  `${prefix}-` suffix, `inspect` for `${prefix}-db`, `compose.project` label from `st.project`, the `COMPOSE_FILE` log
  line). Keep the production-name defaults byte-identical in behaviour.

- [ ] **Step 4: Run the whole suite**

  Run: `node --test tests/deployment.test.mjs && bash -n deploy/github-deploy.sh`
  Expected: all tests pass (62 existing + the new ones), `git diff --stat` shows no change to existing test bodies.

- [ ] **Step 5: Commit**

  ```bash
  git add deploy/github-deploy.sh tests/fixtures/fake-docker.cjs tests/deployment.test.mjs
  git commit -m "deploy: optional staging prefix and branch for github-deploy.sh"
  ```

### Task 2: `docker-compose.staging.yml` and the drift test

**Files:**
- Create: `docker-compose.staging.yml`
- Modify: `package.json` / `package-lock.json` (devDependency `js-yaml`, the version already in the lockfile)
- Test: `tests/deployment.test.mjs` (new `// --- staging compose ---` section)

**Interfaces:**
- Consumes: the names in Global Constraints.
- Produces: `docker-compose.staging.yml` with services `datonum-staging-website`, `datonum-staging-api`,
  `datonum-staging-db`, used by Task 3 (`COMPOSE_FILE`) and Task 5 (Caddy upstream `datonum-staging-website:80`).

- [ ] **Step 1: Write the failing tests**
  - `staging compose: equals production after the name mapping` — load both with js-yaml; normalise the staging
    document: rename services, `container_name`, `image`, volume keys and `name:`, `depends_on` keys, network keys and
    `name:` back to the production names; turn every service's `networks` mapping into a sorted list of network names
    (dropping `aliases`); set the API's `SITE_URL` back to `https://datonum.com`. `assert.deepEqual` with the production
    document (also normalised to sorted network lists). Comments are ignored by the parser.
  - `staging compose: names, aliases and isolation` — each service's `container_name` equals its key; images
    `datonum-staging-website` and `datonum-staging-api`; volume names `datonum-staging-db-data`,
    `datonum-staging-api-data`; network `datonum_staging_internal` (not external, not `internal: true`);
    `ai_stack_public_proxy` external and joined by the website only, with no `aliases`; the API has exactly the alias
    `datonum-api` and the database exactly `datonum-db`, both on `datonum_staging_internal` only; the website has no
    alias; `SITE_URL` is `https://staging.datonum.com`; no `ports`; the string `datonum_internal` and the volume names
    `datonum-db-data` / `datonum-api-data` do not occur.
  - `staging compose: a production change that is not mirrored fails the drift check` — apply the normaliser to a copy
    of the staging document with one changed value (for example the API `tmpfs` size) and assert `deepEqual` throws.

- [ ] **Step 2: Run to verify failure**

  Run: `node --test tests/deployment.test.mjs`
  Expected: FAIL (file missing).

- [ ] **Step 3: Create `docker-compose.staging.yml`**: a copy of `docker-compose.yml` with the mapping applied, a header
  comment pointing at the design doc and saying "mirror every change to docker-compose.yml here; the drift test checks
  it", the API and database `networks` written as mappings with the aliases above.

- [ ] **Step 4: Run tests**

  Run: `node --test tests/deployment.test.mjs && npm test`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add docker-compose.staging.yml package.json package-lock.json tests/deployment.test.mjs
  git commit -m "deploy: staging Compose file with a drift check against production"
  ```

### Task 3: `deploy/staging.sh`

**Files:**
- Create: `deploy/staging.sh` (mode 755)
- Test: `tests/deployment.test.mjs` (new `// --- staging.sh ---` section; reuse the fake Git/Docker approach)

**Interfaces:**
- Consumes: Task 1's environment contract; Task 2's file name.
- Produces: the command Ros runs on the VPS (as the deploy user), always from the target commit:

  ```sh
  cd /opt/datonum-staging && git fetch -q origin && git show origin/site-v2:deploy/staging.sh | bash -s -- <command>
  ```

  Commands:
  - `bootstrap` — once, on a fresh checkout. Requires: `DATONUM_STAGING_ROOT` (default `/opt/datonum-staging`) is a
    clean checkout of the expected origin (same origin check as the deploy script), on branch `site-v2` whose HEAD
    equals `origin/main`; `.env`, `.env.api`, `.env.db` exist and are non-empty; no container named
    `datonum-staging-website|api|db` exists. Then: `git show origin/site-v2:docker-compose.staging.yml >
    docker-compose.staging.yml`, append `/docker-compose.staging.yml` to `.git/info/exclude` (once), check
    `git status --porcelain --untracked-files=all` is empty, run
    `docker compose --project-name datonum-staging -f docker-compose.staging.yml build --build-arg DEPLOY_SHA=<HEAD> datonum-staging-website`
    and `… up -d --no-deps --no-build datonum-staging-website`, then wait (up to 30 s) for
    `docker exec datonum-staging-website wget -qO- http://127.0.0.1/` to succeed. Prints `BOOTSTRAP_RESULT=ok`.
  - `deploy [branch]` — branch default `site-v2`, validated as in Task 1. `git fetch origin <branch>`,
    `sha=$(git rev-parse origin/<branch>)`, exports `DATONUM_DEPLOY_ROOT`, `DATONUM_DEPLOY_STATE`
    (`$HOME/.local/state/datonum-staging-deploy`), `DATONUM_DEPLOY_PREFIX=datonum-staging`,
    `DATONUM_DEPLOY_BRANCH=<branch>`, `COMPOSE_FILE=docker-compose.staging.yml`, then
    `git show <sha>:deploy/github-deploy.sh | bash -s -- deploy <sha>` and exits with its status.
  - `rollback <sha> [branch]` — same exports, runs `<sha>`'s deploy script with `rollback <sha>`.
  - `switch <branch> [--reset]` — clean checkout required. If `origin/<branch>` descends from HEAD:
    `git checkout -B <branch> HEAD`. Otherwise refused unless `--reset`, which runs
    `git checkout -B <branch> origin/<branch>` and prints that the next deploy replaces what runs. Never touches Docker.
  - Anything else: usage on stderr, exit 2. `set -Eeuo pipefail`, `umask 077`.

- [ ] **Step 1: Write the failing tests**
  - `staging.sh deploy runs the target commit's deploy script with the staging environment` — fixture repo whose
    `origin/site-v2` commit contains a stub `deploy/github-deploy.sh` that prints its arguments and the five variables;
    assert the output shows `deploy <sha>` and the exact values above, and that the checkout's own (different) copy of
    the script was not the one run.
  - `staging.sh bootstrap places an ignored compose copy, builds and starts only the staging website` — fake Docker
    log has exactly the build and up calls above (project `datonum-staging`, `-f docker-compose.staging.yml`), then the
    exec probe; `git status --porcelain` empty; `.git/info/exclude` holds the line once after two runs of the
    preparation code; a later `git merge --ff-only origin/site-v2` (which adds the tracked file) succeeds.
  - `staging.sh bootstrap refuses when a staging container exists, when HEAD is not origin/main, when the checkout is
    dirty, or when an env file is missing` — each non-zero, no `compose` call.
  - `staging.sh switch` — fast-forwardable branch switches without `--reset`; diverged branch refused without it and
    reset with it; no docker call in any case.
  - `staging.sh rejects unsafe branch names and unknown commands` — exit 2.
  - `all deploy scripts pass bash -n` (existing test) also covers `deploy/staging.sh` (extend its file list).

- [ ] **Step 2: Run to verify failure**

  Run: `node --test tests/deployment.test.mjs`
  Expected: FAIL (script missing).

- [ ] **Step 3: Implement `deploy/staging.sh`** to the contract above. `DATONUM_STAGING_ROOT` and the state path may be
  overridden by the environment for tests.

- [ ] **Step 4: Run tests**

  Run: `node --test tests/deployment.test.mjs && bash -n deploy/staging.sh`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add deploy/staging.sh tests/deployment.test.mjs
  git commit -m "deploy: staging.sh (bootstrap, deploy, switch, rollback) running the target commit's deploy script"
  ```

### Task 4: Docs — `docs/launch.md` "Staging" section, CLAUDE.md, deploy README

**Files:**
- Modify: `docs/launch.md` (new top-level section `## 7. Staging (staging.datonum.com)` before "Changes from the boards")
- Modify: `CLAUDE.md` (Stack paragraph: one sentence on staging and the drift rule)
- Modify: `deploy/README.md` (a short "Staging" paragraph pointing at launch.md section 7)

**Interfaces:**
- Consumes: Tasks 1-3 commands and names; Task 5 hostnames and env names.

- [ ] **Step 1: Write the section**, with these subsections and exact content:
  1. *What it is* — two sentences from the design (permanent, deployed by the production script, follows a branch).
  2. *One-time setup on Cloudflare* — DNS: proxied A record `staging` (datonum.com zone) and `n8n-lab`
     (deflateddata.com zone) to the VPS. Access: application `staging.datonum.com` with the reusable policy
     "Donna Auth"; three Bypass applications for `staging.datonum.com/api/stripe/webhook`,
     `staging.datonum.com/api/settings` and `staging.datonum.com/api/marketing/unsubscribe` (reusable policy
     "OAuth" is a Bypass/Everyone policy; reuse it or create one the same way). Copy the staging application's
     Audience tag into `STAGING_CF_ACCESS_AUD` in `/opt/ai_stack_infra/stacks/core/.env` **before** the ai_stack_infra
     PR is merged.
  3. *Providers* — Stripe test mode: webhook endpoint `https://staging.datonum.com/api/stripe/webhook` with the same
     events as production (section 6), the ES 21% test tax rate; Google and Microsoft: add
     `https://staging.datonum.com/api/auth/google/callback` and `…/microsoft/callback` (use the exact callback paths
     from `worker/routes` — the implementer reads them there) as redirect URIs.
  4. *VPS setup* — clone into `/opt/datonum-staging` as the deploy user, `git checkout -b site-v2 origin/main`,
     `.git/info/exclude` for `.env.api` and `.env.db`; `.env` with `PUBLIC_FEATURES=orders,billing,n8n` and no
     HubSpot, Umami or LinkedIn values (`SETTINGS_URL` added after the first v2 deploy); `.env.api` value list from
     design §5 (new `CODE_PEPPER` and `N8N_KEY_SECRET` with the same commands as section 4, Stripe test keys, no Holded,
     empty `GITHUB_DEPLOY_TOKEN`, `TEST_HOOKS` absent); `.env.db` with a new password; all three in the password
     manager under "staging".
  5. *Bootstrap and first deploy (the rehearsal)* — the `bootstrap` command, then `deploy`, then the checks from
     section 4 "After the first deploy" with staging names (health, `docker compose -p datonum-staging -f docker-compose.staging.yml ps`, volume
     uid 1000 on `datonum-staging-api-data`), then add `SETTINGS_URL=https://staging.datonum.com/api/settings` to the
     staging `.env`.
  6. *Rollback rehearsal* — (a) a throwaway branch `staging-rollback-test` off `site-v2` with one commit that makes
     `/api/health` answer `ok:false`; `switch staging-rollback-test`, `deploy staging-rollback-test` → expect a failed
     deploy with `API rollout failed` and the previous API image healthy again; (b) an empty commit on the same branch,
     `deploy staging-rollback-test` (succeeds), then `rollback <that sha> staging-rollback-test` →
     `ROLLBACK_RESULT=restored`; (c) `switch site-v2 --reset`, `deploy`, delete the throwaway branch.
  7. *Test pass* — checklist: scan with the email code; Google and Microsoft sign-in; order in Stripe test mode up to
     payment (the invoice step shows "needs attention": no Holded, expected); n8n connection to
     `https://n8n-lab.deflateddata.com` with a lab API key and one input picked from an execution; back office (orders,
     scans and leads, clients, settings); a settings Save, then `deploy` → log line `Settings changed (...)` and the new
     version on the site; marketing consent, lead email, one-click unsubscribe from a real mailbox; `/api/stream`
     through Cloudflare for 5 minutes. Known gaps: HubSpot forms ("email me the link", `/custom`) and Holded, both
     checked in production (sections 4 and 6).
  8. *Routine use* — the one-line deploy command; `switch` for another branch; staging is not backed up.
- [ ] **Step 2: Check** `npm run prelaunch` still lists only its two known items (the docs add no bracketed
  placeholder), and every command in the section matches Task 3's contract.
- [ ] **Step 3: Commit**

  ```bash
  git add docs/launch.md CLAUDE.md deploy/README.md
  git commit -m "docs(launch): staging setup, rehearsal and test pass"
  ```

### Task 5: ai_stack_infra — Caddy blocks and env (branch `feat/datonum-staging`)

**Files (repo `/home/claude/ai_stack_infra`):**
- Modify: `stacks/core/caddy/Caddyfile`
- Modify: `stacks/core/compose.yml` (caddy `environment`)
- Modify: `stacks/core/.env.example`
- Modify: `stacks/core/README.md` or `host/README.md`, whichever documents the Caddy sites (one paragraph)

**Interfaces:**
- Consumes: upstream `datonum-staging-website:80` (Task 2); `lab-n8n:5678` (existing).
- Produces: env names `DATONUM_STAGING_DOMAIN` (default `staging.datonum.com`), `N8N_LAB_ALT_DOMAIN` (default
  `n8n-lab.deflateddata.com`), `STAGING_CF_ACCESS_AUD` (compose default `__staging_cf_access_aud_not_set__`, so an
  unset value fails closed: every non-bypass request is refused, Caddy still starts and production is unaffected).

- [ ] **Step 1: Add the staging block** `{$DATONUM_STAGING_DOMAIN:staging.datonum.com}`: `import cloudflare_ips`,
  `encode zstd gzip`, `import security_headers`, `header X-Robots-Tag "noindex, nofollow"`, a matcher
  `@staging_bypass` for `path /api/stripe/webhook /api/settings /api/marketing/unsubscribe`, and a `route` that
  first `abort @not_cloudflare`, then `reverse_proxy @staging_bypass datonum-staging-website:80`, then `jwtauth`
  exactly as the Paperclip block but with `audience_whitelist {$STAGING_CF_ACCESS_AUD:__staging_cf_access_aud_not_set__}`,
  then `reverse_proxy datonum-staging-website:80`. No `log`, no go-links. Comment: why JWT plus Access, and that the
  bypass paths match the Access Bypass applications.
- [ ] **Step 2: Add the lab block** `{$N8N_LAB_ALT_DOMAIN:n8n-lab.deflateddata.com}` identical to the
  `lab.datonum.com` block (Cloudflare-only, `reverse_proxy lab-n8n:5678`), with a comment: second hostname so the
  Datonum API's n8n guard (which refuses `*.datonum.com`) can reach the lab from staging.
- [ ] **Step 3: Env plumbing** — the three variables in the caddy service's `environment` in `compose.yml` with the
  defaults above (no `:?`), and in `.env.example` with a comment each (where the Audience tag comes from).
- [ ] **Step 4: Validate** — if a `caddy` binary or the repo's caddy image build is available, run
  `caddy validate --config stacks/core/caddy/Caddyfile --adapter caddyfile` with the env defaults; otherwise run the
  repository's existing checks (`bash -n scripts/*.sh`, any test script in the repo) and state in the PR that the
  Caddyfile was validated only by review. Check that no existing site block changed (`git diff` touches only additions
  in the Caddyfile).
- [ ] **Step 5: Commit, push, open the PR** into `main` titled "Add staging.datonum.com and a second n8n lab hostname".
  Do **not** merge: merging deploys Caddy; the controller asks Ros after `STAGING_CF_ACCESS_AUD` is in the VPS env.

  ```bash
  git add stacks/core/caddy/Caddyfile stacks/core/compose.yml stacks/core/.env.example stacks/core/README.md
  git commit -m "caddy: staging.datonum.com behind Access (JWT checked) and n8n-lab.deflateddata.com"
  ```

### Task 6: Ops — bring staging up (controller with Ros; not a subagent task)

**Interfaces:**
- Consumes: Tasks 1-5 merged into `site-v2` (PR) and the ai_stack_infra PR open.

- [ ] **Step 1:** Cloudflare (built-in browser, Claude clicks, Ros approves): DNS records, Access application and the
  three Bypass applications; Ros copies the Audience tag into `stacks/core/.env` on the VPS (launch.md §7.1).
- [ ] **Step 2:** Ros confirms; merge ai_stack_infra PR #62 (Caddy deploys; launch.md §7.1, step 5). Check
  `curl -sI https://staging.datonum.com` redirects to `datonum.cloudflareaccess.com`, and the Bypass path
  `/api/settings` reaches Caddy (502 before the stack exists is the expected answer).
- [ ] **Step 3:** Ros: providers (Stripe test webhook, OAuth redirect URIs) and the VPS setup (launch.md §7.2 and §7.3).
- [ ] **Step 4:** Ros runs `bootstrap`, then `deploy` (launch.md §7.4); Claude reads the output with him. Expected
  `DEPLOY_RESULT=deployed`; `https://staging.datonum.com/api/health` (after Access) `{"ok":true,"db":true}`.
- [ ] **Step 5:** Rollback rehearsal (launch.md §7.5) and the test pass (§7.6). Each failure becomes a fix on
  `site-v2` (new branch, PR, staging deploy) before the merge to `main`.
- [ ] **Step 6:** Record the results in `docs/launch.md` (dated line under §7) and update the project doc
  `claude/site-v2-plan-4-rulings.md` successor (a new `claude/site-v2-staging-notes.md`).
