#!/usr/bin/env bash
# The permanent staging copy of the v2 stack on the production VPS (/opt/datonum-staging, deploy user). Always run from
# the target commit, never from the checkout:
#   cd /opt/datonum-staging && git fetch -q origin && git show origin/site-v2:deploy/staging.sh | bash -s -- <command>
# Commands:
#   bootstrap                  once, on a fresh checkout on site-v2 at origin/main: starts the staging website so the
#                              deploy script finds a datonum-staging-website container
#   deploy [branch]            deploys origin/<branch> (default site-v2) with that commit's deploy/github-deploy.sh
#   rollback <sha> [branch]    runs <sha>'s deploy/github-deploy.sh with rollback <sha>
#   switch <branch> [--reset]  points the checkout at another branch; never touches Docker
# DATONUM_STAGING_ROOT and DATONUM_STAGING_STATE override the checkout and the deploy state root (tests only); a root
# that resolves to production's checkout (/opt/datonum_website) is refused for every command.
set -Eeuo pipefail
umask 077

usage() {
  cat >&2 <<'USAGE'
Usage: staging.sh bootstrap
       staging.sh deploy [branch]
       staging.sh rollback <sha> [branch]
       staging.sh switch <branch> [--reset]
USAGE
  exit 2
}

prefix=datonum-staging
compose_file=docker-compose.staging.yml
default_branch=site-v2
production_root=/opt/datonum_website
expected_origins=(git@github.com:ros-datonum/datonum_website.git https://github.com/ros-datonum/datonum_website.git)

# The same rule as deploy/github-deploy.sh applies to DATONUM_DEPLOY_BRANCH. main is production's branch and is never a
# staging branch: it may carry a deploy script from before staging support.
valid_branch() {
  local branch_re='^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$'
  [[ "$1" =~ $branch_re && "$1" != *..* ]] || { echo "Invalid branch name: $1" >&2; exit 2; }
  [[ "$1" != main ]] || { echo 'Invalid branch name: main is the production branch; staging never deploys it' >&2; exit 2; }
}

check_origin() {
  local origin known
  origin=$(git remote get-url origin)
  for known in "${expected_origins[@]}"; do [[ "$origin" == "$known" ]] && return 0; done
  echo 'Unexpected repository origin' >&2
  exit 1
}

check_clean() {
  [[ -z $(git status --porcelain --untracked-files=all) ]] || { echo 'Staging checkout has local changes; refusing' >&2; exit 1; }
}

# Runs <sha>'s own deploy script (never the checkout's copy) with the staging names, and exits with its status.
# A deploy script from before staging support ignores DATONUM_DEPLOY_PREFIX and acts on the production containers, so
# the script must carry the staging guard (its "mixed" refusal); the text checked is the text run.
run_deploy_script() {
  local operation=$1 sha=$2 branch=$3 status=0 deploy_script
  deploy_script=$(git show "$sha:deploy/github-deploy.sh" 2>/dev/null) || deploy_script=
  if [[ "$deploy_script" != *'Staging and production settings are mixed'* ]]; then
    echo "Commit $sha predates staging support (its deploy/github-deploy.sh has no staging guard); refusing to run it" >&2
    exit 2
  fi
  export DATONUM_DEPLOY_ROOT=$root
  export DATONUM_DEPLOY_STATE=${DATONUM_STAGING_STATE:-${HOME:?}/.local/state/datonum-staging-deploy}
  export DATONUM_DEPLOY_PREFIX=$prefix
  export DATONUM_DEPLOY_BRANCH=$branch
  export COMPOSE_FILE=$compose_file
  printf '%s\n' "$deploy_script" | bash -s -- "$operation" "$sha" || status=$?
  exit "$status"
}

bootstrap() {
  local name head existing exclude tmp ok=false
  check_origin
  [[ $(git branch --show-current) == "$default_branch" ]] || { echo "Staging checkout must be on $default_branch" >&2; exit 1; }
  [[ $(git rev-parse HEAD) == "$(git rev-parse origin/main)" ]] || { echo 'Staging checkout HEAD must equal origin/main for the bootstrap' >&2; exit 1; }
  check_clean
  for name in .env .env.api .env.db; do
    [[ -s "$name" ]] || { echo "Missing or empty $name in $root" >&2; exit 1; }
  done
  # Any staging container means the bootstrap already ran (or someone started one): never let Compose touch it.
  existing=$(docker ps -a --format '{{.Names}}')
  for name in "$prefix-website" "$prefix-api" "$prefix-db"; do
    if grep -qxF -- "$name" <<<"$existing"; then
      echo "A container named $name already exists; the bootstrap is only for a fresh staging copy" >&2
      exit 1
    fi
  done
  # The compose file comes from site-v2 while HEAD is still main. It stays untracked and ignored, so the deploy script
  # sees a clean checkout, and the first deploy's merge replaces it with the tracked copy.
  exclude=$(git rev-parse --git-path info/exclude)
  mkdir -p "$(dirname "$exclude")"
  if ! grep -qxF "/$compose_file" "$exclude" 2>/dev/null; then
    if [[ -s "$exclude" && $(tail -c1 "$exclude") != '' ]]; then echo >> "$exclude"; fi
    echo "/$compose_file" >> "$exclude"
  fi
  tmp=$(git rev-parse --git-dir)/staging-compose.tmp
  git show "origin/$default_branch:$compose_file" > "$tmp"
  mv "$tmp" "$compose_file"
  check_clean
  head=$(git rev-parse HEAD)
  docker compose --project-name "$prefix" -f "$compose_file" build --build-arg "DEPLOY_SHA=$head" "$prefix-website"
  docker compose --project-name "$prefix" -f "$compose_file" up -d --no-deps --no-build "$prefix-website"
  for _ in {1..15}; do
    if docker exec "$prefix-website" wget -qO- http://127.0.0.1/ >/dev/null 2>&1; then ok=true; break; fi
    sleep 2
  done
  [[ "$ok" = true ]] || { echo "$prefix-website did not answer within 30 s" >&2; exit 1; }
  echo 'BOOTSTRAP_RESULT=ok'
}

switch_branch() {
  local branch=$1 reset=$2
  check_clean
  git fetch origin "$branch"
  if git merge-base --is-ancestor HEAD "origin/$branch"; then
    # The checkout stays where it is; the next deploy fast-forwards it to origin/<branch>.
    git checkout -B "$branch" HEAD
    echo "Staging checkout is on $branch; the next deploy fast-forwards it to origin/$branch."
  elif [[ "$reset" = true ]]; then
    git checkout -B "$branch" "origin/$branch"
    echo "Staging checkout reset to origin/$branch. The running containers are unchanged: the next deploy replaces what runs."
  else
    echo "origin/$branch does not descend from the checkout; run switch $branch --reset to move the checkout to it" >&2
    exit 1
  fi
}

main() {
  local command=${1:-} branch sha reset
  root=${DATONUM_STAGING_ROOT:-/opt/datonum-staging}
  # Production's checkout is never a staging checkout, whatever the command (compared after resolving symlinks and
  # trailing slashes, as the deploy script compares its own roots).
  if [[ $(realpath -m -- "$root") == "$(realpath -m -- "$production_root")" ]]; then
    echo "DATONUM_STAGING_ROOT is the production checkout ($production_root); refusing" >&2
    exit 2
  fi
  case "$command" in
    bootstrap)
      (( $# == 1 )) || usage
      cd "$root"
      bootstrap
      ;;
    deploy)
      (( $# <= 2 )) || usage
      branch=${2-$default_branch}
      valid_branch "$branch"
      cd "$root"
      git fetch origin "$branch"
      sha=$(git rev-parse --verify "origin/$branch^{commit}")
      run_deploy_script deploy "$sha" "$branch"
      ;;
    rollback)
      (( $# == 2 || $# == 3 )) || usage
      sha=$2
      [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid commit SHA' >&2; exit 2; }
      branch=${3-$default_branch}
      valid_branch "$branch"
      cd "$root"
      git cat-file -e "$sha^{commit}" 2>/dev/null || { echo "Unknown commit $sha in the staging checkout" >&2; exit 2; }
      run_deploy_script rollback "$sha" "$branch"
      ;;
    switch)
      (( $# == 2 || $# == 3 )) || usage
      branch=$2
      valid_branch "$branch"
      reset=false
      if (( $# == 3 )); then [[ "$3" == --reset ]] || usage; reset=true; fi
      cd "$root"
      switch_branch "$branch" "$reset"
      ;;
    *) usage ;;
  esac
}

# Read whole before anything runs, and with stdin closed, so no command can swallow the rest of a piped script.
main "$@" </dev/null
