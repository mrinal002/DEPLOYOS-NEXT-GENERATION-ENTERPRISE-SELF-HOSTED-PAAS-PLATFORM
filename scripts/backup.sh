#!/usr/bin/env bash
# Saves the DeployOS database, settings and certificates. Usage: backup.sh [--with-storage] [--keep 14]
# --with-storage adds object storage, which holds backups of apps' databases and volumes.
# App volumes and databases themselves are not included. Back those up from the dashboard.
set -euo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"; need_root; need_install
storage='' keep=14
while [ $# -gt 0 ]; do case $1 in --with-storage) storage=1; shift;; --keep) keep=$2; shift 2;; *) die "Unknown option: $1";; esac; done
[[ $keep =~ ^[1-9][0-9]*$ ]] || die "--keep needs a number above 0."
umask 077; mkdir -p "$BACKUPS"; work=$(mktemp -d "$BACKUPS/.work.XXXXXX"); trap 'rm -rf "${work:?}"' EXIT
volume() { docker run --rm --network none -v "deployos_$1:/v:ro" alpine:3.22 tar -C /v -czf - . > "$work/$1.tar.gz"; }
log "Backing up"
compose exec -T postgres pg_dump -U deployos -d deployos -Fc > "$work/database.dump"
compose exec -T postgres pg_restore --list < "$work/database.dump" > /dev/null || die "The database dump is not readable."
tar -C "$ETC" -czf "$work/settings.tar.gz" .
volume acme
[ -z "$storage" ] || volume storage
get_env DEPLOYOS_VERSION > "$work/version"
(cd "$work" && sha256sum -- * > SHA256SUMS)
file=$BACKUPS/deployos-$(date +%Y%m%d-%H%M%S).tar
tar -C "$work" -cf "$file.part" . && mv "$file.part" "$file"
find "$BACKUPS" -maxdepth 1 -type f -name 'deployos-*.tar' -printf '%f\n' | sort -r | tail -n +$((keep + 1)) | while read -r old; do rm -f "${BACKUPS:?}/${old:?}"; done
note "Saved $file ($(du -h "$file" | cut -f1))"
note "It contains the encryption key. Copy it to another machine and keep it private."
