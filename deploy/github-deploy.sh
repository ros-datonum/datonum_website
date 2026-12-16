#!/usr/bin/env bash
# Runs on the VPS through stdin. No personal SSH key or Cloudflare token reaches this script.
set -Eeuo pipefail
umask 077
operation=${1:?Expected deploy or rollback}
target=${2:?Expected commit SHA}
[[ "$operation" = deploy || "$operation" = rollback ]] || exit 2
[[ "$target" =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid commit SHA' >&2; exit 2; }
production_root=/opt/datonum_website
production_state_root=$HOME/.local/state/datonum-website-deploy
root=${DATONUM_DEPLOY_ROOT:-$production_root}
state_root=${DATONUM_DEPLOY_STATE:-$production_state_root}
# Staging (deploy/staging.sh) runs this same script with its own names; production sets none of these.
# Set but empty counts as a value, and is refused.
prefix=${DATONUM_DEPLOY_PREFIX-datonum}
branch=${DATONUM_DEPLOY_BRANCH-main}
prefix_re='^[a-z][a-z0-9-]{0,30}[a-z0-9]$'
branch_re='^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$'
[[ "$prefix" =~ $prefix_re ]] || { echo 'Invalid DATONUM_DEPLOY_PREFIX' >&2; exit 2; }
[[ "$branch" =~ $branch_re && "$branch" != *..* ]] || { echo 'Invalid DATONUM_DEPLOY_BRANCH' >&2; exit 2; }
# Production and staging must not share anything. Docker Compose reads COMPOSE_FILE itself: it belongs to staging only, and
# staging always sets it. Production names build only main. Staging has its own checkout and its own state root (and so
# its own lock and pruning), compared after resolving symlinks and trailing slashes.
mixed() { echo 'Staging and production settings are mixed' >&2; exit 2; }
if [[ -n "${COMPOSE_FILE+set}" ]]; then
  [[ "$COMPOSE_FILE" == docker-compose.staging.yml && "$prefix" == datonum-staging ]] || mixed
elif [[ "$prefix" != datonum ]]; then
  mixed
fi
if [[ "$prefix" == datonum ]]; then
  [[ "$branch" == main ]] || mixed
else
  [[ -n "${DATONUM_DEPLOY_ROOT:-}" && -n "${DATONUM_DEPLOY_STATE:-}" ]] || mixed
  [[ $(realpath -m -- "$root") != "$(realpath -m -- "$production_root")" ]] || mixed
  [[ $(realpath -m -- "$state_root") != "$(realpath -m -- "$production_state_root")" ]] || mixed
fi
service=$prefix-website
image=$prefix-website:latest
api_service=$prefix-api
api_tag=$prefix-api:latest
db_service=$prefix-db
# The same check the API's own Compose healthcheck makes, but it must report {"ok":true,"db":true}.
api_health_js="fetch('http://127.0.0.1:8787/api/health').then(r=>r.json()).then(j=>process.exit(j&&j.ok===true&&j.db===true?0:1),()=>process.exit(1))"
# Prints the settings version GET /api/settings answers (a whole number >= 0); any other answer exits 1.
api_settings_js="fetch('http://127.0.0.1:8787/api/settings',{signal:AbortSignal.timeout(10000)}).then(r=>r.ok?r.json():Promise.reject(r.status)).then(j=>{const v=j&&j.version;if(!Number.isSafeInteger(v)||v<0)process.exit(1);console.log(v)},()=>process.exit(1))"
mkdir -p "$state_root"
exec 9>"$state_root/lock"
flock -w 60 9 || { echo 'Another deployment holds the lock' >&2; exit 1; }
state="$state_root/$target"
cd "$root"

container_image() { docker inspect --format '{{.Image}}' "$service"; }
container_revision() { docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$service" 2>/dev/null || true; }
site_marker() { docker exec "$service" wget -qO- http://127.0.0.1/deployment.json 2>/dev/null || true; }
# marker_matches <commit> [settings]: the website serves deployment.json for that commit (and that settings version, when given), now.
marker_matches() {
  local expected=$1 settings=${2:-} current
  current=$(site_marker)
  [[ "$current" == *"\"commit\":\"$expected\""* ]] && { [[ -z "$settings" ]] || [[ "$current" =~ \"settings\":$settings[,}] ]]; }
}
# probe <commit> [settings]: marker_matches, retried for about 40 s.
probe() {
  local expected=$1 settings=${2:-}
  for _ in {1..20}; do
    if marker_matches "$expected" "$settings"; then return 0; fi
    sleep 2
  done
  echo "Origin did not serve expected commit $expected${settings:+ with settings $settings}" >&2
  return 1
}
# The settings version in the website's marker: 0 for a marker from before settings existed, empty when it cannot be read.
site_settings_version() {
  local marker
  marker=$(site_marker)
  if [[ "$marker" =~ \"settings\":([0-9]+)[,}] ]]; then echo "${BASH_REMATCH[1]}"
  elif [[ "$marker" == *'"commit":"'* ]]; then echo 0
  fi
}
# The settings version the API serves now, empty when it cannot be read (API down, bad JSON).
api_settings_version() {
  local version
  version=$(docker exec "$api_service" node -e "$api_settings_js" 2>/dev/null) || return 0
  if [[ "$version" =~ ^[0-9]+$ ]]; then echo "$version"; fi
}
api_container_image() { docker inspect --format '{{.Image}}' "$api_service" 2>/dev/null || true; }
api_revision() { docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$api_service" 2>/dev/null || true; }
api_healthy() { docker exec "$api_service" node -e "$api_health_js" >/dev/null 2>&1; }
wait_api_healthy() {
  for _ in {1..40}; do
    if api_healthy; then return 0; fi
    sleep 3
  done
  echo 'The API did not answer /api/health with {"ok":true,"db":true}' >&2
  return 1
}
wait_db_healthy() {
  for _ in {1..60}; do
    if [[ $(docker inspect --format '{{.State.Health.Status}}' "$db_service" 2>/dev/null || true) == healthy ]]; then return 0; fi
    sleep 3
  done
  echo "$db_service did not become healthy" >&2
  return 1
}
# Puts the API image recorded before this deploy back. Migrations are additive, so it runs on the newer schema.
restore_api_previous() {
  local previous_api
  previous_api=$(cat "$state/previous-api-image")
  docker image inspect "$previous_api" >/dev/null || { echo 'Previous API image is no longer available' >&2; return 1; }
  docker tag "$previous_api" "$api_tag"
  docker compose --project-name "$project" -f "$state/compose.api.yaml" up -d --no-deps --no-build "$api_service" || return 1
  [[ $(api_container_image) == "$previous_api" ]] || { echo 'API rollback image mismatch' >&2; return 1; }
  wait_api_healthy
}
rollback() {
  local have_web=false have_api=false web_action=none api_action=none current previous previous_api restored=false
  [[ -s "$state/previous-image" && -s "$state/compose.yaml" ]] && have_web=true
  # After a settings-only rebuild previous-image is this commit's pre-settings site, which belongs with the API that runs
  # now: the rollback then restores the website only.
  [[ ! -e "$state/settings-rebuild" && -s "$state/compose.api.yaml" && ( -s "$state/previous-api-image" || -e "$state/api-first-deploy" ) ]] && have_api=true
  if [[ "$have_web" = false && "$have_api" = false ]]; then
    echo 'No activation backup for this commit; nothing to roll back.'
    return 0
  fi
  project=$(cat "$state/project")
  # Decide for both services before changing either, so a refusal leaves everything as it is.
  if [[ "$have_web" = true ]]; then
    previous=$(cat "$state/previous-image")
    current=$(container_revision)
    if [[ "$current" = "$target" ]]; then
      web_action=restore
    elif [[ $(container_image) == "$previous" ]]; then
      web_action=retag
    else
      echo 'A different deployment is running; refusing to roll it back.' >&2
      return 1
    fi
  fi
  if [[ "$have_api" = true ]]; then
    if [[ -s "$state/previous-api-image" ]]; then previous_api=$(cat "$state/previous-api-image"); else previous_api=; fi
    if [[ $(api_revision) = "$target" ]]; then
      api_action=restore
    elif [[ -n "$previous_api" && $(api_container_image) == "$previous_api" ]]; then
      api_action=retag
    elif [[ -z "$previous_api" && -z $(api_container_image) ]]; then
      api_action=none
    else
      echo 'A different API deployment is running; refusing to roll it back.' >&2
      return 1
    fi
  fi
  if [[ "$web_action" = retag ]]; then
    docker tag "$previous" "$image"
    echo 'Previous image is already running.'
  elif [[ "$web_action" = restore ]]; then
    docker image inspect "$previous" >/dev/null || return 1
    docker tag "$previous" "$image"
    docker compose --project-name "$project" -f "$state/compose.yaml" up -d --no-deps --no-build "$service" || return 1
    [[ $(container_image) == "$previous" ]] || { echo 'Rollback image mismatch' >&2; return 1; }
    local ok=false
    for _ in {1..15}; do
      if docker exec "$service" wget -q -O /dev/null http://127.0.0.1/; then ok=true; break; fi
      sleep 2
    done
    [[ "$ok" = true ]] || { echo 'Rollback image did not become healthy' >&2; return 1; }
    restored=true
  fi
  if [[ "$api_action" = retag ]]; then
    docker tag "$previous_api" "$api_tag"
    echo 'Previous API image is already running.'
  elif [[ "$api_action" = restore ]]; then
    if [[ -n "$previous_api" ]]; then
      restore_api_previous || { echo 'API rollback failed' >&2; return 1; }
    else
      # First API deploy: there is no older API image, so stop it. The database and its data stay.
      docker compose --project-name "$project" -f "$state/compose.api.yaml" stop "$api_service" || return 1
    fi
    restored=true
  fi
  if [[ "$restored" = true ]]; then
    printf 'rolled_back\n' > "$state/status"
    echo 'ROLLBACK_RESULT=restored'
  fi
  return 0
}

if [[ "$operation" = rollback ]]; then rollback; exit; fi
[[ $(git branch --show-current) == "$branch" ]] || { echo "Server checkout must be on $branch" >&2; exit 1; }
# Only the existing public Bing verification can be adopted, after exact blob comparison.
checkout_status=$(git status --porcelain --untracked-files=all)
adopt_bing=false
case "$checkout_status" in
  '') ;;
  '?? public/BingSiteAuth.xml') adopt_bing=true ;;
  *) echo 'Server checkout has local changes; refusing to overwrite' >&2; exit 1 ;;
esac
origin=$(git remote get-url origin)
case "$origin" in
  git@github.com:ros-datonum/datonum_website.git|https://github.com/ros-datonum/datonum_website.git) ;;
  *) echo 'Unexpected repository origin' >&2; exit 1 ;;
esac
[[ -s .env ]] || { echo 'Missing production .env; preserve the existing build configuration' >&2; exit 1; }
# The API and the database read their secrets from these files on the server. Only the names are checked, never the contents.
for secret_file in .env.api .env.db; do
  [[ -s "$secret_file" ]] || { echo "Missing or empty $secret_file in $root; create it as described in docs/launch.md before deploying" >&2; exit 1; }
done
# The rollback snapshot must not carry secrets, so it is written without resolving env_file contents.
compose_config_help=$(docker compose config --help 2>&1 || true)
[[ "$compose_config_help" == *--no-env-resolution* ]] || {
  echo 'This Docker Compose has no "config --no-env-resolution"; upgrade Docker Compose. Refusing to write a rollback snapshot that would contain secrets.' >&2
  exit 1
}
# A snapshot that Compose cannot read back is no rollback: stop before any container or the checkout changes. (The API snapshot
# needs the target's compose file, so it is checked right after it is written, still before the database or any image is touched.)
validate_snapshot() {
  docker compose --project-name "$project" -f "$1" config -q || { rm -f "$1"; echo "The rollback snapshot $1 is not a valid Compose file; nothing was changed." >&2; exit 1; }
}
# The images copy the checkout's file modes, and the API runs as the node user, so every tracked file must be readable by
# all and every directory holding one traversable. The checkout is updated under umask 022; this also repairs files that an
# earlier update under this script's umask 077 left 600. Only tracked regular files and their directories change: symlinks
# are never followed, and untracked files (.env, .env.api, .env.db) keep their modes.
make_checkout_readable() {
  local entry dir
  local -a files=() entries=()
  local -A dirs=()
  mapfile -d '' entries < <(git ls-files -z)
  for entry in "${entries[@]}"; do
    [[ -f "$entry" && ! -L "$entry" ]] || continue
    files+=("$entry")
    dir=$entry
    while [[ "$dir" == */* ]]; do dir=${dir%/*}; dirs[$dir]=1; done
  done
  (( ${#files[@]} > 0 )) || { echo 'Could not list the tracked files of the checkout' >&2; exit 1; }
  for dir in "${!dirs[@]}"; do
    [[ -d "$dir" && ! -L "$dir" ]] || continue
    files+=("$dir")
  done
  printf '%s\0' "${files[@]}" | xargs -0 chmod a+rX --
}
git fetch origin "$branch"
if [[ $(git rev-parse "origin/$branch") != "$target" ]]; then
  echo 'DEPLOY_RESULT=superseded'
  exit 0
fi
git merge-base --is-ancestor HEAD "$target" || { echo 'Server branch diverged; refusing non-fast-forward deployment' >&2; exit 1; }
if [[ "$adopt_bing" = true ]]; then
  [[ -f public/BingSiteAuth.xml && ! -L public/BingSiteAuth.xml ]] || { echo 'Bing verification is not a regular file' >&2; exit 1; }
  expected_bing=$(git rev-parse "$target:public/BingSiteAuth.xml")
  [[ $(git hash-object public/BingSiteAuth.xml) == "$expected_bing" ]] || { echo 'Server Bing verification differs from the tested commit; refusing to overwrite' >&2; exit 1; }
fi
# The commit is live but the settings saved in the back office are newer than the site's: rebuild the website only
# (--no-cache, so the build fetches the settings again). The API, the database and the dumps are not touched. W10: the
# image running just before the rebuild becomes this commit's previous-image, so a rollback restores the pre-settings site.
settings_rebuild() {
  local version=$1 snapshot newer
  # First, before anything can refuse: point this commit's rollback at the website that runs now and make it website-only.
  # The workflow runs `rollback <sha>` after any failed deploy step, and without this a refused rebuild would find the
  # first deploy's backups and put the previous commit's website and API back. The existing compose.yaml snapshot can
  # restore it.
  mkdir -p "$state"
  previous=$(container_image)
  printf '%s\n' "$previous" > "$state/previous-image"
  : > "$state/settings-rebuild"
  echo "Settings changed (site ${2:-unknown}, API $version); rebuilding the website only."
  [[ $(git rev-parse HEAD) == "$target" ]] || { echo 'The checkout is not at the deployed commit; refusing a settings rebuild' >&2; exit 1; }
  # The rebuild builds from the checkout too.
  make_checkout_readable
  project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$service")
  [[ "$project" =~ ^[a-zA-Z0-9_-]+$ ]] || { echo 'Existing Compose project could not be identified' >&2; exit 1; }
  snapshot="$state/compose.yaml.next"
  docker compose --project-name "$project" config --no-env-resolution > "$snapshot"
  validate_snapshot "$snapshot"
  mv "$snapshot" "$state/compose.yaml"
  printf '%s\n' "$project" > "$state/project"
  docker tag "$previous" "$prefix-website:rollback-$target"
  printf 'building\n' > "$state/status"
  if ! docker compose --project-name "$project" build --no-cache --build-arg "DEPLOY_SHA=$target" "$service"; then
    echo 'The settings rebuild failed; the running website was not changed.' >&2
    exit 1
  fi
  printf 'activating\n' > "$state/status"
  if ! docker compose --project-name "$project" up -d --no-deps --no-build "$service"; then
    echo 'The rebuilt website did not start; restoring the previous image.' >&2
    rollback || echo 'Automatic rollback failed; inspect the running container before retrying.' >&2
    exit 1
  fi
  if ! probe "$target" "$version"; then
    # A Save during the build: the build fetched a newer version than the one this run started for. Accept it once.
    newer=$(api_settings_version)
    if [[ -n "$newer" ]] && (( newer > version )) && marker_matches "$target" "$newer"; then
      echo "Settings were saved again during the rebuild; the website serves the newer settings $newer."
    else
      echo "The rebuilt website does not serve settings $version (is SETTINGS_URL set in the VPS .env?); restoring the previous image." >&2
      rollback || echo 'Automatic rollback failed; inspect the running container before retrying.' >&2
      exit 1
    fi
  fi
  printf 'origin_verified\n' > "$state/status"
  echo 'DEPLOY_RESULT=deployed'
  exit 0
}

web_current=$(container_revision)
api_current=$(api_revision)
# Already deployed only when the website and the API are both at the target and the API is healthy, and the website was
# built from the settings version the API serves. A settings version that cannot be read counts as no change.
if [[ "$web_current" == "$target" && "$api_current" == "$target" ]] && api_healthy; then
  live_settings=$(api_settings_version)
  if [[ -z "$live_settings" ]]; then
    echo 'Could not read the settings version from the API; treating it as no settings change.' >&2
    probe "$target"
  else
    site_settings=$(site_settings_version)
    if [[ "$site_settings" != "$live_settings" ]]; then settings_rebuild "$live_settings" "$site_settings"; fi
    probe "$target" "$live_settings"
  fi
  echo 'DEPLOY_RESULT=deployed'
  exit 0
fi

previous=$(container_image)
project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$service")
[[ "$project" =~ ^[a-zA-Z0-9_-]+$ ]] || { echo 'Existing Compose project could not be identified' >&2; exit 1; }
mkdir -p "$state"
touch "$state"
if [[ -s "$state/previous-image" ]]; then
  # A retry of this commit finds the website already at the target; the recorded baseline is then the truth.
  if [[ "$web_current" != "$target" ]]; then
    [[ $(cat "$state/previous-image") == "$previous" ]] || { echo 'Existing rollback backup does not match the running baseline' >&2; exit 1; }
  fi
  previous=$(cat "$state/previous-image")
else
# The snapshot goes first and is checked before the baseline files exist: a failed check leaves nothing a retry would trust.
docker compose --project-name "$project" config --no-env-resolution > "$state/compose.yaml"
validate_snapshot "$state/compose.yaml"
printf '%s\n' "$previous" > "$state/previous-image"
printf '%s\n' "$project" > "$state/project"
git rev-parse HEAD > "$state/previous-source-commit"
fi
docker tag "$previous" "$prefix-website:rollback-$target"
# The API baseline is recorded the same way: the image that runs now, or a marker when there is none yet.
if [[ -s "$state/previous-api-image" ]]; then
  if [[ "$api_current" != "$target" ]]; then
    [[ $(cat "$state/previous-api-image") == "$(api_container_image)" ]] || { echo 'Existing API rollback backup does not match the running baseline' >&2; exit 1; }
  fi
elif [[ ! -e "$state/api-first-deploy" ]]; then
  previous_api=$(api_container_image)
  if [[ -n "$previous_api" ]]; then
    printf '%s\n' "$previous_api" > "$state/previous-api-image"
    docker tag "$previous_api" "$prefix-api:rollback-$target"
  else
    : > "$state/api-first-deploy"
  fi
fi
# The checkout records desired source, not deployment success; the image marker is authoritative.
restore_bing() {
  if [[ "$adopt_bing" = true && -f "$state/BingSiteAuth.xml" && ! -e public/BingSiteAuth.xml ]]; then
    cp -p "$state/BingSiteAuth.xml" public/BingSiteAuth.xml
  fi
}
trap restore_bing EXIT
if [[ "$adopt_bing" = true ]]; then
  [[ ! -e "$state/BingSiteAuth.xml" ]] || { echo 'Bing backup already exists; inspect before retry' >&2; exit 1; }
  mv public/BingSiteAuth.xml "$state/BingSiteAuth.xml"
fi
umask 022
git merge --ff-only "$target"
umask 077
if [[ "$adopt_bing" = true ]]; then
  [[ $(git hash-object public/BingSiteAuth.xml) == "$expected_bing" ]] || { echo 'Bing verification changed during merge' >&2; exit 1; }
fi
make_checkout_readable

# Newest first. The last write to a deploy's status file dates it; a directory's own mtime would change whenever
# a dump inside it is removed.
deploy_state_by_recency() {
  local name
  find "$state_root" -mindepth 1 -maxdepth 1 -type d -regextype posix-extended -regex '.*/[0-9a-f]{40}' -printf '%f\n' | while read -r name; do
    printf '%s %s\n' "$(stat -c %Y "$state_root/$name/status" 2>/dev/null || stat -c %Y "$state_root/$name")" "$name"
  done | sort -rn
}
# Keeps the dumps of the last 3 deploys (and none older than 30 days, as the privacy page says) and the state of the last 10, never the target's or those holding the running
# baselines (the website and API revisions running before this deploy).
prune_state() {
  local n=0 name keep
  while read -r _ name; do
    n=$((n + 1))
    [[ -d "$state_root/$name" && ! -L "$state_root/$name" ]] || continue
    if (( n > 3 )); then find "$state_root/$name" -maxdepth 1 -type f -name 'pre-deploy*.dump' -delete; fi
    if (( n > 10 )); then
      keep=false
      for protected in "$target" "$web_current" "$api_current"; do [[ "$name" = "$protected" ]] && keep=true; done
      if [[ "$keep" = false ]]; then rm -rf "${state_root:?}/$name"; fi
    fi
  done < <(deploy_state_by_recency)
  find "$state_root" -mindepth 2 -maxdepth 2 -type f -name 'pre-deploy*.dump' -mtime +28 -delete
}
# An API that cannot become healthy ends the deploy; the website keeps its previous image.
api_rollout_failed() {
  echo 'API rollout failed; the website was not changed.' >&2
  if [[ -s "$state/previous-api-image" ]]; then
    restore_api_previous || echo "The previous API image did not become healthy either; inspect $api_service." >&2
    printf 'api_rolled_back\n' > "$state/status"
  else
    docker compose --project-name "$project" -f "$state/compose.api.yaml" stop "$api_service" || true
    printf 'api_stopped\n' > "$state/status"
  fi
  exit 1
}

docker compose --project-name "$project" config --no-env-resolution > "$state/compose.api.yaml"
validate_snapshot "$state/compose.api.yaml"
printf 'database\n' > "$state/status"
# Never down, never -v, never recreate: this is the only way the database is started here.
docker compose --project-name "$project" up -d --no-recreate "$db_service"
wait_db_healthy
schema_present=$(docker exec "$db_service" psql -U datonum -d datonum -tAc "select to_regclass('public.schema_migrations') is not null")
if [[ "$schema_present" == t ]]; then
  printf 'dumping\n' > "$state/status"
  # Never overwrite an earlier dump of this commit: after a failed attempt the schema may already be migrated, and the
  # first dump is the only copy from before the migration. A retry writes pre-deploy.<epoch>.dump instead.
  dump_file="$state/pre-deploy.dump"
  if [[ -e "$dump_file" ]]; then
    dump_file="$state/pre-deploy.$(date +%s).dump"
    [[ ! -e "$dump_file" ]] || dump_file="$state/pre-deploy.$(date +%s).$$.dump"
  fi
  if ! docker exec "$db_service" pg_dump -U datonum -d datonum -Fc > "$state/pre-deploy.dump.partial" || [[ ! -s "$state/pre-deploy.dump.partial" ]]; then
    rm -f "$state/pre-deploy.dump.partial"
    echo 'Pre-migration pg_dump failed; not migrating.' >&2
    exit 1
  fi
  mv "$state/pre-deploy.dump.partial" "$dump_file"
  prune_state || echo 'Pruning old dumps failed (ignored).' >&2
else
  echo 'Database has no schema yet; no pre-migration dump needed.'
fi
printf 'building-api\n' > "$state/status"
docker compose --project-name "$project" build --build-arg "DEPLOY_SHA=$target" "$api_service"
if [[ "$web_current" != "$target" ]]; then
  printf 'building\n' > "$state/status"
  docker compose --project-name "$project" build --build-arg "DEPLOY_SHA=$target" "$service"
fi

# Both images are built. Re-check the branch's newest commit once, immediately before activating anything. From the API's
# activation to the website's there is no superseded exit: an activation in progress is never cancelled.
git fetch origin "$branch"
if [[ $(git rev-parse "origin/$branch") != "$target" ]]; then
  if [[ "$web_current" != "$target" ]]; then docker tag "$previous" "$image"; fi
  if [[ -s "$state/previous-api-image" ]]; then docker tag "$(cat "$state/previous-api-image")" "$api_tag"; fi
  echo 'DEPLOY_RESULT=superseded'
  exit 0
fi
printf 'activating-api\n' > "$state/status"
if ! docker compose --project-name "$project" up -d --no-deps --no-build "$api_service" || ! wait_api_healthy; then
  api_rollout_failed
fi

if [[ "$web_current" == "$target" ]]; then
  # Retry of a commit whose website already runs: only the API needed work.
  probe "$target"
  printf 'origin_verified\n' > "$state/status"
  prune_state || echo 'Pruning old deploy state failed (ignored).' >&2
  echo 'DEPLOY_RESULT=deployed'
  exit 0
fi
activation_started=false
on_error() {
  local code=$?
  trap - ERR
  if [[ "$activation_started" = true ]]; then
    rollback || echo 'Automatic rollback failed; inspect the running container before retrying.' >&2
  fi
  exit "$code"
}
trap on_error ERR
activation_started=true
printf 'activating\n' > "$state/status"
docker compose --project-name "$project" up -d --no-deps --no-build "$service"
probe "$target"
# F-r3: the new website must show the settings the API charges. A build without SETTINGS_URL bakes in the committed
# defaults (version 0) while the API serves the saved ones, so the site would print other prices and Terms than the orders
# get. When the API's version can be read and the site's marker differs, the deploy fails and the usual rollback runs (website
# and API). An unreadable API version changes nothing here (as before).
api_now=$(api_settings_version)
if [[ -n "$api_now" ]]; then
  site_now=$(site_settings_version)
  if [[ "$site_now" != "$api_now" ]]; then
    echo "The new website has settings ${site_now:-unknown} but the API serves $api_now: is SETTINGS_URL set in the VPS .env? Rolling back." >&2
    trap - ERR
    rollback || echo 'Automatic rollback failed; inspect the running container before retrying.' >&2
    exit 1
  fi
fi
printf 'origin_verified\n' > "$state/status"
trap - ERR
prune_state || echo 'Pruning old deploy state failed (ignored).' >&2
echo 'DEPLOY_RESULT=deployed'
