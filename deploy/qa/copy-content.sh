#!/usr/bin/env bash
#
# Copy production Knowledge's CONTENT (articles, courses with their study cards and assessments) into the QA copy
# (qa.asafarim.dev), owned there by one QA account. Runs ON the VPS, from the repository folder (normally
# /var/repos/asafarim-os), after deploy/qa-deploy.sh. See deploy/README.md, "Content on qa.asafarim.dev".
#
#   deploy/qa/copy-content.sh <address of a registered qa.asafarim.dev account>
#
# Only content travels: no accounts, sessions, e-mail addresses, learners' attempts or progress, likes or comments.
# Production is only read (READ ONLY transactions in the production container); the bundle goes through a temporary
# folder (mode 700) that is removed at the end. Safe to run again: what QA already has is left as it is, so after a
# QA reset it fills the empty database again, and new production articles and courses are added on the next run.
set -euo pipefail

main() {
  local repo_dir
  repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  cd "$repo_dir"
  log() { echo "[qa-copy-content $(date -Is)] $*" >&2; }
  fatal() { echo "FATAL: $*" >&2; exit 1; }

  (($# == 1)) || fatal "usage: deploy/qa/copy-content.sh <address of a registered qa.asafarim.dev account>"
  local email="$1"
  [[ "$email" == *@*.* && "$email" != *[[:space:]]* ]] || fatal "'${email}' isn't an e-mail address."
  command -v docker >/dev/null 2>&1 || fatal "'docker' is not installed on this host."

  container() {
    docker ps --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.service=$2" \
      --format '{{.Names}}' | head -n 1
  }
  local prod qa
  prod="$(container asafarim-os os-knowledge)"
  [[ -n "$prod" ]] || fatal "production's os-knowledge is not running."
  qa="$(container asafarim-os-qa qa-os-knowledge)"
  [[ -n "$qa" ]] || fatal "QA's qa-os-knowledge is not running: run deploy/qa-deploy.sh first."

  local cli=(node apps/knowledge/cli/knowledge-cli.mjs)
  # Both images need the course commands (Knowledge 0.10.1 or later). The usage line lists the commands.
  local name usage
  for name in "$prod" "$qa"; do
    usage="$(docker exec "$name" "${cli[@]}" 2>&1 || true)"
    [[ "$usage" == *seed-courses* ]] \
      || fatal "${name} runs a Knowledge image without the course commands: deploy Knowledge 0.10.1 or later there (deploy/qa-deploy.sh with no arguments copies production's images)."
  done

  # Global, not local: the EXIT trap runs after main has returned.
  tmp="$(mktemp -d)"
  chmod 700 "$tmp"
  trap 'rm -rf "${tmp:-}"' EXIT

  log "Exporting production's articles and courses (read-only)..."
  docker exec "$prod" "${cli[@]}" export-articles --out - >"$tmp/articles.json" \
    || fatal "export-articles failed in ${prod} (see above). Nothing was changed on QA."
  docker exec "$prod" "${cli[@]}" export-courses --out - >"$tmp/courses.json" \
    || fatal "export-courses failed in ${prod} (see above). Nothing was changed on QA."

  log "Seeding them on QA for ${email}..."
  docker exec -i "$qa" "${cli[@]}" seed-articles --bundle - --email "$email" <"$tmp/articles.json" \
    || fatal "seed-articles failed in ${qa} (see above). Register ${email} at https://qa.asafarim.dev/register first."
  docker exec -i "$qa" "${cli[@]}" seed-courses --bundle - --email "$email" <"$tmp/courses.json" \
    || fatal "seed-courses failed in ${qa} (see above). The articles are on QA; running this again is safe."

  log "Done. Check: https://qa.asafarim.dev/courses"
}

main "$@"; exit $?
