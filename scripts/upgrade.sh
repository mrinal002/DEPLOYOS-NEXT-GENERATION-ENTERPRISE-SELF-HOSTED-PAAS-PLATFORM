#!/usr/bin/env bash
# Upgrades DeployOS. Usage: upgrade.sh --url BUNDLE_URL | --source DIRECTORY
# A backup is made first. If the new version does not become healthy, the previous one is started again.
set -euo pipefail
main() {
  . "$(dirname "$(readlink -f "$0")")/lib.sh"; need_root; need_install
  local url='' source='' from old new old_prefix prefix
  while [ $# -gt 0 ]; do case $1 in --url) url=$2; shift 2;; --source) source=$(cd "$2" && pwd); shift 2;; *) die "Unknown option: $1";; esac; done
  [ -n "$url$source" ] || die "Usage: deployos upgrade --url BUNDLE_URL | --source DIRECTORY"
  work=$(mktemp -d); trap 'rm -rf "${work:?}"' EXIT
  if [ -n "$source" ]; then from=$source; [ -f "$from/pnpm-workspace.yaml" ] || die "$source is not a DeployOS source folder."; new=source-$(date +%Y%m%d%H%M%S); prefix=deployos
  else fetch_bundle "$url" "$work"; from=$work/bundle; new=$(cat "$from/VERSION"); prefix=$(cat "$from/IMAGE_PREFIX"); fi
  old=$(get_env DEPLOYOS_VERSION); old_prefix=$(get_env DEPLOYOS_IMAGE_PREFIX)
  log "Upgrading from $old to $new"
  "$ROOT/scripts/backup.sh"
  rm -rf /opt/deployos.previous; cp -a "$ROOT" /opt/deployos.previous
  restore_previous() {
    log "The upgrade failed, so $old is started again"
    copy_bundle /opt/deployos.previous; set_env DEPLOYOS_VERSION "$old"; set_env DEPLOYOS_IMAGE_PREFIX "$old_prefix"; . "$ROOT/scripts/lib.sh"; render_edge; compose up -d --remove-orphans >/dev/null || true
    wait_for 120 "$old is running" api_ready || die "$old did not start either. Restore the backup above with: deployos restore FILE"
    die "The upgrade was undone. Migrations only add to the database, so $old keeps working with it."
  }
  copy_bundle "$from"; . "$ROOT/scripts/lib.sh"; set_env DEPLOYOS_VERSION "$new"; set_env DEPLOYOS_IMAGE_PREFIX "$prefix"
  get_images "$source" || restore_previous
  render_edge || restore_previous
  compose run --rm migrate || restore_previous
  # Apps keep running: only DeployOS itself is replaced.
  compose up -d --remove-orphans >/dev/null || restore_previous
  wait_for 120 "Control plane is ready" api_ready || restore_previous
  wait_for 120 "This server is connected" agent_ready || restore_previous
  compose restart traefik >/dev/null
  wait_for 180 "All services are healthy" all_ready || note "Some services are not healthy yet. Check with: deployos status"
  log "DeployOS $new is running"
  note "If you have more servers, upgrade their agents too: docs/UPGRADING.md"
}
main "$@"
