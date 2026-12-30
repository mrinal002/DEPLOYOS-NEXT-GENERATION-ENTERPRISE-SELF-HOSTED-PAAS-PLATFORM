# Shared by the scripts in this folder. Not meant to be run on its own.
# These paths are fixed on purpose: scripts delete folders below them.
ROOT=/opt/deployos
ETC=/etc/deployos
DATA=/var/lib/deployos
BACKUPS=/var/backups/deployos
ENV_FILE=$ETC/deployos.env

log() { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() { printf '\nError: %s\n' "$*" >&2; exit 1; }
need_root() { [ "$(id -u)" = 0 ] || die "Run this as root, for example with sudo."; }
need_install() { [ -f "$ENV_FILE" ] || die "DeployOS is not installed here ($ENV_FILE is missing)."; }
secret() { openssl rand -hex "${1:-32}"; }
compose() { docker compose --project-directory "$ROOT" -f "$ROOT/docker-compose.yml" --env-file "$ENV_FILE" "$@"; }

get_env() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 | sed "s/^'\(.*\)'\$/\1/"; }
# Replaces or adds one setting and keeps the file private.
set_env() {
  local new; new=$(mktemp "$ETC/.env.XXXXXX"); chmod 600 "$new"
  grep -v "^$1=" "$ENV_FILE" > "$new" || true
  printf '%s=%s\n' "$1" "$2" >> "$new"
  mv "$new" "$ENV_FILE"
}

ask() { # question, default
  local answer=''
  if { : < /dev/tty; } 2>/dev/null; then printf '%s%s: ' "$1" "${2:+ [$2]}" > /dev/tty; read -r answer < /dev/tty || true; fi
  printf '%s' "${answer:-${2:-}}"
}
confirm() { # word to type, warning
  [ "${ASSUME_YES:-}" = 1 ] && return 0
  printf '%s\n' "$2"
  [ "$(ask "Type $1 to continue")" = "$1" ] || die "Nothing was changed."
}

# Writes the proxy settings from the current configuration. Traefik takes routes for apps from the API.
render_edge() {
  local host domain scheme token email entry tls='' redirect='' resolver='' hsts=0
  host=$(get_env PUBLIC_URL); scheme=${host%%://*}; host=${host#*://}; domain=$(get_env PLATFORM_DOMAIN); token=$(get_env INTERNAL_TOKEN); email=$(get_env ACME_EMAIL)
  if [ "$scheme" = https ]; then
    entry=websecure; hsts=15552000; tls=$'\n      tls: { certResolver: letsencrypt }'
    redirect=$'\n    http: { redirections: { entryPoint: { to: websecure, scheme: https } } }'
    resolver=$'\ncertificatesResolvers:\n  letsencrypt:\n    acme:\n      email: "'$email$'"\n      storage: /acme/acme.json\n      httpChallenge: { entryPoint: web }'
  else entry=web; fi
  mkdir -p "$ETC/traefik" "$ETC/public" "$ETC/secrets" "$ETC/docker"
  ( umask 077; cat > "$ETC/traefik/traefik.yml" <<EOF
# Written by DeployOS. Changes are lost on the next upgrade.
global: { checkNewVersion: false, sendAnonymousUsage: false }
log: { level: INFO }
ping: { entryPoint: ops }
entryPoints:
  ops: { address: "127.0.0.1:8082" }
  web:
    address: ":80"$redirect
  websecure:
    address: ":443"
    transport: { respondingTimeouts: { readTimeout: 600s } }
providers:
  file: { filename: /etc/traefik/dynamic.yml, watch: true }
  http:
    endpoint: http://127.0.0.1:4000/internal/traefik
    pollInterval: 2s
    headers: { x-internal-token: "$token" }$resolver
EOF
  cat > "$ETC/traefik/dynamic.yml" <<EOF
# Written by DeployOS. Changes are lost on the next upgrade.
http:
  routers:
    api:
      rule: "Host(\`$host\`) && (PathPrefix(\`/api/\`) || PathPrefix(\`/agent/\`))"
      priority: 100
      entryPoints: [$entry]
      service: api$tls
    dashboard:
      rule: "Host(\`$host\`)"
      priority: 50
      entryPoints: [$entry]
      middlewares: [headers]
      service: dashboard$tls
    storage:
      rule: "Host(\`storage.$domain\`)"
      priority: 100
      entryPoints: [$entry]
      service: storage$tls
  middlewares:
    headers: { headers: { stsSeconds: $hsts } }
  services:
    api: { loadBalancer: { servers: [{ url: "http://127.0.0.1:4000" }] } }
    dashboard: { loadBalancer: { servers: [{ url: "http://127.0.0.1:4001" }] } }
    storage: { loadBalancer: { servers: [{ url: "http://127.0.0.1:9000" }] } }
EOF
  )
  # The installer script for extra servers is served by the dashboard and names the image this version uses.
  sed "s|^DEFAULT_IMAGE=.*|DEFAULT_IMAGE=$(get_env DEPLOYOS_IMAGE_PREFIX)/agent:$(get_env DEPLOYOS_VERSION)|" "$ROOT/scripts/worker-install.sh" > "$ETC/public/worker-install.sh"
  cp "$ROOT/scripts/worker-remove.sh" "$ETC/public/worker-remove.sh"
  chmod 755 "$ETC/public"; chmod 644 "$ETC/public"/*
  printf '%s' "$token" > "$ETC/secrets/metrics-token"; chmod 444 "$ETC/secrets/metrics-token"
  [ -f "$ETC/docker/config.json" ] || echo '{}' > "$ETC/docker/config.json"
}

wait_for() { # seconds, description, command...
  local end=$((SECONDS + $1)) what=$2; shift 2
  until "$@" >/dev/null 2>&1; do [ $SECONDS -lt $end ] || return 1; sleep 2; done
  note "$what"
}
api_ready() { curl -fsS -m 5 http://127.0.0.1:4000/health/ready; }
all_ready() { "$ROOT/scripts/health-check.sh"; }
agent_ready() { curl -fsS -m 5 http://127.0.0.1:4100/; }

# Gives this server's agent a one-time token. It is blanked again once the agent has registered.
connect_agent() {
  set_env LOCAL_AGENT_NAME "$(uname -n | cut -d. -f1)"
  set_env LOCAL_AGENT_TOKEN "$(compose exec -T api node dist/infrastructure/cli.js server-token "$(get_env LOCAL_AGENT_NAME)" build,runtime)"
  compose up -d agent >/dev/null
  wait_for 120 "This server is connected" agent_ready || { compose logs --tail 40 agent; die "The agent did not connect."; }
  set_env LOCAL_AGENT_TOKEN ''
}
# Builds from a source tree when there is one, otherwise downloads the published images.
get_images() { # source directory or empty
  local prefix version target; prefix=$(get_env DEPLOYOS_IMAGE_PREFIX); version=$(get_env DEPLOYOS_VERSION)
  if [ -n "$1" ]; then
    for target in api agent dashboard; do note "Building $target"; docker buildx build --load -q -f "$1/infrastructure/docker/Dockerfile" --target "$target" -t "$prefix/$target:$version" "$1" >/dev/null || return 1; done
    compose pull -q postgres redis storage storage-permissions traefik
  else compose pull -q; fi
}
copy_bundle() { # from
  mkdir -p "$ROOT"
  rm -rf "${ROOT:?}/infrastructure" "${ROOT:?}/scripts"
  cp "$1/docker-compose.yml" "$ROOT/"; cp -r "$1/infrastructure" "$1/scripts" "$ROOT/"
  chmod +x "$ROOT"/scripts/*.sh; ln -sf "$ROOT/scripts/deployos.sh" /usr/local/bin/deployos
}
# Downloads a release and checks it against its published checksum before unpacking.
fetch_bundle() { # url, directory
  curl -fsSL "$1" -o "$2/bundle.tar.gz" || die "Could not download $1"
  curl -fsSL "$1.sha256" -o "$2/bundle.sha256" || die "Could not download the checksum for $1"
  [ "$(cut -d' ' -f1 "$2/bundle.sha256")" = "$(sha256sum "$2/bundle.tar.gz" | cut -d' ' -f1)" ] || die "The download does not match its checksum."
  mkdir -p "$2/bundle"; tar -xzf "$2/bundle.tar.gz" -C "$2/bundle"
}
