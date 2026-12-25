#!/usr/bin/env bash
#
# Deploy the QA stack (deploy/compose.qa.yml): qa.asafarim.dev (Knowledge, own sign-in, #481) and mail.qa.asafarim.site.
# Runs ON the VPS, from the repository folder (normally /var/repos/asafarim-os). See deploy/README.md,
# "learn.qa.asafarim.site".
#
#   deploy/qa-deploy.sh [<identity-image-commit> <core-api-image-commit> <knowledge-image-commit>]
#
# With no shas it runs exactly the images production runs now (read from the asafarim-os containers), so QA is a copy
# of production. Pass three full shas to put newer builds on QA first.
#
# What it does, in order; any failure stops it before the hosts are published:
#   0. checks this server has enough free disk space, freeing some if it is low (deploy/lib/disk-space.sh);
#   1. secrets: on the first deploy only, deploy/qa/new-env.mjs writes the .env.qa.* files (mode 600, never in git);
#   2. the mail sink's certificate: on the first deploy only, a self-signed one for qa-mailpit in .qa-certs/;
#   3. Postgres, core-api, the Redis pair and Mailpit up; core-api's /readyz;
#   4. until it is done: QA core-api installs knowledge (its database and credential go into .env.qa.knowledge);
#   5. identity and Knowledge up; identity's /readyz and Knowledge's /health/ready;
#   6. while it is not active: QA core-api activates knowledge (Knowledge registers on its next try and gets its roles);
#   7. publish sites/asafarim-os-qa.caddy on the shared edge (and, before the edge cutover, the live Caddy).
#
# Production is never touched: other compose project, other volumes, other env files, other core-api port (4021).
set -euo pipefail

main() {
  local repo_dir
  repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  cd "$repo_dir"
  log() { echo "[qa-deploy $(date -Is)] $*"; }
  fatal() { echo "FATAL: $*" >&2; exit 1; }

  for tool in docker openssl curl python3; do
    command -v "$tool" >/dev/null 2>&1 || fatal "'${tool}' is not installed on this host."
  done
  local edge_dir="${EDGE_DIR:-/var/repos/edge}"
  docker network inspect edge_net >/dev/null 2>&1 \
    || fatal "the edge_net network does not exist. The shared edge is not installed on this host."
  [[ -f "${edge_dir}/scripts/edge-deploy-site.sh" ]] \
    || fatal "${edge_dir}/scripts/edge-deploy-site.sh is missing. The shared edge is not installed on this host."
  # shellcheck source=deploy/lib/live-caddy.sh
  source "${repo_dir}/deploy/lib/live-caddy.sh"

  # The image shas: given, or production's running ones.
  prod_tag() {
    local service="$1" prefix="$2" image
    image="$(docker ps --filter "label=com.docker.compose.project=asafarim-os" \
      --filter "label=com.docker.compose.service=${service}" --format '{{.Image}}' | head -n 1)"
    [[ "$image" == *":${prefix}-"* ]] || return 1
    echo "${image##*:${prefix}-}"
  }
  local identity_sha core_api_sha knowledge_sha
  if (($# == 3)); then
    identity_sha="$1" core_api_sha="$2" knowledge_sha="$3"
  elif (($# == 0)); then
    identity_sha="$(prod_tag identity identity)" || fatal "production's identity is not running: pass the three shas."
    core_api_sha="$(prod_tag os-core-api core-api)" || fatal "production's os-core-api is not running: pass the three shas."
    knowledge_sha="$(prod_tag os-knowledge knowledge)" || fatal "production's os-knowledge is not running: pass the three shas."
  else
    fatal "usage: deploy/qa-deploy.sh [<identity-image-commit> <core-api-image-commit> <knowledge-image-commit>]"
  fi
  for sha in "$identity_sha" "$core_api_sha" "$knowledge_sha"; do
    [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || fatal "image commits must be full 40-character shas, got '${sha}'."
  done
  export IMAGE_TAG="$identity_sha" CORE_API_IMAGE_TAG="$core_api_sha" KNOWLEDGE_IMAGE_TAG="$knowledge_sha"
  local -a compose=(docker compose -p asafarim-os-qa -f deploy/compose.qa.yml)
  local knowledge_image="ghcr.io/alisafari-it/asafarim-os:knowledge-${knowledge_sha}"

  # 0. Space first, before anything is pulled or written.
  # shellcheck source=deploy/lib/disk-space.sh
  source "${repo_dir}/deploy/lib/disk-space.sh"
  ensure_deploy_space reclaim_os_space_unlocked || exit 1

  # 1. Secrets, generated here once. The knowledge image has node; nothing else is needed on the host.
  if [[ ! -f .env.qa.postgres ]]; then
    log "First QA deploy: generating the QA secrets (names only are printed)..."
    docker pull -q "$knowledge_image" >/dev/null || fatal "could not pull ${knowledge_image} (docker login ghcr.io?)."
    docker run --rm --user "$(id -u):$(id -g)" --entrypoint node -v "${repo_dir}:/repo" -w /repo "$knowledge_image" \
      deploy/qa/new-env.mjs /repo || fatal "deploy/qa/new-env.mjs failed (see above). Nothing was started."
  fi
  for f in .env.qa.postgres .env.qa.core-api .env.qa.identity .env.qa.knowledge .env.qa.mailpit; do
    [[ -f "$f" ]] || fatal "${f} is missing, but .env.qa.postgres exists. Restore it, or remove the QA stack and its volumes and deploy again."
    chmod 600 "$f"
  done
  # Knowledge's own sign-in on qa.asafarim.dev (#481) needs its secret; older QA env files don't have one yet.
  if ! grep -q '^KNOWLEDGE_APP_AUTH_SECRET=' .env.qa.knowledge; then
    log "Adding KNOWLEDGE_APP_AUTH_SECRET to .env.qa.knowledge (Knowledge's own sign-in, #481)..."
    echo "KNOWLEDGE_APP_AUTH_SECRET=$(openssl rand -hex 32)" >> .env.qa.knowledge
  fi

  # 2. The mail sink's certificate. Identity trusts exactly this certificate for qa-mailpit (IDENTITY_SMTP_CA_FILE), and
  # Testora QA (asafarim-platform infra/testora-qa) for qa-os-mailpit, its name on edge_net; it names both. An older
  # certificate without qa-os-mailpit is replaced (Mailpit is recreated below and reads the new one).
  # The key is world-readable on purpose: Mailpit runs with no capabilities, so root inside cannot bypass file modes.
  # It secures the STARTTLS between QA services and the QA mail sink, which only ever carries synthetic accounts' codes.
  if [[ -f .qa-certs/smtp.pem ]] && ! openssl x509 -in .qa-certs/smtp.pem -noout -ext subjectAltName 2>/dev/null | grep -q "DNS:qa-os-mailpit"; then
    log "The mail sink's certificate doesn't name qa-os-mailpit; making a new one..."
    rm -f .qa-certs/smtp.pem .qa-certs/smtp.key
    renew_mailpit=true
  fi
  if [[ ! -f .qa-certs/smtp.pem ]]; then
    log "Making the mail sink's certificate (qa-mailpit, qa-os-mailpit)..."
    mkdir -p .qa-certs
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
      -subj "/CN=qa-mailpit" -addext "subjectAltName=DNS:qa-mailpit,DNS:qa-os-mailpit" \
      -keyout .qa-certs/smtp.key -out .qa-certs/smtp.pem 2>/dev/null || fatal "openssl could not make the certificate."
    chmod 755 .qa-certs
    chmod 644 .qa-certs/smtp.pem .qa-certs/smtp.key
  fi

  # 3. The base services.
  log "Pulling identity-${identity_sha:0:12}, core-api-${core_api_sha:0:12}, knowledge-${knowledge_sha:0:12}, Postgres, Redis and Mailpit..."
  "${compose[@]}" pull -q || fatal "the pull failed. Run 'docker login ghcr.io' on this host first if the packages are private."
  log "Starting qa-os-postgres, qa-os-core-api, the Redis pair and qa-os-mailpit..."
  "${compose[@]}" up -d qa-os-postgres qa-os-core-api qa-os-redis qa-os-session-redis qa-os-mailpit
  if [[ "${renew_mailpit:-false}" == true ]]; then
    "${compose[@]}" restart qa-os-mailpit
  fi
  wait_for() {
    local service="$1" url="$2" tries="$3"
    for _ in $(seq 1 "$tries"); do
      "${compose[@]}" exec -T "$service" wget -qO- "$url" >/dev/null 2>&1 && return 0
      sleep 2
    done
    return 1
  }
  log "Waiting for qa-os-core-api's /readyz..."
  wait_for qa-os-core-api http://127.0.0.1:4020/readyz 60 \
    || fatal "qa-os-core-api did not become ready within 120s. Nothing was published. Look at: ${compose[*]} logs --tail 50 qa-os-postgres qa-os-core-api"

  # 4. First deploy only: install knowledge in QA's core-api.
  local -a admin=(env CORE_API_ADMIN_URL=http://127.0.0.1:4021 CORE_API_ENV_FILE=.env.qa.core-api
    CORE_API_INSTALL_PREFIX=.env.qa.core-api-install- bash deploy/core-api/admin.sh)
  local install_file=.env.qa.core-api-install-knowledge
  if ! grep -q '^DATABASE_URL=' .env.qa.knowledge; then
    if [[ -f "$install_file" ]]; then
      # An earlier run installed knowledge but stopped before copying its one-time credential: use that output.
      log "Using the saved output of an earlier install of knowledge (${install_file})..."
    else
      log "Installing knowledge in QA's core-api..."
      "${admin[@]}" install knowledge >/dev/null
    fi
    grep -q '^DATABASE_URL=' "$install_file" && grep -q '^ASAFARIM_REGISTRY_CREDENTIAL=' "$install_file" \
      || fatal "${install_file} has no DATABASE_URL or ASAFARIM_REGISTRY_CREDENTIAL. Remove knowledge from QA's core-api (or start over) and deploy again."
    grep -E '^(DATABASE_URL|ASAFARIM_REGISTRY_CREDENTIAL)=' "$install_file" >> .env.qa.knowledge
    rm -f "$install_file"
  fi

  # 5. Identity and Knowledge.
  log "Starting qa-os-identity and qa-os-knowledge..."
  "${compose[@]}" up -d qa-os-identity qa-os-knowledge
  # A renewed mail-sink certificate: identity reads its CA file at start.
  if [[ "${renew_mailpit:-false}" == true ]]; then "${compose[@]}" restart qa-os-identity; fi
  log "Waiting for qa-os-identity's /readyz..."
  wait_for qa-os-identity http://127.0.0.1:3000/readyz 45 \
    || fatal "qa-os-identity did not become ready within 90s. Nothing was published. Look at: ${compose[*]} logs --tail 50 qa-os-identity"

  # 6. Activate knowledge while QA core-api says it is installed or inactive (the first deploy, or a run that stopped
  # before this step); it registers on its next retry, which creates its roles. An active app is left as it is.
  local state
  state="$("${admin[@]}" apps | awk '$1 == "knowledge" { print $2 }')"
  case "$state" in
    active) ;;
    installed|inactive)
      log "Activating knowledge in QA's core-api (it was ${state})..."
      "${admin[@]}" activate knowledge >/dev/null
      ;;
    *) fatal "QA core-api lists knowledge as '${state:-not installed}'. Start over (deploy/README.md, \"learn.qa.asafarim.site\")." ;;
  esac
  log "Waiting for qa-os-knowledge's /health/ready..."
  wait_for qa-os-knowledge http://127.0.0.1:3000/health/ready 45 \
    || fatal "qa-os-knowledge did not become ready within 90s. Nothing was published. Look at: ${compose[*]} logs --tail 50 qa-os-knowledge"

  # 7. Publish the QA hosts, under their own edge site name.
  log "Publishing sites/asafarim-os-qa.caddy on the shared edge..."
  EDGE_DIR="$edge_dir" bash "${edge_dir}/scripts/edge-deploy-site.sh" asafarim-os-qa "${repo_dir}/sites/asafarim-os-qa.caddy"
  log "Publishing it on the live Caddy (before the edge cutover)..."
  publish_live_site "${repo_dir}/sites/asafarim-os-qa.caddy" asafarim-os-qa \
    || fatal "the live Caddy did not take sites/asafarim-os-qa.caddy (see above). The edge has it."

  log "Done. Open https://qa.asafarim.dev/health/live in a browser signed in to Cloudflare Access. The direct public origin responds with 403."
  log "Roles: docker exec asafarim-os-qa-qa-os-knowledge-1 node apps/knowledge/cli/knowledge-cli.mjs grant --email <address> --role knowledge.editor"
  log "Mailpit's login for Testora: user testora, password = the part of MP_UI_AUTH after 'testora:' in .env.qa.mailpit. Put both in Testora's QA target secrets."
}

main "$@"; exit $?
