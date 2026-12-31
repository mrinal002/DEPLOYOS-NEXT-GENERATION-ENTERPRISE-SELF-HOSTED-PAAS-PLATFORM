import {
  NETWORK_SUBNET,
  interpolate,
  looksSecret,
  type StackReport,
  type StackService,
  type StackVariable,
} from '@deployos/contracts';
import { parse as parseYaml } from 'yaml';
import type { RepoFiles } from './index.js';

type Map_ = Record<string, unknown>;
type Raw = {
  image?: string;
  build?: { context?: string; dockerfile?: string; target?: string; args?: unknown };
  environment: Record<string, string>;
  ports: unknown[];
  volumes: unknown[];
  depends_on: Record<string, string>;
  [k: string]: unknown;
};
const FILE = /^(?:([\w-]+)\.)?(?:docker-)?compose(?:[.-]([\w.-]+))?\.ya?ml$/;
const tagOf = (path: string) => {
  const m = FILE.exec(path.split('/').pop()!);
  return m?.[1] ?? m?.[2] ?? '';
};
/** Names repositories give the example of their settings. The best one comes last. */
const TEMPLATES = [
  'env.example',
  'example.env',
  '.env.dist',
  '.env.production',
  '.env.template',
  '.env.sample',
  '.env.example',
  '.env',
];
/** Files for a developer's own computer, for tests or for demonstrations. */
const NOT_LIVE =
  /(^|[.-])(dev|develop|development|local|test|tests|testing|e2e|ci|demo|debug|override|example|sample)($|[.-])/i;
const isMap = (v: unknown): v is Map_ => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const text = (v: unknown) => (v === null || v === undefined ? '' : String(v));

/** `KEY: value` and `- KEY=value` mean the same. A key without a value is passed through from the settings. */
function pairs(v: unknown): Record<string, string> {
  const own = (k: string) => `\${${k}}`;
  if (isMap(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x === null ? own(k) : text(x)]));
  return Object.fromEntries(
    list(v).map((x) => {
      const s = text(x),
        i = s.indexOf('=');
      return i < 0 ? [s, own(s)] : [s.slice(0, i), s.slice(i + 1)];
    }),
  );
}
/** Splits a command line the way a shell does, without expanding anything. */
export function words(v: unknown): string[] | null {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map(text);
  const out: string[] = [];
  let word = '',
    quote = '',
    open = false;
  const s = text(v);
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && /["\\$`]/.test(s[i + 1] ?? '')) word += s[++i];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      open = true;
    } else if (c === '\\' && i + 1 < s.length) {
      word += s[++i];
      open = true;
    } else if (/\s/.test(c)) {
      if (open || word) out.push(word);
      word = '';
      open = false;
    } else word += c;
  }
  if (open || word) out.push(word);
  return out;
}
export function megabytes(v: unknown): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?$/i.exec(text(v).trim());
  if (!m) return null;
  const unit = { '': 1 / 1048576, k: 1 / 1024, m: 1, g: 1024, t: 1048576 }[m[2]!.toLowerCase()]!;
  return Math.round(Number(m[1]) * unit);
}
/** Resolves a path written in a Compose file. Null when it leaves the repository. */
function within(dir: string, path: string): string | null {
  if (path.startsWith('/') || path.startsWith('~')) return null;
  const out: string[] = [];
  for (const p of `${dir}/${path}`.split('/')) {
    if (!p || p === '.') continue;
    if (p === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(p);
  }
  return out.join('/');
}

function normalise(v: Map_): Raw {
  return {
    ...v,
    image: v.image === undefined ? undefined : text(v.image),
    build: typeof v.build === 'string' ? { context: v.build } : isMap(v.build) ? v.build : undefined,
    environment: pairs(v.environment),
    ports: list(v.ports),
    volumes: list(v.volumes),
    depends_on: isMap(v.depends_on)
      ? Object.fromEntries(
          Object.entries(v.depends_on).map(([k, x]) => [k, isMap(x) ? text(x.condition) : 'service_started']),
        )
      : Object.fromEntries(list(v.depends_on).map((x) => [text(x), 'service_started'])),
  };
}
const deep = (a: unknown, b: unknown): unknown =>
  isMap(a) && isMap(b)
    ? Object.fromEntries(
        [...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [k, k in b ? deep(a[k], b[k]) : a[k]]),
      )
    : b === undefined
      ? a
      : b;
/** A later file adds to an earlier one, as with `docker compose -f a -f b`. */
function merge(a: Raw | undefined, b: Raw): Raw {
  if (!a) return b;
  const same = { ...(deep(a, b) as Raw) };
  same.ports = [...a.ports, ...b.ports];
  same.volumes = [...a.volumes, ...b.volumes];
  for (const k of ['command', 'entrypoint']) same[k] = b[k] ?? a[k];
  if (isMap(a.healthcheck) && isMap(b.healthcheck)) same.healthcheck = { ...a.healthcheck, ...b.healthcheck };
  return same;
}

type Doc = { path: string; tag: string; services: Record<string, Raw>; networks: unknown };
function load(files: RepoFiles, path: string): Doc | null {
  try {
    const d = parseYaml(files.read(path) ?? '', { maxAliasCount: 100, merge: true, logLevel: 'silent' }) as unknown;
    if (!isMap(d) || !isMap(d.services)) return null;
    return {
      path,
      tag: tagOf(path),
      services: Object.fromEntries(
        Object.entries(d.services).flatMap(([n, s]) => (isMap(s) ? [[n, normalise(s)]] : [])),
      ),
      networks: d.networks,
    };
  } catch {
    return null;
  }
}
/** Chooses the files that describe a live installation, and adds the ones they build on. */
function choose(docs: Doc[]): Doc[] {
  const live = docs.filter((d) => !NOT_LIVE.test(d.tag));
  const base = live.find((d) => !d.tag);
  const prod = live.find((d) => /^prod(uction)?$/i.test(d.tag));
  // Building this repository comes before running images that somebody published from it.
  const builds = (d: Doc) => Object.values(d.services).filter((s) => s.build).length;
  const main = prod ?? base ?? [...live].sort((a, b) => builds(b) - builds(a))[0];
  if (!main) return [];
  // Files for production are often complete, and the other one then only adds what developers need.
  const complete = Object.values(main.services).every(
    (s) => (s.image || s.build) && Object.keys(s.depends_on).every((d) => main.services[d]),
  );
  const chosen = base && base !== main && !complete ? [base, main] : [main];
  for (;;) {
    const known = (n: string) => chosen.some((d) => d.services[n]?.image || d.services[n]?.build);
    const missing = [
      ...new Set(
        chosen.flatMap((d) => Object.entries(d.services).flatMap(([n, s]) => [n, ...Object.keys(s.depends_on)])),
      ),
    ].filter((n) => !known(n));
    const extra = (d: Doc) => Object.keys(d.services).filter((n) => !missing.includes(n)).length;
    const next = docs
      .filter((d) => !chosen.includes(d) && missing.some((n) => d.services[n]?.image || d.services[n]?.build))
      .sort((a, b) => Number(NOT_LIVE.test(a.tag)) - Number(NOT_LIVE.test(b.tag)) || extra(a) - extra(b))[0];
    if (!next) return chosen;
    chosen.unshift(next);
  }
}

type Example = { value: string; note: string };
export function examples(content: string): Map<string, Example> {
  const out = new Map<string, Example>();
  let note: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m) {
      const raw = m[2]!.trim(),
        quoted = /^(['"])(.*?)\1/.exec(raw);
      out.set(m[1]!, { value: quoted ? quoted[2]! : raw.replace(/(^|\s+)#.*$/, '').trim(), note: note.join('\n') });
      note = [];
    } else if (/^\s*#/.test(line)) note.push(line);
    else note = [];
  }
  return out;
}
const STAND_IN =
  /change[-_ ]?(me|this|it)|replace[-_ ]?(me|this|with)|^strong[-_ ]|your[-_ ](secret|password|key|token)|^<.*>$|^x{3,}$|^(secret|password|changeit|todo)$/i;
const isStandIn = (v: string) =>
  STAND_IN.test(v) ||
  (/^[A-Za-z0-9+/]{16,}={0,2}$/.test(v) &&
    STAND_IN.test(Buffer.from(v, 'base64').toString('latin1').replace(/0/g, 'O')));
const HOST = '(?:[a-z0-9-]+\\.)+[a-z]{2,}';
const isExampleHost = (h: string) =>
  /(^|\.)(example\.(com|org|net)|(your|my)-?(domain|site|app|company)\.[a-z]+|domain\.(com|tld)|[a-z0-9-]+\.(test|example|invalid))$/i.test(
    h,
  );
const urlHost = (v: string) => new RegExp(`^https?://(${HOST})(?::\\d+)?(?:/|$)`, 'i').exec(v)?.[1];

/** Ports of programs that are never opened in a browser. */
const PRIVATE_PORTS = new Set([
  22, 25, 465, 587, 1025, 1433, 1521, 2181, 3306, 4222, 5432, 5672, 6379, 9042, 9092, 9200, 11211, 27017,
]);
/** Processor share and memory in MB for a service whose files do not say. Too little makes an app restart for ever. */
const needs = (name: string, image: string | null, apps: number): [cpu: number, memoryMb: number] => {
  const of = `${name} ${image?.split('@')[0]!.replace(/:[^/]*$/, '') ?? ''}`;
  if (/immich[-_]server|machine-learning|gitlab|sonarqube|discourse|sentry|mssql|oracle/.test(of)) return [1, 2048];
  if (/elasticsearch|opensearch|clickhouse|kafka|keycloak/.test(of)) return [0.5, 1024];
  if (/postgres|postgis|pgvector|mysql|mariadb|mongo|rabbitmq|minio/.test(of)) return [0.5, 512];
  if (isTool(name, image) || (image && (isInfrastructure(image) || /(nginx|caddy|httpd|haproxy|squid)$/.test(of))))
    return [0.25, 256];
  return [0.5, apps > 4 ? 512 : 1024];
};
/** Databases, queues and the tools developers look into them with. */
export const isInfrastructure = (image: string) =>
  /^(.*\/)?(postgres|postgis|pgvector|timescaledb|mysql|mariadb|mongo|mongo-express|redis|valkey|redis-stack(-server)?|redisinsight|redis-commander|memcached|rabbitmq|kafka|cp-kafka|zookeeper|cp-zookeeper|nats|elasticsearch|opensearch|kibana|minio|mc|localstack|mailhog|mailpit|maildev|mailcatcher|adminer|pgadmin4|phpmyadmin|cockroach|clickhouse-server|supabase|jaeger|all-in-one|prometheus|grafana|loki|zipkin|mssql\/server|oracle-free|azurite|keycloak|rustfs|inbucket|gotenberg|meilisearch|typesense|qdrant|weaviate|tika)(:[^/]*)?(@.*)?$/.test(
    interpolate(image, () => undefined),
  );
/** Tools the team looks into the project with. Many have no login, so they stay inside the project. */
const TOOLS =
  /(^|[/_-])(grafana|grafana-agent|alloy|loki|promtail|prometheus|alertmanager|[\w-]*exporter|pyroscope|tempo|jaeger|zipkin|otel[\w-]*|opentelemetry[\w-]*|cadvisor|adminer|pgadmin4?|phpmyadmin|mongo-express|redis-commander|redisinsight|mailhog|mailpit|maildev|mailcatcher|inbucket|kibana|portainer|tracing-server|dozzle)([_-]server)?$/;
const isTool = (name: string, image: string | null) =>
  TOOLS.test(name) || (!!image && TOOLS.test(image.split('@')[0]!.replace(/:[^/]*$/, '')));
/** Needs Docker itself to do its work: finds containers to route to, update or restart. */
const DOCKER_HELPER =
  /(traefik|nginx-proxy|caddy-docker-proxy|acme-companion|letsencrypt-nginx-proxy-companion|docker-gen|watchtower|portainer[\w-]*|autoheal|docker-socket-proxy|ofelia)(:[^/]*)?(@.*)?$/;

/** Values only the app itself has to know. Keys of other companies' services cannot be made up. */
export const OWN_SECRET =
  /^((JWT|SESSION|COOKIE|APP|AUTH|NEXTAUTH|BETTER_AUTH|ACCESS|REFRESH|TOKEN|DJANGO|FLASK|ENCRYPTION|CSRF|HASH)_?\w*(SECRET|KEY|SALT)\w*|(PUSHER|REVERB)_APP_(KEY|SECRET)|SECRET(_KEY)?(_BASE)?|JWT|\w*JWT_?SECRET\w*)$/;
const JOB =
  /(^|[-_/. ])(migrat\w*|init\w*|seed\w*|setup|bootstrap|prestart|create[-_]?(db|buckets?|topics?))($|[-_/. ])/i;
/** Work on the server's own network, which a VPN client does. */
const isTunnel = (s: Raw) =>
  list(s.devices).some((d) => /\/dev\/net\/tun/.test(text(d))) ||
  /(gluetun|openvpn[\w-]*|wireguard|tailscale)(:[^/]*)?$/.test(s.image ?? '');
/** "latest" of a program whose newest version no longer accepts the settings in this repository. */
function workingImage(image: string, configs: string[]) {
  if (/(^|\/)grafana\/loki(:latest)?$/.test(image))
    if (
      configs.some((c) => /boltdb-shipper|schema:\s*v1[12]\b/.test(c) && !/allow_structured_metadata:\s*false/.test(c))
    )
      return 'grafana/loki:2.9.10';
  return image;
}
const FORBIDDEN: Record<string, string> = {
  privileged: 'privileged mode',
  devices: 'host devices',
  network_mode: 'its own network mode',
  pid: "the host's processes",
  ipc: "the host's memory",
  extends: '"extends"',
};
const MOUNTABLE = /^\/[A-Za-z0-9._\-/]+$/;
const SYSTEM_PATH = /^\/(proc|sys|dev|bin|sbin|lib|lib64|usr|boot)(\/|$)/;

function exposed(dockerfile: string, target: string | null) {
  const stages = dockerfile.split(/^(?=\s*FROM\s)/im).filter((s) => /^\s*FROM\s/i.test(s));
  const stage = target
    ? stages.find((s) => new RegExp(`^\\s*FROM\\s+.*\\sAS\\s+${target.replace(/[^\w.-]/g, '')}\\s*$`, 'im').test(s))
    : stages.at(-1);
  const m = /^\s*EXPOSE\s+(\d+)/im.exec(stage ?? '');
  return m ? Number(m[1]) : null;
}

/** Reads a repository's Compose files as one project. Null when they do not describe several live services. */
export function composeStack(files: RepoFiles): StackReport | null {
  const folders = new Map<string, string[]>();
  let best: { report: StackReport; trouble: number; depth: number } | null = null;
  for (const f of files.list()) {
    const parts = f.split('/'),
      name = parts.pop()!;
    if (
      !FILE.test(name) ||
      parts.length > 2 ||
      parts.some((p) => /^(\..*|tests?|e2e|examples?|samples?|fixtures|vendor)$/i.test(p) || NOT_LIVE.test(p))
    )
      continue;
    const dir = parts.join('/');
    folders.set(dir, [...(folders.get(dir) ?? []), f]);
  }
  for (const [dir, paths] of [...folders].sort(
    ([a], [b]) => a.split('/').filter(Boolean).length - b.split('/').filter(Boolean).length || a.localeCompare(b),
  )) {
    const docs = paths.sort().flatMap((p) => load(files, p) ?? []);
    const chosen = choose(docs);
    const report = chosen.length ? read(files, dir, chosen, docs) : null;
    const depth = dir.split('/').filter(Boolean).length;
    if (best && depth > best.depth) break;
    // Of several examples side by side, the one that needs the least from the server works best.
    const trouble = report?.warnings.filter((w) => /does not (use|allow)|is left out/.test(w)).length ?? 0;
    if (report && report.services.length > 1 && (!best || trouble < best.trouble)) best = { report, trouble, depth };
  }
  return best?.report ?? null;
}

/** The image that another Compose file here runs for a service this one builds. */
function publishedImage(name: string, chosen: Doc[], all: Doc[], value: (k: string) => string | undefined) {
  for (const d of all) {
    const s = d.services[name];
    if (chosen.includes(d) || NOT_LIVE.test(d.tag) || !s?.image || s.build) continue;
    let missing = false;
    const image = interpolate(s.image, (k, use) => {
      const v = value(k);
      // Developers tag what they build themselves like this. Releases are published under "latest".
      if (v && /TAG|VERSION/i.test(k) && /^(local|dev|development|test)$/i.test(v)) return 'latest';
      if (!v && !use.fallback) missing = true;
      return v;
    });
    if (
      !missing &&
      /^[a-z0-9][\w./-]*\/[\w./-]+(:[\w.-]+)?(@sha256:[a-f0-9]{64})?$/.test(image) &&
      !isExampleHost(image.split('/')[0]!)
    )
      return image;
  }
  return null;
}

function read(files: RepoFiles, dir: string, chosen: Doc[], all: Doc[]): StackReport {
  const warnings: string[] = [],
    confirm: string[] = [];
  const env = new Map<string, Example>();
  for (const d of [...new Set(['', dir])])
    for (const name of TEMPLATES) {
      const content = files.read(d ? `${d}/${name}` : name);
      if (content !== null) for (const [k, v] of examples(content)) env.set(k, v);
    }
  const known = (s: unknown) => interpolate(text(s), (k) => env.get(k)?.value);

  const raw = new Map<string, Raw>();
  for (const d of chosen) for (const [n, s] of Object.entries(d.services)) raw.set(n, merge(raw.get(n), s));

  // Work that is done once, such as preparing the database.
  const jobs = new Set<string>();
  for (const [name, s] of [...raw]) {
    const waited = [...raw.values()].some((o) => o.depends_on[name] === 'service_completed_successfully');
    if (list(s.profiles).length || (isMap(s.deploy) && s.deploy.replicas === 0) || s.scale === 0) raw.delete(name);
    else if (!s.image && !s.build) {
      raw.delete(name);
      warnings.push(`${name} is left out: it has no image and nothing to build.`);
    } else if (waited || (text(s.restart) === 'no' && JOB.test(`${name} ${(words(s.command) ?? []).join(' ')}`))) {
      const steps = [...(words(s.entrypoint) ?? []), ...(words(s.command) ?? [])].join(' ');
      // Volumes are handed to the app's own user when it starts, so a job that only does this is not needed.
      if (!s.build && /\b(chown|chmod|mkdir)\b/.test(steps) && !/migrat|psql|mysql/i.test(steps)) raw.delete(name);
      else jobs.add(name);
    }
  }
  // A block that others copy with a YAML anchor, not something to run.
  for (const [name, s] of [...raw])
    if (
      /^(base|common|template|x-.*|.*-(base|common))$/.test(name) &&
      !s.command &&
      !s.ports.length &&
      ![...raw.values()].some((o) => o.depends_on[name]) &&
      [...raw].some(([n, o]) => n !== name && (o.build || o.image) && text(known(o.image)) === text(known(s.image)))
    )
      raw.delete(name);
  // Traefik and similar read their routes from Docker. DeployOS does that work, so only the routes are of interest.
  const routes = new Map<string, { port: number; hosts: string[] }>();
  for (const [name, s] of [...raw]) {
    const socket = s.volumes.some((v) => /docker\.sock/.test(isMap(v) ? text(v.source) : text(v)));
    if (socket && DOCKER_HELPER.test(known(s.image))) {
      raw.delete(name);
      warnings.push(`${name} is not needed: DeployOS gives the project its addresses and certificates.`);
      continue;
    }
    const labels = Object.entries({ ...pairs(s.labels), ...(isMap(s.deploy) ? pairs(s.deploy.labels) : {}) });
    const port = labels.find(([k]) => /^traefik\..*loadbalancer\.server\.port$/.test(k))?.[1];
    const rules = labels.filter(([k]) => /^traefik\.http\.routers\..*\.rule$/.test(k)).map(([, v]) => known(v));
    if (port || rules.length || s.environment.VIRTUAL_HOST)
      routes.set(name, {
        port: Number(known(port ?? s.environment.VIRTUAL_PORT ?? '')) || 0,
        hosts: rules.flatMap((x) => [...x.matchAll(/Host\(`([\w.-]+\.[\w-]+)`/g)].map((m) => m[1]!)),
      });
  }
  for (const [name, s] of raw)
    if (/(^|\/)(coolify|dokploy|caprover|easypanel|portainer[\w-]*|rancher|komodo-\w+)(:|@|$)/.test(known(s.image)))
      confirm.push(
        `${name} is a platform that installs and controls apps on a server, as DeployOS does. DeployOS keeps projects away from the server, so it can open but cannot manage this server. To use it fully, install it on a server of its own.`,
      );
  // DeployOS containers may not change the server's network, so a VPN client cannot work here.
  for (const [name, s] of [...raw]) {
    if (!isTunnel(s)) continue;
    raw.delete(name);
    const users = [...raw].filter(([, o]) => text(o.network_mode) === `service:${name}` || o.depends_on[name]);
    const routed = users.filter(([, o]) => text(o.network_mode) === `service:${name}`);
    for (const [, o] of routed) {
      if (!o.ports.length) o.ports = s.ports;
      delete o.network_mode;
    }
    confirm.push(
      routed.length
        ? `${routed.map(([n]) => n).join(' and ')} is meant to reach the internet through a VPN (${name}). DeployOS cannot run a VPN client, so it would run without one, and others can see this server's own IP address. Check that your hosting company allows what it does.`
        : `${name} is a VPN client, which DeployOS cannot run. The project would run without it.`,
    );
  }

  const appCount = [...raw].filter(
    ([n, s]) =>
      !jobs.has(n) && !isTool(n, s.image ?? null) && !(s.image && !s.build && isInfrastructure(known(s.image))),
  ).length;
  const fromFile = new Map<string, Set<string>>();
  const absent = new Map<string, string[]>();
  const services: StackService[] = [];
  const taken = new Map<string, string>();
  const published = new Map<string, { host: number | null; port: number }>();
  for (const [name, s] of raw) {
    for (const [k, label] of Object.entries(FORBIDDEN))
      if (s[k] !== undefined && s[k] !== false && !(k === 'devices' && !list(s[k]).length))
        warnings.push(`${name} asks for ${label}, which DeployOS does not use.`);

    let rootDirectory = '',
      dockerfilePath: string | null = null,
      dockerfile: string | null = null;
    const target = s.build?.target ? known(s.build.target) : null;
    if (s.build) {
      const context = within(dir, known(s.build.context ?? '.'));
      const file = context === null ? null : within(context, known(s.build.dockerfile ?? 'Dockerfile'));
      const inside = file !== null && context !== null && (!context || file.startsWith(`${context}/`));
      if (!inside || !files.has(file)) {
        warnings.push(
          `${name} is left out: ${inside ? `${file} was not found` : 'its Dockerfile is outside the folder it is built from'}.`,
        );
        continue;
      }
      rootDirectory = context;
      dockerfilePath = context ? file.slice(context.length + 1) : file;
      dockerfile = files.read(file);
    }

    const environment: Record<string, string> = {};
    for (const f of list(s.env_file)) {
      const named = known(isMap(f) ? f.path : f),
        path = within(dir, named);
      let content =
        path === null ? null : (files.read(path) ?? files.read(`${path}.example`) ?? files.read(`${path}.defaults`));
      // Everybody writes their own .env from the example next to it.
      if (content === null && /(^|\/)\.env$/.test(named))
        for (const d of [...new Set(['', dir])])
          for (const t of TEMPLATES) content = files.read(d ? `${d}/${t}` : t) ?? content;
      if (content !== null)
        for (const [k, v] of examples(content)) {
          if (!env.has(k)) env.set(k, v);
          environment[k] = `\${${k}}`;
          fromFile.set(name, (fromFile.get(name) ?? new Set()).add(k));
        }
      else if (!(isMap(f) && text(f.required) === 'false') && !(path && /(^|\/)\.env$/.test(path) && env.size))
        absent.set(text(isMap(f) ? f.path : f), [...(absent.get(text(isMap(f) ? f.path : f)) ?? []), name]);
    }
    for (const [k, v] of Object.entries(s.environment)) {
      if (/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k)) environment[k] = v;
      else warnings.push(`${name}: the variable ${k} is left out because of its name.`);
    }

    const ports = s.ports.flatMap((p) => {
      if (isMap(p))
        return p.protocol === 'udp'
          ? []
          : [{ host: Number(known(p.published)) || null, port: Number(known(p.target)) }];
      const m = /^(?:.*?:)??(?:(\d*):)?(\d+)(?:\/(tcp|udp))?$/.exec(known(p));
      return m && m[3] !== 'udp' ? [{ host: Number(m[1]) || null, port: Number(m[2]) }] : [];
    });
    const web = ports.filter((p) => p.port && !PRIVATE_PORTS.has(p.port));
    const open = web.find((p) => p.port !== 443 && p.port !== 8443) ?? web[0];
    const route = routes.get(name);
    if (open) published.set(name, open);

    const volumes: StackService['volumes'] = [],
      shared: StackService['shared'] = [],
      placed: StackService['files'] = [];
    for (const v of s.volumes) {
      let source: string, path: string;
      if (isMap(v)) {
        if (v.type === 'tmpfs') continue;
        source = known(v.source);
        path = known(v.target);
      } else {
        const p = known(v).split(':');
        [source, path] = p.length === 1 ? ['', p[0]!] : [p[0]!, p[1]!];
      }
      path = path.replace(/(.)\/+$/, '$1');
      if (!MOUNTABLE.test(path) || path.split('/').includes('..')) continue;
      if (/^\/etc\/(localtime|timezone)$/.test(source)) continue;
      // A folder of the server that only keeps this service's data. A volume does the same.
      const data =
        /^\/[\w.\-/]+$/.test(source) &&
        !source.includes('..') &&
        !/^\/(etc|proc|sys|dev|run|var\/run|var\/lib\/docker|usr|lib|lib64|bin|sbin|boot|root|tmp)(\/|$)/.test(
          source,
        ) &&
        !/\.[\w-]+$/.test(source) &&
        !/\.\w+$/.test(path);
      if (/^\/data\/.*\.env$|\/\.env$/.test(source)) continue; // read as settings instead
      if (/^[./~]/.test(source) && !data) {
        const local = within(dir, source);
        const there = local !== null && (files.has(local) || files.list().some((f) => f.startsWith(`${local}/`)));
        if (local === null) {
          warnings.push(`${name} mounts ${source} from the server, which DeployOS does not allow.`);
          continue;
        }
        if (there) {
          if (s.build)
            warnings.push(`${name} mounts ${local || 'the repository'} over its image. The image is used as built.`);
          else if (/^[A-Za-z0-9._\-/@+]+$/.test(local)) placed.push({ source: local, target: path });
          continue;
        }
        source = local; // a folder that Docker would create to keep data in
      }
      if (SYSTEM_PATH.test(path) || /^\/etc(\/|$)/.test(path)) continue;
      const key = (source || `${name}-${path}`)
        .replace(/[^A-Za-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 60);
      const owner = taken.get(key);
      if (owner && owner !== name) {
        if (!shared.some((x) => x.path === path)) shared.push({ name: key, path });
        continue;
      }
      taken.set(key, name);
      if (!volumes.some((x) => x.path === path)) volumes.push({ name: key, path });
    }

    const health = isMap(s.healthcheck) ? s.healthcheck : null;
    const test = health && !health.disable ? health.test : null;
    const healthCommand = typeof test === 'string' ? ['CMD-SHELL', test] : Array.isArray(test) ? test.map(text) : null;
    const resources = isMap(s.deploy) && isMap(s.deploy.resources) ? s.deploy.resources : {};
    const limits = isMap(resources.limits) ? resources.limits : {},
      reserved = isMap(resources.reservations) ? resources.reservations : {};
    const image = s.build
      ? null
      : workingImage(
          s.image!,
          placed.flatMap((f) => files.read(f.source) ?? []),
        );
    if (image && image !== s.image)
      warnings.push(`${name} runs ${image}, because the newest version does not accept this repository's settings.`);
    const [cpu, usual] = needs(name, image && known(image), appCount);
    const floor = Math.min(usual, image && isInfrastructure(known(image)) ? usual : 256);
    const most = megabytes(known(limits.memory ?? s.mem_limit)),
      least = megabytes(known(reserved.memory ?? s.mem_reservation));
    // A limit is often far above real use. With a reservation next to it, twice that is a better first guess.
    const memoryMb = Math.min(Math.max(least ? least * 2 : (most ?? usual), floor), most ?? Infinity);
    const cpus = Number(known(limits.cpus ?? s.cpus)) || 0;
    services.push({
      name,
      image,
      target,
      buildArgs: s.build ? pairs(s.build.args) : {},
      entrypoint: words(s.entrypoint),
      command: words(s.command),
      healthCommand: healthCommand?.[0] === 'NONE' ? null : healthCommand,
      files: placed,
      portless: false,
      once: jobs.has(name),
      shared,
      workspace: null,
      dependsOn: Object.keys(s.depends_on),
      rootDirectory,
      dockerfilePath,
      port: (route?.port || open?.port) ?? (dockerfile === null ? null : exposed(dockerfile, target)),
      isPublic: !jobs.has(name) && (!!open || !!route),
      cpu: Math.max(0.1, Math.min(cpus || cpu, 2)),
      memoryMb: Math.max(64, Math.round(memoryMb)),
      environment,
      volumes,
      published: s.build ? publishedImage(name, chosen, all, (k) => env.get(k)?.value) : null,
    });
  }
  // Databases do not start with an empty password, which these files leave for the installer to fill in.
  for (const s of services)
    if (s.image && isInfrastructure(known(s.image)))
      for (const [k, v] of Object.entries(s.environment)) if (!v && looksSecret(k)) s.environment[k] = `\${${k}}`;
  // Rails does not create its tables when it starts. Its authors do that by hand or in a release step.
  const web =
    /gem ['"]rails['"]/.test(files.read('Gemfile') ?? '') &&
    services.find((s) => /\brails\b.*\b(s|server)\b|\bpuma\b/.test((s.command ?? []).join(' ')));
  if (web && !services.some((s) => s.once || /db:/.test([...(s.command ?? []), ...(s.entrypoint ?? [])].join(' ')))) {
    const release = /^release:.*?(bundle exec (?:rails|rake) db:[\w:]+)/m.exec(files.read('Procfile') ?? '')?.[1];
    const job: StackService = {
      ...web,
      name: `${web.name}-prepare`,
      once: true,
      command: (release ?? 'bundle exec rails db:prepare').split(' '),
      healthCommand: null,
      port: null,
      isPublic: false,
      volumes: [],
      shared: [...web.shared, ...web.volumes],
      dependsOn: [...web.dependsOn],
    };
    for (const s of services)
      if (
        s === web ||
        (s.image && s.image === web.image) ||
        (s.dockerfilePath && s.dockerfilePath === web.dockerfilePath)
      )
        s.dependsOn.push(job.name);
    services.push(job);
  }
  for (const s of services) s.dependsOn = s.dependsOn.filter((d) => services.some((x) => x.name === d));
  // Nothing is published when the repository expects a proxy outside Compose. Its own apps are then the ones to open.
  if (!services.some((s) => s.isPublic))
    for (const s of services) if (!s.image && !s.once && s.port && !PRIVATE_PORTS.has(s.port)) s.isPublic = true;
  // Without any hint it is the one that needs others and that nothing else needs.
  if (!services.some((s) => s.isPublic)) {
    const ends = services.filter(
      (s) =>
        !s.once &&
        s.dependsOn.length &&
        !isInfrastructure(s.image ?? '') &&
        !/worker|cron|queue|schedul|beat|job/i.test(s.name) &&
        !services.some((o) => !o.once && o.dependsOn.includes(s.name)),
    );
    if (ends.length === 1) ends[0]!.isPublic = true;
  }
  const shown = () => services.filter((s) => s.isPublic);
  const hide = (these: StackService[], why: string) => {
    if (!these.length || these.length === shown().length) return;
    for (const s of these) s.isPublic = false;
    warnings.push(
      `${these.map((s) => s.name).join(', ')}: no public address, because ${why}. You can change this below.`,
    );
  };
  hide(
    shown().filter((s) => isTool(s.name, s.image)),
    'anyone could open it and it may have no login',
  );
  hide(
    shown().filter((s) => /machine-learning|inference|(^|[-_])ml$/i.test(s.name)),
    'only the main app uses it',
  );
  if (shown().length > 3 && shown().some((s) => /gateway|front|proxy|nginx|^(web|ui|app)$|webapp/i.test(s.name)))
    hide(
      shown().filter((s) => /[-_]?(service|server)$/i.test(s.name)),
      'visitors reach it through the main app',
    );

  // Passwords written into the file as an example are the same for everybody who uses it, so each gets a real one.
  const invented = new Map<string, string>();
  for (const s of services)
    for (const [k, v] of Object.entries(s.environment))
      if (looksSecret(k) && v.length >= 8 && !v.includes('$') && STAND_IN.test(v) && !invented.has(v))
        invented.set(
          v,
          `${k.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase()}${invented.size ? `_${invented.size + 1}` : ''}`,
        );
  const real = (t: string) => {
    for (const [v, k] of invented) t = t.replaceAll(v, `\${${k}}`);
    return t;
  };
  if (invented.size)
    for (const s of services) {
      s.environment = Object.fromEntries(Object.entries(s.environment).map(([k, v]) => [k, real(v)]));
      s.command = s.command && s.command.map(real);
      s.healthCommand = s.healthCommand && s.healthCommand.map(real);
    }
  const uses = new Map<string, { optional: boolean; required: boolean; by: Set<StackService> }>();
  for (const s of services)
    for (const t of [
      ...Object.values(s.environment),
      ...Object.values(s.buildArgs),
      s.image ?? '',
      ...(s.command ?? []),
      ...(s.entrypoint ?? []),
      ...(s.healthCommand ?? []),
    ])
      interpolate(t, (k, use) => {
        const u = uses.get(k) ?? { optional: true, required: false, by: new Set() };
        uses.set(k, { optional: u.optional && use.fallback, required: u.required || use.required, by: u.by.add(s) });
        return undefined;
      });

  const subnets = new Set<string>();
  for (const d of chosen)
    for (const n of isMap(d.networks) ? Object.values(d.networks) : [])
      for (const c of isMap(n) && isMap(n.ipam) ? list(n.ipam.config) : [])
        if (isMap(c)) interpolate(text(c.subnet), (k) => (subnets.add(k), undefined));

  // The proxy or app that visitors reach is configured with the host names the project expects.
  const open = services.filter((s) => s.isPublic);
  const value = (k: string) => env.get(k)?.value ?? '';
  const hosts: StackReport['hosts'] = [];
  const add = (h: string | undefined, service: string) => {
    if (h && !hosts.some((x) => x.example === h) && hosts.length < 10) hosts.push({ example: h, service });
  };
  for (const s of open) for (const h of routes.get(s.name)?.hosts ?? []) add(h, s.name);
  for (const s of open)
    for (const [k, u] of uses)
      if (u.by.has(s) && !u.optional && new RegExp(`^${HOST}$`, 'i').test(value(k)) && isExampleHost(value(k)))
        add(value(k), s.name);
  for (const s of open)
    if (!hosts.some((h) => h.service === s.name))
      for (const [k, u] of uses) {
        const h = urlHost(value(k));
        if (h && isExampleHost(h) && !u.optional && (open.length === 1 || u.by.has(s))) add(h, s.name);
      }
  for (const s of open)
    if (!hosts.some((h) => h.service === s.name))
      for (const v of Object.values(s.environment)) {
        const h = urlHost(v);
        if (h && isExampleHost(h)) add(h, s.name);
      }
  hosts.sort((a, b) => a.example.length - b.example.length);
  for (const s of open) {
    const p = published.get(s.name)?.host ?? s.port;
    if (p) add(`localhost:${p}`, s.name);
  }

  const others = new Set(
    all.flatMap((d) => Object.keys(d.services)).filter((n) => !services.some((s) => s.name === n)),
  );
  const variables: StackVariable[] = [];
  const made = new Set(invented.values());
  for (const [key, u] of uses) {
    if (made.has(key)) {
      variables.push({ key, value: '', generate: { format: 'hex', bytes: 32 }, required: false, secret: true });
      continue;
    }
    const example = env.get(key);
    let v = example?.value ?? '',
      generate: StackVariable['generate'] = null;
    const secret = looksSecret(key);
    // Nobody else knows these, so an empty one is waiting for a value of the user's own.
    const internal =
      !v &&
      secret &&
      !u.optional &&
      (OWN_SECRET.test(key) ||
        [...u.by].some(
          (s) =>
            s.image &&
            isInfrastructure(s.image) &&
            // A shared file also holds keys that this database never looks at.
            (!fromFile.get(s.name)?.has(key) ||
              /POSTGRES|(^|_)(PG|DB)_|DATABASE|REDIS|VALKEY|MYSQL|MARIADB|MONGO|RABBIT|MINIO|CLICKHOUSE/.test(key)),
        ));
    if (subnets.has(key)) v = NETWORK_SUBNET;
    else if (isStandIn(v) || internal || (!v && secret && u.required)) {
      if (secret && !u.optional) {
        const how = /rand[-_ ](?:-?)(hex|base64)[-_ ](\d+)/i.exec(`${v}\n${example?.note ?? ''}`);
        const base64 = !how && /^[A-Za-z0-9+/]{43}=$/.test(v);
        generate = {
          format: base64 || how?.[1]!.toLowerCase() === 'base64' ? 'base64' : 'hex',
          // Laravel accepts a key of exactly 32 characters. Rails wants at least 64.
          bytes: how
            ? Math.min(64, Math.max(16, Number(how[2])))
            : internal && key === 'APP_KEY'
              ? 16
              : base64 || internal
                ? 32
                : 24,
        };
      }
      v = '';
    } else if (u.optional && isExampleHost(urlHost(v) ?? v)) v = '';
    else if (others.has(v)) {
      warnings.push(`${key} pointed at ${v}, which only runs in development. Enter your own server for it.`);
      v = '';
    } else if (/(^|_)(ENV|ENVIRONMENT)$/i.test(key))
      v = v.replace(/^dev(elopment)?$/i, (m) => (/^D/.test(m) ? 'Production' : 'production'));
    // A list of allowed host names has to name every address the project gets.
    const [separator] = /[;,]\s*|\s+/.exec(v) ?? [];
    if (separator && !v.includes('@') && !v.includes('/')) {
      const items = v.split(separator),
        real = hosts.map((h) => h.example).filter((h) => !h.startsWith('localhost:'));
      if (real.length && items.some(isExampleHost))
        v = [...new Set([...real, ...items.filter((i) => !isExampleHost(i))])].join(separator);
    }
    variables.push({
      key,
      value: v,
      generate,
      required: u.required && !generate,
      secret: secret || (/connection|dsn|database_url/i.test(key) && /:[^/@]+@/.test(v)),
    });
  }
  if (absent.size) {
    const names = [...absent.keys()];
    warnings.push(
      `${[...new Set([...absent.values()].flat())].slice(0, 6).join(', ')} read settings from ${names.slice(0, 4).join(', ')}${names.length > 4 ? ` and ${names.length - 4} more files` : ''}, which the repository does not contain. Add what you need as variables.`,
    );
  }
  return { files: chosen.map((d) => d.path), services, variables, hosts, warnings: [...new Set(warnings)], confirm };
}
