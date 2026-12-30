#!/usr/bin/env bash
# Connects this server to a DeployOS control plane. Copy the full command from Servers > Add server.
# Usage: worker-install.sh --url URL --token TOKEN [--roles build,runtime] [--address PRIVATE_IP] [--name NAME] [--image IMAGE]
# To upgrade a connected server: worker-install.sh --upgrade [--image IMAGE]
set -euo pipefail
DEFAULT_IMAGE=
CONF=/etc/deployos-worker
die() { printf '\nError: %s\n' "$*" >&2; exit 1; }
get_image() { docker image inspect "$1" >/dev/null 2>&1 || docker pull -q "$1" >/dev/null || die "Could not get $1. If you built DeployOS from source, copy the image here first: docker save $1 | ssh THIS_SERVER docker load"; }
start_agent() {
  docker rm -f deployos-agent >/dev/null 2>&1 || true
  docker run -d --name deployos-agent --restart unless-stopped --network host --security-opt no-new-privileges:true --log-opt max-size=20m --log-opt max-file=3 \
    --env-file $CONF/worker.env -v /var/run/docker.sock:/var/run/docker.sock -v /var/lib/deployos-worker:/var/lib/deployos -v $CONF/docker:/etc/deployos/docker:ro "$1" >/dev/null
  for _ in $(seq 45); do ! curl -fsS -m 3 http://127.0.0.1:4100/ >/dev/null 2>&1 || return 0; sleep 2; done
  docker logs --tail 30 deployos-agent; return 1
}
# get.docker.com does not know AlmaLinux and Rocky Linux, so those use Docker's CentOS packages.
install_docker() {
  local id; id=$(. /etc/os-release; echo "$ID")
  case $id in
    almalinux|rocky|ol)
      dnf -y -q install dnf-plugins-core >/dev/null
      dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo >/dev/null
      dnf -y -q install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin iptables-nft >/dev/null;;
    *) curl -fsSL https://get.docker.com -o "$1"; sh "$1" >/dev/null;;
  esac
}
main() {
  local url='' token='' roles=build,runtime address='' name='' image=$DEFAULT_IMAGE upgrade='' mem script
  while [ $# -gt 0 ]; do case $1 in --upgrade) upgrade=1; shift; continue;; --url) url=$2;; --token) token=$2;; --roles) roles=$2;; --address) address=$2;; --name) name=$2;; --image) image=$2;; *) die "Unknown option: $1";; esac; shift 2; done
  [ "$(id -u)" = 0 ] || die "Run this as root, for example with sudo."
  [ "$(uname -s)" = Linux ] || die "This needs Linux."
  [ -n "$image" ] || die "Pass --image with the agent image of your DeployOS version."
  if [ -n "$upgrade" ]; then [ -f $CONF/worker.env ] || die "This server is not connected yet."; get_image "$image"; start_agent "$image" || die "The new agent did not connect."; echo "==> The agent now runs $image"; return 0; fi
  [ -n "$url" ] && [ -n "$token" ] || die "Copy the full command from Servers > Add server."
  [ ! -f $CONF/worker.env ] || die "This server is already connected. Run worker-remove.sh first."
  curl -fsS -m 15 "$url/api/v1/auth/status" >/dev/null || die "This server cannot reach $url."
  # App ports carry plain HTTP between the proxy and this server, so they must not be on a public address.
  address=${address:-$(ip -4 -o addr show scope global | awk '$2 !~ /^(docker|br-|veth)/ {split($4,a,"/"); print a[1]}' | grep -E '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.)' | head -1 || true)}
  [ -n "$address" ] || die "No private address was found. Connect this server and the main server with a private network or a VPN such as WireGuard, then pass --address."
  if ! command -v docker >/dev/null; then echo "==> Installing Docker"; script=$(mktemp); install_docker "$script"; fi
  command -v iptables >/dev/null || die "Install iptables first."
  systemctl enable --now docker >/dev/null 2>&1 || true
  [ "$(docker version -f '{{.Server.Version}}' | cut -d. -f1)" -ge 26 ] || die "Docker 26 or newer is needed."
  get_image "$image"

  name=${name:-$(uname -n | cut -d. -f1)}
  echo "==> Connecting as $name on $address"
  install -d -m 700 $CONF $CONF/docker /var/lib/deployos-worker
  [ -f $CONF/docker/config.json ] || echo '{}' > $CONF/docker/config.json
  mem=$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo)
  ( umask 077; cat > $CONF/worker.env <<EOF
CONTROL_PLANE_URL=$url
AGENT_TOKEN=$token
AGENT_NAME=$name
AGENT_ROLES=$roles
ADVERTISE_ADDRESS=$address
BUILD_CPUS=$(( $(nproc) > 2 ? $(nproc) - 1 : 1 ))
BUILD_MEMORY_MB=$(( mem / 2 ))
DOCKER_CONFIG=/etc/deployos/docker
BUILDX_CONFIG=/var/lib/deployos/buildx
EOF
  )
  # The same rule as on the main server: containers must not reach cloud metadata services.
  cat > /etc/systemd/system/deployos-firewall.service <<'EOF'
[Unit]
Description=DeployOS container network rules
After=docker.service
PartOf=docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'iptables -w -C DOCKER-USER -d 169.254.0.0/16 -j REJECT 2>/dev/null || iptables -w -I DOCKER-USER -d 169.254.0.0/16 -j REJECT'
[Install]
WantedBy=docker.service
EOF
  systemctl daemon-reload; systemctl enable deployos-firewall >/dev/null 2>&1; systemctl restart deployos-firewall
  start_agent "$image" || { docker rm -f deployos-agent >/dev/null; rm -f /etc/deployos-worker/worker.env; die "The agent did not connect."; }
  sed -i 's/^AGENT_TOKEN=.*/AGENT_TOKEN=/' $CONF/worker.env
  echo "==> Connected. The server now shows in the dashboard."
  echo "    Allow TCP ports 20000-29999 on $address from the main server only."
}
main "$@"
