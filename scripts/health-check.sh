#!/usr/bin/env bash
# Reports whether DeployOS works. Exits with 1 if something is wrong, so it can be used from cron or a monitor.
set -uo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"; need_root; need_install
bad=0
check() { local name=$1; shift; if "$@" >/dev/null 2>&1; then printf '  ok    %s\n' "$name"; else printf '  FAIL  %s\n' "$name"; bad=1; fi; }
running() { local s; s=$(docker inspect -f '{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{else}}healthy{{end}}' "$(compose ps -aq "$1")"); [ "$s" = "true healthy" ]; }
edge() { local url port=80; url=$(get_env PUBLIC_URL); [ "${url%%:*}" = http ] || port=443; curl -fsS -m 10 --resolve "${url#*://}:$port:127.0.0.1" "$url/api/v1/auth/status"; }
disk() { [ "$(df -P /var | awk 'NR==2{print int($5)}')" -lt 90 ]; }
for s in $(compose config --services | grep -vE '^(migrate|storage-permissions)$' | sort); do check "$s is running" running "$s"; done
check "Control plane answers" api_ready
check "Agent is connected" agent_ready
check "Dashboard address works through the proxy" edge
check "Disk is less than 90% full" disk
if [ $bad = 0 ]; then echo "DeployOS is healthy."; else echo "Something is wrong. Look at: deployos logs <service>"; fi
exit $bad
