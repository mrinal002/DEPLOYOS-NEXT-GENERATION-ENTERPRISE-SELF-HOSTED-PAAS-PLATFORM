#!/usr/bin/env bash
# Keeps apps and builds away from cloud metadata services, which can hand out credentials for the server. Usage: firewall.sh install|apply|remove
set -euo pipefail
UNIT=/etc/systemd/system/deployos-firewall.service
SELF=$(readlink -f "$0")
rule() { iptables -w "$1" DOCKER-USER -d 169.254.0.0/16 -j REJECT 2>/dev/null; }
case ${1:-} in
  apply) iptables -w -n -L DOCKER-USER >/dev/null 2>&1 || iptables -w -N DOCKER-USER; rule -C || rule -I;;
  remove) while rule -D; do :; done; systemctl disable --now deployos-firewall >/dev/null 2>&1 || true; rm -f /etc/systemd/system/deployos-firewall.service; systemctl daemon-reload;;
  install)
    cat > "$UNIT" <<EOF
[Unit]
Description=DeployOS container network rules
After=docker.service
PartOf=docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/bash $SELF apply
[Install]
WantedBy=docker.service
EOF
    systemctl daemon-reload; systemctl enable deployos-firewall >/dev/null 2>&1; systemctl restart deployos-firewall; echo "    Blocked cloud metadata addresses for containers";;
  *) echo "Usage: firewall.sh install|apply|remove" >&2; exit 2;;
esac
