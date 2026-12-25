# shellcheck shell=bash
# The disk-space check of every deploy on the VPS: sourced by deploy/ci-deploy.sh, deploy/vps-deploy.sh and
# deploy/qa-deploy.sh, not run by itself. Callers `cd` to the repository folder first.
#
#   ensure_deploy_space <reclaim>  check; if space is low, run <reclaim> and check again. Non-zero, with a message, when
#                                  there still isn't enough. DEPLOY_MIN_FREE_GB sets what is needed (default 10).
#   prune_old_os_images            remove this repository's old images. For a caller that holds the deploy lock.
#   reclaim_os_space               the clean-up for a caller that holds the lock (images, then old build cache)
#   reclaim_os_space_unlocked      the same for a caller that doesn't: images are left alone while a deploy runs
#
# Other stacks share this server, so only ghcr.io/alisafari-it/asafarim-os images are ever removed, and never a
# volume, a container or a log.

OS_IMAGE_REPO="ghcr.io/alisafari-it/asafarim-os"

# Whole GB free where Docker keeps its data; 0 (so: no deploy) when it can't be read.
disk_available_gb() {
  local docker_root avail_kb
  docker_root="$(timeout 10 docker info -f '{{.DockerRootDir}}' 2>/dev/null)" || docker_root=""
  [[ -d "$docker_root" ]] || { echo 0; return 0; }
  # In KB, then rounded down: `df -BG` rounds up.
  avail_kb="$(df -Pk "$docker_root" 2>/dev/null | awk 'NR == 2 { print $4 }')" || avail_kb=""
  echo "$((${avail_kb:-0} / 1048576))"
}

# Keeps the two newest images of each kind (identity, docs, ...: the live one and one to roll back to) and every image
# a container uses, running or stopped, in production or QA. An older commit is pulled again when it is deployed.
prune_old_os_images() {
  local used refs ref kind
  local -A kept=()
  local -a removable=()
  used="$(docker ps -a --format '{{.Image}}')" || return 0
  # Newest first.
  refs="$(docker image ls "$OS_IMAGE_REPO" --format '{{.Repository}}:{{.Tag}}')" || return 0
  while IFS= read -r ref; do
    [[ "$ref" =~ ^"$OS_IMAGE_REPO":([a-z-]+)-[0-9a-f]{40}$ ]] || continue
    kind="${BASH_REMATCH[1]}"
    kept[$kind]=$((${kept[$kind]:-0} + 1))
    ((kept[$kind] > 2)) || continue
    grep -qxF -- "$ref" <<<"$used" && continue
    removable+=("$ref")
  done <<<"$refs"
  ((${#removable[@]})) || return 0
  echo "[disk] Removing ${#removable[@]} old asafarim-os image(s)..."
  # No --force: Docker itself refuses an image that a container uses.
  docker image rm "${removable[@]}" >/dev/null 2>&1 || true
}

reclaim_os_space() {
  prune_old_os_images
  docker builder prune -f --filter until=24h >/dev/null 2>&1 || true
}

reclaim_os_space_unlocked() {
  (
    # A deploy in progress may have pulled images that no container uses yet.
    flock -n 8 || { echo "[disk] Another deploy is running; leaving its images alone."; exit 0; }
    reclaim_os_space
  ) 8>.vps-deploy.lock
}

ensure_deploy_space() {
  local reclaim="$1" min="${DEPLOY_MIN_FREE_GB:-10}" avail
  [[ "$min" =~ ^[1-9][0-9]*$ ]] || { echo "FATAL: DEPLOY_MIN_FREE_GB must be a whole number of at least 1, got '${min}'." >&2; return 1; }
  avail="$(disk_available_gb)"
  echo "[disk] ${avail} GB free, ${min} GB needed."
  if ((avail < min)); then
    echo "[disk] Too little space: removing old asafarim-os images and build cache..."
    "$reclaim" || true
    avail="$(disk_available_gb)"
    echo "[disk] ${avail} GB free after the clean-up."
  fi
  if ((avail < min)); then
    echo "FATAL: only ${avail} GB free on this server, ${min} GB needed. Nothing was deployed; what runs now keeps running." >&2
    return 1
  fi
}
