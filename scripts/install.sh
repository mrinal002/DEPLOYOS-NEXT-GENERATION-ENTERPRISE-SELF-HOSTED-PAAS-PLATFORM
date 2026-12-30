#!/usr/bin/env bash
# Installs DeployOS on one Linux server.
# Usage: install.sh [--domain deploy.example.com] [--apps-domain apps.example.com] [--email you@example.com] [--http] [--no-monitoring]
# --http serves plain HTTP on an address made from the server's IP. Use it only for testing.
set -euo pipefail
# The release build fills this in. In a source checkout it stays empty and images are built here.
BUNDLE_URL=${DEPLOYOS_BUNDLE_URL:-}
stop() { printf '\nError: %s\n' "$*" >&2; exit 1; }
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
  local domain='' apps='' email='' http='' monitoring=auto ip tool source='' from
  while [ $# -gt 0 ]; do case $1 in
    --domain) domain=$2; shift 2;; --apps-domain) apps=$2; shift 2;; --email) email=$2; shift 2;;
    --http) http=1; shift;; --no-monitoring) monitoring=no; shift;; --monitoring) monitoring=yes; shift;;
    *) stop "Unknown option: $1";; esac; done
  [ "$(id -u)" = 0 ] || stop "Run this as root, for example with sudo."

  echo "==> 1. Checking the system"
  [ "$(uname -s)" = Linux ] || stop "DeployOS needs Linux."
  case $(uname -m) in x86_64|aarch64|arm64) ;; *) stop "Only 64-bit x86 and ARM servers are supported.";; esac
  command -v systemctl >/dev/null || stop "DeployOS needs a distribution with systemd."
  for tool in curl openssl tar sed awk ss ip sha256sum; do command -v $tool >/dev/null || stop "Install $tool first."; done

  work=$(mktemp -d); started='' finished=''
  trap 'rm -rf "${work:?}"; if [ -n "$started" ] && [ -z "$finished" ]; then echo "The installation is incomplete. Remove it before you try again: deployos uninstall --delete-data" >&2; fi' EXIT
  from=$(cd "$(dirname "${BASH_SOURCE[0]:-/nonexistent/x}")/.." 2>/dev/null && pwd || true)
  if [ -n "$from" ] && [ -f "$from/pnpm-workspace.yaml" ]; then source=$from
  elif [ -n "$from" ] && [ -f "$from/docker-compose.yml" ] && [ -f "$from/VERSION" ]; then :
  else
    [ -n "$BUNDLE_URL" ] || stop "This copy of install.sh has no download address. Use the one from a release, or run it from a source checkout."
    echo "    Downloading $BUNDLE_URL"
    curl -fsSL "$BUNDLE_URL" -o "$work/b.tgz"; curl -fsSL "$BUNDLE_URL.sha256" -o "$work/b.sha256"
    [ "$(cut -d' ' -f1 "$work/b.sha256")" = "$(sha256sum "$work/b.tgz" | cut -d' ' -f1)" ] || stop "The download does not match its checksum."
    mkdir "$work/bundle"; tar -xzf "$work/b.tgz" -C "$work/bundle"; from=$work/bundle
  fi
  . "$from/scripts/lib.sh"
  [ ! -f "$ENV_FILE" ] || die "DeployOS is already installed. Use 'deployos upgrade', or 'deployos uninstall' first."

  log "2. Checking resources"
  local mem disk port d; mem=$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo); disk=$(df -Pm /var | awk 'NR==2{print $4}')
  note "$(nproc) CPUs, $mem MB memory, $disk MB free disk"
  [ "$mem" -ge 1800 ] || die "At least 2 GB of memory is needed. 4 GB or more is recommended."
  [ "$disk" -ge 15000 ] || die "At least 15 GB of free disk space is needed."
  for port in 80 443 3001 4000 4001 4100 8082 9000; do ! ss -Hltn "sport = :$port" | grep -q . || die "Port $port is already in use."; done
  if [ $monitoring = auto ]; then if [ "$mem" -ge 3800 ]; then monitoring=yes; else monitoring=no; note "Monitoring is off, because it needs about 1 GB more memory."; fi; fi

  log "3. Checking Docker"
  if ! command -v docker >/dev/null; then note "Installing Docker from docker.com"; install_docker "$work/docker.sh"; fi
  command -v iptables >/dev/null || die "Install iptables first."
  systemctl enable --now docker >/dev/null 2>&1 || true
  docker compose version >/dev/null 2>&1 || die "The Docker Compose plugin is missing."
  docker buildx version >/dev/null 2>&1 || die "The Docker Buildx plugin is missing."
  [ "$(docker version -f '{{.Server.Version}}' | cut -d. -f1)" -ge 26 ] || die "Docker 26 or newer is needed."
  note "Docker $(docker version -f '{{.Server.Version}}')"

  ip=$(curl -4fsS -m 10 https://checkip.amazonaws.com 2>/dev/null || ip route get 1.1.1.1 | sed -n 's/.*src \([0-9.]*\).*/\1/p')
  local scheme=https
  if [ -n "$http" ]; then scheme=http; domain=${domain:-$ip.sslip.io}; apps=${apps:-apps.$ip.sslip.io}
  else
    domain=${domain:-$(ask "Domain for the dashboard, for example deploy.example.com")}
    [ -n "$domain" ] || die "Pass --domain, or --http to try DeployOS without one."
    apps=${apps:-$(ask "Domain for apps. Point *.<this domain> at this server" "apps.${domain#*.}")}
    email=${email:-$(ask "Email for certificate notices")}
    [[ $email =~ ^[^[:space:]\"]+@[^[:space:]\"]+$ ]] || die "Let's Encrypt needs an email address. Pass --email."
  fi
  for d in "$domain" "$apps"; do [[ $d =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || die "$d is not a valid lowercase domain."; done
  [ "$domain" != "$apps" ] || die "The dashboard and apps need different domains."
  if [ -z "$http" ]; then for d in "$domain" "check-dns.$apps"; do [ "$(getent ahostsv4 "$d" | awk 'NR==1{print $1}')" = "$ip" ] || note "Warning: $d does not point to $ip yet. Certificates are issued once it does."; done; fi

  log "4. Creating folders"
  started=1
  install -d -m 700 "$ETC" "$BACKUPS"; install -d -m 755 "$DATA"; install -d -m 700 "$DATA/agent"
  copy_bundle "$from"

  log "5. Generating secrets"
  local pg redis version prefix profiles=''; pg=$(secret 24); redis=$(secret 24)
  if [ -n "$source" ]; then version=source-$(date +%Y%m%d%H%M%S); prefix=deployos; else version=$(cat "$from/VERSION"); prefix=$(cat "$from/IMAGE_PREFIX"); fi
  [ $monitoring = no ] || profiles=monitoring
  ( umask 077; cat > "$ENV_FILE" <<EOF
# DeployOS settings. .env.example in the source describes every option. After a change run: deployos up
DEPLOYOS_VERSION=$version
DEPLOYOS_IMAGE_PREFIX=$prefix
COMPOSE_PROFILES=$profiles
PUBLIC_URL=$scheme://$domain
PLATFORM_DOMAIN=$apps
APP_SCHEME=$scheme
PUBLIC_IP=$ip
EDGE_TLS_ADDRESS=host.docker.internal:443
CERT_RESOLVER=$( [ -n "$http" ] || echo letsencrypt)
ACME_EMAIL=$email
ALLOW_REGISTRATION=false
POSTGRES_PASSWORD=$pg
DATABASE_URL=postgresql://deployos:$pg@postgres:5432/deployos?connection_limit=20
REDIS_PASSWORD=$redis
REDIS_URL=redis://:$redis@redis:6379/0
JWT_SECRET=$(secret)
INTERNAL_TOKEN=$(secret)
ENCRYPTION_KEYS=v1:$(openssl rand -base64 32)
SETUP_TOKEN=$(secret 16)
S3_ENDPOINT=http://storage:9000
S3_PUBLIC_ENDPOINT=$scheme://storage.$apps
S3_BUCKET=deployos
S3_ACCESS_KEY=$(secret 10)
S3_SECRET_KEY=$(secret 24)
GRAFANA_PASSWORD=$(secret 12)
BUILD_CPUS=$(( $(nproc) > 2 ? $(nproc) / 2 : 1 ))
BUILD_MEMORY_MB=$(( mem / 2 ))
EOF
  )
  log "6. Writing the configuration"
  render_edge
  log "7. Setting up the network"
  "$ROOT/scripts/firewall.sh" install
  if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then ufw allow 80,443/tcp >/dev/null; note "Opened ports 80 and 443 in ufw"; fi
  log "8. Getting images. This can take a few minutes"
  get_images "$source" || die "The images are not available."
  compose up -d --wait postgres redis >/dev/null
  log "9. Creating the database tables"
  compose run --rm migrate
  log "10. Starting DeployOS"
  compose up -d api dashboard traefik storage >/dev/null
  log "11. Checking health"
  wait_for 120 "Control plane is ready" api_ready || { compose logs --tail 40 api; die "The control plane did not start."; }
  connect_agent
  compose up -d >/dev/null
  wait_for 180 "All services are healthy" all_ready || { "$ROOT/scripts/health-check.sh" || true; die "Some services did not become healthy."; }

  log "12. Create the first administrator"
  note "Open $scheme://$domain/setup"
  note "Setup token: $(get_env SETUP_TOKEN)"
  finished=1
  log "13. DeployOS $version is installed"
  note "Settings: $ENV_FILE. Back up this file, because it holds the encryption key."
  note "Commands: deployos status | logs | up | backup | restore | upgrade | uninstall"
  [ $monitoring = no ] || note "Grafana: ssh -L 3001:127.0.0.1:3001 root@$ip, then http://localhost:3001 as admin. The password is GRAFANA_PASSWORD in the settings."
  [ -z "$http" ] || note "Warning: this test setup uses plain HTTP. Do not use it for real accounts or secrets."
}
main "$@"
