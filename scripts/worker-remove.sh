#!/usr/bin/env bash
# Disconnects this server from DeployOS. In the dashboard, drain it first and remove it afterwards. Usage: worker-remove.sh [--delete-data] [--yes]
# Without --delete-data, database and volume contents stay on this server.
set -euo pipefail
managed() { # kind, options for rm, options for ls: removes only what carries the DeployOS label
  local ids; ids=$(docker "$1" ls -q $3 --filter label=deployos.managed=true | sort -u)
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker "$1" rm $2 $ids >/dev/null
}
main() {
  local delete='' yes='' answer=''; for a in "$@"; do case $a in --delete-data) delete=1;; --yes) yes=1;; *) echo "Unknown option: $a" >&2; exit 2;; esac; done
  [ "$(id -u)" = 0 ] || { echo "Run this as root." >&2; exit 1; }
  [ -d /etc/deployos-worker ] || { echo "This server is not a DeployOS worker." >&2; exit 1; }
  if [ -z "$yes" ]; then echo "This stops every app and database DeployOS runs on this server.${delete:+ Their data is deleted and cannot be recovered.}"; printf 'Type remove to continue: '; read -r answer < /dev/tty; [ "$answer" = remove ] || { echo "Nothing was changed."; exit 1; }; fi
  docker stop -t 30 deployos-agent >/dev/null 2>&1 || true; docker rm -f deployos-agent >/dev/null 2>&1 || true
  managed container -f -a; managed network '' ''; managed image -f ''; [ -z "$delete" ] || managed volume -f ''
  docker buildx rm deployos >/dev/null 2>&1 || true; docker rm -fv buildx_buildkit_deployos0 >/dev/null 2>&1 || true
  systemctl disable --now deployos-firewall >/dev/null 2>&1 || true; rm -f /etc/systemd/system/deployos-firewall.service; systemctl daemon-reload
  rm -rf /etc/deployos-worker /var/lib/deployos-worker
  echo "Disconnected."
}
main "$@"
