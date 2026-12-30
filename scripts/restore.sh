#!/usr/bin/env bash
# Restores a backup made with backup.sh, also on a new server after install.sh. Usage: restore.sh FILE [--yes]
set -euo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"; need_root; need_install
file=''; for a in "$@"; do case $a in --yes) ASSUME_YES=1;; *) file=$a;; esac; done
[ -f "$file" ] || die "Usage: restore.sh FILE [--yes]"
work=$(mktemp -d "$BACKUPS/.restore.XXXXXX"); trap 'rm -rf "${work:?}"' EXIT
tar -C "$work" -xf "$file"; (cd "$work" && sha256sum --quiet -c SHA256SUMS) || die "The backup is damaged."
[ -s "$work/database.dump" ] || die "This is not a DeployOS backup."
confirm restore "This replaces the DeployOS database and settings on this server with the backup from version $(cat "$work/version")."
log "Restoring"
compose stop api agent traefik storage >/dev/null 2>&1 || true
version=$(get_env DEPLOYOS_VERSION); prefix=$(get_env DEPLOYOS_IMAGE_PREFIX); profiles=$(get_env COMPOSE_PROFILES)
tar -C "$ETC" -xzf "$work/settings.tar.gz"
# Keep the installed version. Migrations bring an older database up to date.
set_env DEPLOYOS_VERSION "$version"; set_env DEPLOYOS_IMAGE_PREFIX "$prefix"; set_env COMPOSE_PROFILES "$profiles"
compose up -d --wait postgres redis >/dev/null
psql() { compose exec -T postgres psql -v ON_ERROR_STOP=1 -q -U deployos "$@"; }
psql -d postgres -c "ALTER USER deployos PASSWORD '$(get_env POSTGRES_PASSWORD)'" -c 'DROP DATABASE IF EXISTS deployos WITH (FORCE)' -c 'CREATE DATABASE deployos'
compose exec -T postgres pg_restore -U deployos -d deployos --no-owner --exit-on-error < "$work/database.dump"
for v in acme storage; do [ ! -f "$work/$v.tar.gz" ] || docker run --rm -i --network none -v "deployos_$v:/v" alpine:3.22 sh -c 'find /v -mindepth 1 -delete && tar -C /v -xzf -' < "$work/$v.tar.gz"; done
# Queued events belong to the replaced database.
compose exec -T redis redis-cli FLUSHALL >/dev/null
render_edge; compose run --rm migrate; compose up -d >/dev/null; compose restart traefik >/dev/null
wait_for 120 "Control plane is ready" api_ready || die "The control plane did not start. Look at: deployos logs api"
if ! wait_for 60 "This server is connected" agent_ready; then
  # On a new server the restored database does not know this agent, so it registers again.
  log "Connecting this server again"
  compose stop agent >/dev/null; rm -f /var/lib/deployos/agent/agent.json
  connect_agent
  note "Remove the old server in the dashboard, then deploy each service again."
fi
wait_for 180 "All services are healthy" all_ready || note "Some services are not healthy yet. Check with: deployos status"
note "Restored $file"
