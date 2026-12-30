#!/usr/bin/env bash
# The deployos command.
set -euo pipefail
DIR=$(dirname "$(readlink -f "$0")"); . "$DIR/lib.sh"
command=${1:-help}; shift || true
case $command in
  status) exec "$DIR/health-check.sh" "$@";;
  backup|restore|upgrade|uninstall) exec "$DIR/$command.sh" "$@";;
  up) need_root; need_install; render_edge; compose up -d --remove-orphans "$@"; compose restart traefik >/dev/null;;
  logs) need_root; need_install; compose logs -f --tail 100 "$@";;
  compose) need_root; need_install; compose "$@";;
  *) echo "Usage: deployos status | up | logs [service] | backup | restore FILE | upgrade | uninstall | compose ...";;
esac
