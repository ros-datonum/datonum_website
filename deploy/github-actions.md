# GitHub Actions deployment

Changes are made, built and committed in the local Datonum repository, then pushed. The
`Website checks and deployment` workflow checks pull requests and `main`, and deploys
verified `main` commits when `DEPLOY_ENABLED=true`. A manual workflow dispatch on `main`
can retry the same commit. No deployment occurs from pull requests or other branches.

Production connections are configured and automatic deployment is enabled. The existing
production Actions SSH access is reused; Cloudflare access is scoped to datonum.com.
For a fresh installation, keep deployment disabled until those connections are ready.
A successful build with a skipped deployment is **not** a live release.

## One-time connections

Use the repository's `production` environment for secrets, with a deployment branch rule
allowing only `main`. Keep environment approval requirements off if fully automatic
deployment is intended. Do not replace an existing protection rule without reviewing it.

| Setting | Location | Purpose |
| --- | --- | --- |
| `DEPLOY_SSH_KEY` | production secret | Existing production Actions key, transferred as GitHub-encrypted ciphertext from ai_stack_infra |
| `DEPLOY_KNOWN_HOSTS` | production secret | Pinned host-key entry captured through the existing successful production Actions connection |
| `CF_API_TOKEN` | production secret | Cloudflare token scoped to datonum.com, Zone Read and Cache Purge only |
| `CF_ZONE_ID` | repository variable | Zone ID for datonum.com; the workflow verifies the returned zone name before a purge |
| `DEPLOY_HOST` | production secret (or repository variable) | Defaults to `5.75.164.13` |
| `DEPLOY_USER` | production secret (or repository variable) | Defaults to `deploy` |
| `DEPLOY_PORT` | repository variable, optional | Defaults to `22` |
| `DEPLOY_ENABLED` | repository variable | Set to `true` only after the above connections are installed |

The existing production Actions SSH key is reused; no new server key installation is
required. The one-time connection run in ai_stack_infra sealed the key and host/user to
this environment's GitHub public key before transfer. Plaintext keys were not downloaded
or logged. Strict host-key checking uses the captured known-hosts entries; this preserves
the existing workflow's trust basis, not a separate out-of-band fingerprint verification.

Store the Cloudflare token directly in the production secret and its zone ID as a
repository variable. Never paste credentials into chat, source files or Actions logs.
RB Home is a Shopify store and has no connection to this server or deployment workflow.

## Server prerequisites

- `/opt/datonum_website` is the existing clean checkout of `ros-datonum/datonum_website`,
  on `main`, with an authenticated read connection to its origin.
- The deploy user can run Git, Docker Compose v2 and `flock`, and can write its own
  `~/.local/state/datonum-website-deploy` directory.
- The existing `datonum-website` container is running with its Compose project label;
  the shared `ai_stack_public_proxy` network and Caddy routing remain managed separately.
- The existing production `.env` is present. It is used only by the server's image build
  and is never uploaded to GitHub or replaced by CI's empty environment.
- `.env.api` and `.env.db` are present and non-empty next to `docker-compose.yml` (created once,
  see `docs/launch.md`, "API and Postgres on the VPS"; they stay on the server and are ignored by
  Git). A deploy stops before changing anything if either is missing, naming the file.
- Docker Compose supports `docker compose config --no-env-resolution`; the rollback snapshots are
  written with it so they never contain secrets. The deploy stops with a clear message if not.
- The SSH host is reachable by the runner. Do not broadly open infrastructure firewall
  rules just to make a failed connection pass; review runner/network placement if needed.

After configuring the connections, enable deployment and run a first observed release:

```sh
gh variable set DEPLOY_ENABLED --body true
gh workflow run website.yml --ref main
gh run list --workflow website.yml
gh run watch RUN_ID --exit-status
```

## What runs

1. Node22 locked dependency install, deployment tests, shell syntax, Astro build and
   Docker build. A temporary container must serve the expected commit and essential routes.
2. One production deployment at a time, without cancelling an activation in progress.
3. Verify Cloudflare's zone identity and strict SSH host identity before production work.
4. On the server, refuse dirty/diverged/wrong-origin checkouts. Fetch and fast-forward to
   the exact tested commit. The pre-existing public/BingSiteAuth.xml may be adopted only
   when it is the sole untracked change and its bytes exactly match the tested Git blob;
   retain a backup outside the checkout and restore it if the merge fails. Older queued runs are skipped if a newer `main` already exists.
5. Preserve the running website image and API image, and the Compose configuration written with
   `config --no-env-resolution` (no secrets). Then, in this order:
   1. Start `datonum-db` with `up -d --no-recreate` (never `down`, `-v` or a recreate) and wait until healthy.
   2. If the database already has its schema, stream a `pg_dump -Fc` into
      `<state>/<commit>/pre-deploy.dump`. A failed dump stops the deploy before any migration.
   3. Build `datonum-api` with `DEPLOY_SHA` (image label `org.opencontainers.image.revision`) and the
      website image with the server's production `.env`. Re-check that `main` is still the target; if
      not, nothing is activated (`DEPLOY_RESULT=superseded`).
   4. Activate the API (it runs its additive migrations at start) and wait until `/api/health` is
      `{"ok":true,"db":true}`; then recreate only `datonum-website` and check its origin version
      marker. No superseded exit happens between the two activations.
6. Purge the Datonum zone's cache and verify the **canonical public** `/deployment.json`
   commit plus `/`, `/custom`, `/privacy`, `/terms`, robots, sitemap and Bing verification. No cache-busting query is
   used to hide stale canonical content.
7. Submit IndexNow only after the website is verified. HTTP202 is pending verification,
   not indexing success. IndexNow failure produces a warning; it does not roll back a
   healthy website.

The public check also requests `/api/health`. By default it accepts a JSON 200 or the JSON 503
`{"error":"unavailable"}`, because CI runs the website container alone. `node deploy/verify-site.mjs
--commit SHA --require-api` demands 200 `{"ok":true,"db":true}`; the workflow does not pass that flag
today (see `docs/launch.md` for the optional workflow change). The deploy script itself already
requires a healthy API on the server before the website is rolled out.

The public marker holds the commit SHA and the settings version the site was built from
(`{"commit":"<sha>","settings":<n>}`, 0 = the built-in defaults). Image labels record the same revision.
`verify-site.mjs --settings <n>` also checks the settings version.

**Settings-only rebuild.** When the website and the API already run the target and the API is healthy, the script
reads the settings version from the API (`GET /api/settings` inside `datonum-api`) and from the site's marker. If they
are equal, the result is `DEPLOY_RESULT=deployed`, as before. If they differ, only the website is rebuilt
(`build --no-cache`), started, and probed for the commit and the API's settings version. The API, the database and
the dumps are not touched. The image that ran just before the rebuild becomes the commit's `previous-image`, and
`settings-rebuild` in its state directory makes a later rollback of that commit restore the website only. A failed build
leaves the running site alone. A failed start or probe restores that image, unless the API has a newer version by then
(a Save during the build) and the site serves exactly that one. A refusal before the build (checkout not at the commit,
no Compose project, a bad snapshot) has already pointed the rollback at the running site, so the workflow's rollback
after it changes nothing. Both fail the run without
`DEPLOY_RESULT=deployed`. If the API's settings version cannot be read, that counts as no change, and one line is logged.
Manual `docker compose up -d --build` still works, but uses marker `local` unless passed
the intended `DEPLOY_SHA` build argument. Such a build is not mistaken for a successful
Actions deployment.

## Failures and rollback

If the API never becomes healthy, the deploy fails and the website is not touched. With a previous
API image, that image is re-tagged and restarted (migrations are additive, so it runs on the new
schema). On the first API deploy there is no previous image: `datonum-api` is stopped, the database
keeps its data, and the site keeps serving pages with `/api/*` answering a JSON 503. Fix the cause
and re-run the workflow for the same commit; it continues where it stopped.

Origin activation failure attempts an immediate rollback of the website and the API. Cache purge/public verification
failure triggers a second SSH rollback attempt followed by another cache purge. Backups
(previous website image, previous API image, Compose snapshots and the pre-deploy dump) are keyed by
target commit. The rollback refuses to overwrite a different/newer release.
The previous images and Compose snapshots must remain available; do not prune rollback images
without a retention policy. Backups are under the deploy user's state directory
(`~/.local/state/datonum-website-deploy/<commit>/`), not Git. The script keeps the state of the last
10 deploys (never the current target's or the running baselines') and the `pre-deploy*.dump` files of the
last 3 deploys (all dumps of each), and deletes any `pre-deploy*.dump` older than 28 days (inside the privacy page's 30-day promise, since `find -mtime +28` keeps files up to about 29 days). That
prune runs only during a deploy, so the deploy user also needs the daily cron line from `docs/launch.md` step 4, which
deletes `pre-deploy*.dump` older than 28 days on its own. To restore the database from a dump, stop `datonum-api` and use `pg_restore` into
`datonum-db` by hand; no script does that automatically.

Manual rollback runs on the VPS (`actions-ssh.sh` needs the Actions runner's key and cannot be used by hand):

```sh
cd /opt/datonum_website && bash deploy/github-deploy.sh rollback <deployed-commit-sha>
# or from a machine that can ssh in: ssh deploy@HOST 'bash -s -- rollback <sha>' < deploy/github-deploy.sh
```

It puts the previous website image and the previous API image back (a first API deploy is stopped
instead). It refuses to touch a different, newer deployment. It never rolls the database back.

Restoring the database from a pre-deploy dump is manual and replaces current data, so do it only when a
migration damaged the data. A retry of the same commit never overwrites the first dump: later ones are
`pre-deploy.<epoch>.dump` next to it. Stop the API, restore, start the API:

```sh
docker stop datonum-api
docker exec -i datonum-db pg_restore -U datonum -d datonum --clean --if-exists < ~/.local/state/datonum-website-deploy/<commit>/pre-deploy.dump
docker start datonum-api
```

The server's Git checkout records the desired source and can remain at the failed commit;
the running image and public version marker determine what is deployed. Rollback never
uses `git reset --hard` or force-push. To repair the source, commit a fix or revert locally,
push, and let Actions deploy it. If SSH or Cloudflare itself is unavailable, automatic
recovery cannot be guaranteed: the job stays failed and its logs identify the failing step.

Existing manual deployments should not run concurrently with Actions. To pause automation,
set `DEPLOY_ENABLED=false`; this does not cancel an activation already in progress.

References: [GitHub deployment workflows](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/control-deployments),
[Cloudflare cache purge API](https://developers.cloudflare.com/api/resources/cache/methods/purge/).
