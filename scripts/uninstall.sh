#!/usr/bin/env bash
# Removes DeployOS. Apps, databases, settings and backups are kept unless --delete-data is given. Usage: uninstall.sh [--delete-data] [--yes]
set -euo pipefail
managed() { # kind, options for rm, options for ls: removes only what carries the DeployOS label
  local ids; ids=$(docker "$1" ls -q $3 --filter label=deployos.managed=true | sort -u)
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker "$1" rm $2 $ids >/dev/null
}
main() {
  . "$(dirname "$(readlink -f "$0")")/lib.sh"; need_root; need_install
  local delete=''; for a in "$@"; do case $a in --delete-data) delete=1;; --yes) ASSUME_YES=1;; *) die "Unknown option: $a";; esac; done
  if [ -z "$delete" ]; then
    confirm uninstall "This stops DeployOS. Apps keep running but lose their public addresses. All data is kept."
    compose --profile monitoring down --remove-orphans; rm -f /usr/local/bin/deployos
    log "Done. To start it again: /opt/deployos/scripts/deployos.sh up"; return 0
  fi
  confirm "delete everything" "This deletes DeployOS, every app and every database it runs on this server, and all their data. It cannot be undone. Backups in $BACKUPS are kept."
  log "Removing DeployOS"
  compose --profile monitoring down -v --remove-orphans
  managed container -fv -a; managed volume -f ''; managed image -f ''; managed network '' ''
  docker buildx rm deployos >/dev/null 2>&1 || true; docker rm -fv buildx_buildkit_deployos0 >/dev/null 2>&1 || true; docker volume rm buildx_buildkit_deployos0_state >/dev/null 2>&1 || true
  "$ROOT/scripts/firewall.sh" remove
  rm -rf /etc/deployos /var/lib/deployos /opt/deployos.previous /usr/local/bin/deployos /opt/deployos
  log "Done"
}
main "$@"
