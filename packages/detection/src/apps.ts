import { looksSecret, type StackReport, type StackService, type StackVariable } from '@deployos/contracts';
import { OWN_SECRET, examples } from './compose.js';
import type { RepoFiles } from './index.js';

export type App = {
  path: string;
  rootDirectory: string;
  dockerfilePath: string | null;
  /** Its folder when it can only be built together with the rest of the repository. */
  workspace: string | null;
  language: string;
  framework: string | null;
  startCommand: string | null;
  port: number;
  memoryMb: number;
  cpu: number;
};
type Engine = 'mongo' | 'postgres' | 'mysql' | 'redis';

const SITES = /^(React|Vue|Svelte|Vite|Angular|Next\.js|Nuxt|SvelteKit)$/;
const SOURCE = /\.([cm]?[jt]sx?|vue|svelte|py|rb|php|go|java|cs|prisma)$/;
const SKIP =
  /(^|\/)(node_modules|vendor|dist|build|\.next|\.git|tests?|__tests__|e2e|coverage)\/|\.(test|spec|d)\.[jt]sx?$|\.min\.js$/;
const PUBLIC = /^(VITE|REACT_APP|NEXT_PUBLIC|NUXT_PUBLIC|PUBLIC|VUE_APP|NG_APP)_/;
/** Set by DeployOS, by the build tool or by the machine. */
const BUILT_IN =
  /^(PORT|HOST|HOSTNAME|NODE_ENV|CI|DEV|PROD|SSR|MODE|BASE_URL|HOME|PATH|PWD|USER|TZ|DEBUG|VERCEL.*|npm_.*)$/;
const DRIVERS: [Engine, RegExp][] = [
  ['mongo', /^(mongoose|mongodb|pymongo|motor|mongoengine|mongoid|MongoDB\.Driver)$/],
  [
    'postgres',
    /^(pg|postgres|pg-promise|psycopg|psycopg2|psycopg2-binary|asyncpg|github\.com\/(lib\/pq|jackc\/pgx.*)|(Aspire\.)?Npgsql(\..*)?)$/,
  ],
  [
    'mysql',
    /^(mysql|mysql2|mysqlclient|pymysql|github\.com\/go-sql-driver\/mysql|MySqlConnector|Pomelo\.EntityFrameworkCore\.MySql|MySql\..*)$/,
  ],
  [
    'redis',
    /^(redis|ioredis|bullmq|bull|connect-redis|github\.com\/redis\/go-redis.*|(Aspire\.)?StackExchange\.Redis(\..*)?|Microsoft\.Extensions\.Caching\.StackExchangeRedis)$/,
  ],
];
const DATABASES: Record<
  Engine,
  Pick<StackService, 'image' | 'environment' | 'healthCommand' | 'memoryMb'> & {
    path: string;
    url: string;
    port: number;
  }
> = {
  mongo: {
    image: 'mongo:7.0',
    environment: {},
    healthCommand: ['CMD-SHELL', "mongosh --quiet --eval 'db.runCommand({ping:1}).ok' | grep -q 1"],
    memoryMb: 512,
    path: '/data/db',
    url: 'mongodb://mongo:27017',
    port: 27017,
  },
  postgres: {
    image: 'postgres:17-alpine',
    environment: { POSTGRES_USER: 'app', POSTGRES_PASSWORD: '${DEPLOYOS_DB_PASSWORD}', POSTGRES_DB: 'app' },
    healthCommand: ['CMD-SHELL', 'pg_isready -h 127.0.0.1 -U app -d app'],
    memoryMb: 512,
    path: '/var/lib/postgresql/data',
    url: 'postgresql://app:${DEPLOYOS_DB_PASSWORD}@postgres:5432',
    port: 5432,
  },
  mysql: {
    image: 'mysql:8.4',
    environment: {
      MYSQL_USER: 'app',
      MYSQL_PASSWORD: '${DEPLOYOS_DB_PASSWORD}',
      MYSQL_DATABASE: 'app',
      MYSQL_RANDOM_ROOT_PASSWORD: 'yes',
    },
    healthCommand: ['CMD-SHELL', 'mysqladmin ping -h 127.0.0.1 -u app -p"$$MYSQL_PASSWORD" --silent'],
    memoryMb: 768,
    path: '/var/lib/mysql',
    url: 'mysql://app:${DEPLOYOS_DB_PASSWORD}@mysql:3306',
    port: 3306,
  },
  redis: {
    image: 'redis:7-alpine',
    environment: {},
    healthCommand: ['CMD', 'redis-cli', 'ping'],
    memoryMb: 128,
    path: '/data',
    url: 'redis://redis:6379',
    port: 6379,
  },
};
const DATABASE_KEY = /(^|_)(MONGO(DB)?|DATABASE|DB|POSTGRES(QL)?|PG|MYSQL|SQL)(_|$)/;
const literal = (v: string) => v.replace(/\$/g, '$$$$');

/** Everything about one app that its own source says. Limited, because repositories can hold any amount of files. */
function look(files: RepoFiles, app: App, apps: App[]) {
  const prefix = app.path ? `${app.path}/` : '';
  const mine = (f: string) =>
    f.startsWith(prefix) &&
    !apps.some((a) => a !== app && a.path.length > app.path.length && f.startsWith(`${a.path}/`));
  const keys = new Set<string>(),
    local = new Map<string, string>();
  const proxied = new Map<string, boolean>();
  let sockets = false,
    listens = !!app.framework || !!app.dockerfilePath || !/^(Node\.js|Python|Go|Ruby)$/.test(app.language),
    calls = false,
    devPort = 0;
  for (const f of files
    .list()
    .filter((f) => mine(f) && SOURCE.test(f) && !SKIP.test(f))
    .slice(0, 1500)) {
    const text = files.read(f);
    if (!text || text.length > 300000) continue;
    const code = text.replace(/^\s*(\/\/|#(?!include)).*$/gm, '');
    for (const m of code.matchAll(
      /(?:process\.env|import\.meta\.env)(?:\??\.([A-Z][A-Z0-9_]*)\b|\[['"]([A-Z][A-Z0-9_]*)['"]\])|(?:os\.environ(?:\.get)?|os\.getenv|os\.Getenv|getenv|System\.getenv|ENV(?:\.fetch)?|GetEnvironmentVariable|\benv|\bconfig)\s*[([]\s*['"]([A-Z][A-Z0-9_]*)['"]/g,
    )) {
      const k = m[1] ?? m[2] ?? m[3]!;
      if (!BUILT_IN.test(k)) keys.add(k);
    }
    // Services that call each other by address often read it through a helper of their own.
    for (const m of code.matchAll(/['"]([A-Z][A-Z0-9_]*_ADDR)['"]/g)) keys.add(m[1]!);
    for (const m of code.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1):(\d{4,5})/g))
      if (!/config\.[cm]?[jt]s$/.test(f)) local.set(m[0], f);
    if (/^(vite|vue|webpack|nuxt)\.config\.[cm]?[jt]s$/.test(f.split('/').pop()!))
      for (const m of code.matchAll(/['"`]\^?(\/[\w-]+)\/?['"`]\s*:\s*(?:\{\s*\w|['"`]https?:)/g))
        proxied.set(m[1]!, /rewrite/.test(code));
    calls ||= /['"`]\/api\b/.test(code);
    listens ||= /\.listen\s*\(|createServer|\bserve\s*\(|ListenAndServe|serve_forever/.test(code);
    devPort ||= Number(
      (/PORT\b['"\])]*\s*(?:\|\||\?\?|,)\s*['"]?(\d{4,5})/.exec(code) ?? /\.listen\(\s*(\d{4,5})/.exec(code))?.[1] ?? 0,
    );
    sockets ||= /socket\.io|new WebSocket\(/.test(code);
  }
  const names = new Set<string>();
  const read = (f: string) => files.read(prefix + f) ?? '';
  try {
    const p = JSON.parse(read('package.json') || '{}') as Record<string, Record<string, string> | undefined>;
    for (const n of Object.keys({ ...p.dependencies })) names.add(n);
  } catch {
    // The build reports a broken package.json.
  }
  for (const m of `${read('requirements.txt')}\n${read('Pipfile')}`.matchAll(/^\s*([A-Za-z0-9_.-]+)/gm))
    names.add(m[1]!.toLowerCase());
  for (const m of read('pyproject.toml').matchAll(/["']?([A-Za-z0-9_-]+)(?:\[[^\]]*\])?["']?\s*(?:[=<>~!]|["'],?$)/gm))
    names.add(m[1]!.toLowerCase());
  for (const m of read('Gemfile').matchAll(/^\s*gem ['"]([^'"]+)/gm)) names.add(m[1]!);
  for (const m of read('go.mod').matchAll(/^\s*(?:require\s+)?(\S+\/\S+)\s+v/gm)) names.add(m[1]!);
  // .NET names its connections in code and settings. Packages may be in the projects this one uses.
  const connections = new Set<string>();
  if (app.language === '.NET') {
    const dir = app.workspace ?? app.path,
      visited = new Set<string>();
    const visit = (f: string) => {
      if (visited.has(f) || visited.size > 60) return;
      visited.add(f);
      const project = files.read(f) ?? '';
      for (const m of project.matchAll(/<PackageReference\s+Include="([^"]+)"/g)) names.add(m[1]!);
      for (const m of project.matchAll(/<ProjectReference\s+Include="([^"]+)"/g)) {
        const parts = f.split('/').slice(0, -1);
        for (const x of m[1]!.split(/[\\/]/))
          if (x === '..') parts.pop();
          else if (x !== '.') parts.push(x);
        visit(parts.join('/'));
      }
    };
    files
      .list()
      .filter((f) => f.endsWith('.csproj') && (!dir || f.startsWith(`${dir}/`)) && !/test/i.test(f))
      .slice(0, 3)
      .forEach(visit);
    for (const f of visited) {
      const at = f.split('/').slice(0, -1).join('/');
      for (const x of files
        .list()
        .filter((x) => x.startsWith(at ? `${at}/` : '') && /\.cs$/.test(x))
        .slice(0, 400))
        for (const m of (files.read(x) ?? '').matchAll(
          /GetConnectionString\(\s*"([\w-]+)"|Add(?:Npgsql|MySql|Redis|Mongo)\w*(?:<[^>]*>)?\(\s*"([\w-]+)"/g,
        ))
          connections.add(m[1] ?? m[2]!);
    }
    const settings = /"ConnectionStrings"\s*:\s*\{([^}]*)\}/.exec(read('appsettings.json'))?.[1] ?? '';
    for (const m of settings.matchAll(/"([\w-]+)"\s*:/g)) connections.add(m[1]!);
  }
  let engines = DRIVERS.filter(([, d]) => [...names].some((n) => d.test(n))).map(([e]) => e);
  const prisma = /provider\s*=\s*"(postgresql|mysql|mongodb)"/.exec(read('prisma/schema.prisma'))?.[1];
  if (prisma) {
    const e = ({ postgresql: 'postgres', mysql: 'mysql', mongodb: 'mongo' } as const)[prisma as 'mysql'];
    if (!engines.includes(e)) engines.unshift(e);
    const k = /url\s*=\s*env\("([A-Z0-9_]+)"\)/.exec(read('prisma/schema.prisma'))?.[1];
    if (k) keys.add(k);
  }
  // A program that can use any database is made to look into others, or runs on its own built-in one.
  if (engines.filter((e) => e !== 'redis').length > 2) engines = [];
  const port = Number(examples(read('.env.example') || read('.env')).get('PORT')?.value) || devPort;
  return { keys, local, engines, sockets, listens, calls, proxied, devPort: port, prisma: !!prisma, connections };
}

/** Puts the app for visitors and those that answer its requests on a single address, so no browser rule is in the way. */
function gateway(
  site: string,
  servers: { path: string; address: string }[],
  fixed: Map<string, string>,
  relative: Map<string, boolean>,
  sockets: boolean,
) {
  const headers =
    'proxy_http_version 1.1; proxy_set_header Host $http_host; proxy_set_header X-Real-IP $remote_addr; proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto $scheme_in; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection $connection_in; proxy_read_timeout 300s;';
  const strip = (prefix: string, to: string) =>
    `  location ${prefix}/ { set $to http://${to}; rewrite ^${prefix}/(.*)$ /$1 break; proxy_pass $to; ${headers} }`;
  const pass = (prefix: string, to: string) =>
    `  location ${prefix}/ { set $to http://${to}; proxy_pass $to; ${headers} }`;
  const main = servers[0]!.address;
  const conf = [
    'map $http_x_forwarded_proto $scheme_in { default $http_x_forwarded_proto; "" $scheme; }',
    'map $http_upgrade $connection_in { default upgrade; "" ""; }',
    'server {',
    '  listen 8080;',
    // Names are looked up again all the time, because an update gives a service a new address.
    '  resolver 127.0.0.11 valid=5s ipv6=off;',
    '  client_max_body_size 100m;',
    '  absolute_redirect off;',
    ...servers.map((s) => strip(s.path, s.address)),
    ...[...relative].map(([prefix, rewritten]) => (rewritten ? strip : pass)(prefix, main)),
    ...(sockets ? [pass('/socket.io', main)] : []),
    '  location / {',
    `    set $to http://${site}; proxy_pass $to; ${headers}`,
    ...(fixed.size
      ? [
          '    proxy_set_header Accept-Encoding "";',
          '    sub_filter_once off;',
          '    sub_filter_types application/javascript text/javascript;',
          ...[...fixed].map(([from, path]) => `    sub_filter '${from}' '$scheme_in://$http_host${path}';`),
        ]
      : []),
    '  }',
    '}',
  ].join('\n');
  return [
    'sh',
    '-c',
    literal(`cat > /etc/nginx/conf.d/default.conf <<'CONF'\n${conf}\nCONF\nexec nginx -g 'daemon off;'`),
  ];
}

const pathOf = (url: string) => (/^[a-z+]+:\/\/[^/\s]*(\/[^\s?#]*)?/i.exec(url)?.[1] ?? '').replace(/\/$/, '');
/** What a setting about a database has to be. Null when the setting is about something else. */
function databaseSetting(k: string, engine: Engine, shown: string): string | null {
  const d = DATABASES[engine],
    mongo = engine === 'mongo';
  if (engine === 'redis') {
    if (!/REDIS/.test(k)) return null;
    if (/HOST/.test(k)) return 'redis';
    if (/PORT/.test(k)) return '6379';
    if (/ADDR/.test(k)) return 'redis:6379';
    if (/PASS|USER/.test(k)) return '';
    return /UR[LI]|^REDIS$|CONNECTION/.test(k) ? d.url : null;
  }
  if (!DATABASE_KEY.test(k)) return null;
  if (/(UR[LI]|DSN|CONN\w*|STRING)$|^(MONGO(DB)?|DATABASE|DB)$/.test(k))
    return `${d.url}/${mongo && shown ? literal(pathOf(shown).slice(1)) : 'app'}`;
  if (/(HOST(NAME)?|SERVER)$/.test(k)) return engine;
  if (/PORT$/.test(k)) return String(d.port);
  if (/PASS(WORD|WD)?$/.test(k)) return mongo ? '' : '${DEPLOYOS_DB_PASSWORD}';
  if (/USER(NAME)?$/.test(k)) return mongo ? '' : 'app';
  if (/(NAME|DATABASE|_DB)$/.test(k)) return mongo ? literal(shown || 'app') : 'app';
  return /(DIALECT|CLIENT|TYPE|DRIVER)$/.test(k) ? literal(shown || engine) : null;
}

/**
 * Builds one project out of a repository's apps when no Compose file describes it. Null when one service is all there is.
 * `lost` are folders that look like apps but cannot be started.
 */
export function appsStack(files: RepoFiles, apps: App[], lost: string[] = []): StackReport | null {
  if (!apps.length) return null;
  const warnings = lost.map((p) => `${p} is left out, because DeployOS could not work out how to start it.`),
    known = new Map<string, { value: string; note: string }>(),
    seen = apps.map((a) => ({ app: a, ...look(files, a, apps) }));
  type Seen = (typeof seen)[number];
  // Later ones win. What a README shows is only an example, but often the only one.
  for (const dir of ['', ...apps.map((a) => `${a.path}/`)])
    for (const f of ['README.md', 'readme.md', '.env.template', '.env.sample', '.env.example', '.env'])
      for (const [k, v] of examples(files.read(dir + f) ?? '')) if (/^[A-Z][A-Z0-9_]*$/.test(k)) known.set(k, v);

  const names = new Map<App, string>();
  const plain = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  for (const a of apps) {
    const folders = a.path.split('/').filter((x, i) => !i || !/^(src|app)$/.test(x));
    const base = plain(folders.pop() ?? '') || 'app';
    let name = base;
    for (let i = 2; [...names.values(), ...Object.keys(DATABASES)].includes(name); i++) name = `${base}-${i}`;
    names.set(a, name);
  }
  const nameOf = (s: Seen) => names.get(s.app)!,
    inside = (s: Seen) => `${nameOf(s)}:${s.app.port}`;
  /** The only app that visitors need, when nothing else says which one that is. */
  const FRONT = /(^|[-/._])(front-?end|web-?(app|ui|site|status)?|ui|client|site|portal|gateway|storefront|app)$/i;
  const sites = seen.filter((s) => SITES.test(s.app.framework ?? '') || s.app.language === 'Static'),
    servers = seen.filter((s) => !sites.includes(s) && s.listens);
  const api = servers.find((s) => /(^|[-/])(api|server|backend|gateway)/i.test(s.app.path)) ?? servers[0];
  const main = sites.find((s) => !/admin|dashboard|docs?|storybook/i.test(s.app.path)) ?? sites[0];
  const front = main || servers.length < 3 ? undefined : servers.find((s) => FRONT.test(nameOf(s)));
  // Example addresses. Each is replaced with the real one of its service when the project is created.
  const address = new Map(sites.map((s, i) => [s, `localhost:${40001 + i}`]));
  const route = (s: Seen) => (s === api ? '/_server' : `/_server-${nameOf(s)}`);
  /** The server that a setting such as AUTH_SERVICE_URL is about. */
  const meant = (k: string, not?: Seen) =>
    servers.find((s) => {
      const words = nameOf(s)
        .toUpperCase()
        .split('-')
        .filter((w) => !/^(API|SERVER|SERVICE|BACKEND|APP|\d+)$/.test(w));
      return (
        s !== not &&
        words.length > 0 &&
        words.every((w) => k.split('_').some((p) => p === w || p === `${w}S` || `${p}S` === w))
      );
    });
  const API_KEY = /(API|SERVER|BACKEND|BASE|SERVICE|ENDPOINT)/;
  const NOT_ADDRESS = /KEY|TOKEN|SECRET|VERSION|_ID$/;
  const apiAddress = (k: string, shown: string) =>
    PUBLIC.test(k) &&
    (API_KEY.test(k) || !!meant(k)) &&
    !NOT_ADDRESS.test(k) &&
    (/^https?:/.test(shown) || /(^|_)UR[LI](_|$)|(ENDPOINT|HOST|ORIGIN|BASE|API|SERVER|BACKEND|SERVICE)$/.test(k)) &&
    !/(^|_)(APP|SITE|WEB)_?(UR[LI])?$|_UR[LI]_(APP|SITE)_/.test(k);
  const example = (k: string) => known.get(k)?.value ?? '';
  /** Sites that send requests to a server of this repository get an address they share with it. */
  const behind = new Set(
    sites.filter(
      (s) => api && (s.calls || s.proxied.size || s.local.size || [...s.keys].some((k) => apiAddress(k, example(k)))),
    ),
  );

  const used = new Set<Engine>(),
    services: StackService[] = [],
    variables = new Map<string, StackVariable>(),
    unset = new Set<string>(),
    hosts: StackReport['hosts'] = [];
  const blank = {
    target: null,
    buildArgs: {} as Record<string, string>,
    entrypoint: null,
    command: null as string[] | null,
    healthCommand: null as string[] | null,
    files: [],
    published: null,
    portless: false,
    once: false,
    shared: [],
    workspace: null as string | null,
  };

  for (const s of seen) {
    const name = nameOf(s),
      site = address.get(s),
      environment: Record<string, string> = {},
      needs = new Set<Engine>();
    // A shared package may hold the driver, so what the others use counts for a server too.
    const all = [...s.engines, ...(site ? [] : seen.flatMap((x) => x.engines))];
    const engines = [all.find((e) => e !== 'redis'), all.find((e) => e === 'redis')];
    let found = false;
    keys: for (const k of [...s.keys].sort()) {
      const shown = example(k);
      if (!PUBLIC.test(k))
        for (const e of engines) {
          const value = e ? databaseSetting(k, e, shown) : null;
          if (value === null) continue;
          environment[k] = value;
          found ||= e !== 'redis' && value.includes(DATABASES[e!].image!.split(':')[0]!);
          needs.add(e!);
          continue keys;
        }
      if (site && api && apiAddress(k, shown)) {
        environment[k] = `http://${site}${route(meant(k) ?? api)}${literal(pathOf(shown))}`;
        continue;
      }
      const squashed = k
        .replace(/_ADDR$/, '')
        .replace(/_/g, '')
        .toLowerCase();
      const called = /_ADDR$/.test(k) && servers.find((x) => x !== s && nameOf(x).replace(/-/g, '') === squashed);
      if (called) {
        environment[k] = inside(called);
        continue;
      }
      const other = PUBLIC.test(k) || !/(^|_)UR[LI](_|$)|(HOST|ENDPOINT)$/.test(k) ? undefined : meant(k, s);
      const server =
        other ??
        (s !== api && /(API|BACKEND|SERVER)_?(BASE_?)?(UR[LI]|HOST|ENDPOINT)$/.test(k) && /localhost|^$/.test(shown)
          ? api
          : undefined);
      if (server && !PUBLIC.test(k)) {
        environment[k] = /HOST$/.test(k) ? nameOf(server) : `http://${inside(server)}${literal(pathOf(shown))}`;
        continue;
      }
      if (
        !site &&
        main &&
        /(CLIENT|FRONTEND|FRONT_END|WEB|SITE|CORS|ALLOWED)_?\w*(UR[LI]|ORIGINS?|HOST|DOMAIN)$|^CORS$/.test(k)
      ) {
        environment[k] = `http://${address.get(main)!}`;
        continue;
      }
      environment[k] = `\${${k}}`;
      if (variables.has(k)) continue;
      const number = /^\d+$/.test(shown),
        secret = looksSecret(k) && !PUBLIC.test(k),
        own = secret && !number && OWN_SECRET.test(k);
      // An example of somebody else's key is never a working one.
      const value = (secret && !number) || /^<.*>$|your[-_ ]|xxx|\.\.\./i.test(shown) ? '' : shown;
      variables.set(k, { key: k, value, generate: own ? { format: 'hex', bytes: 32 } : null, required: false, secret });
      if (!own && !value) unset.add(k);
    }
    for (const k of s.connections) {
      const e = /redis|cache/i.test(k)
        ? engines[1]
        : /rabbit|eventbus|queue|servicebus/i.test(k)
          ? undefined
          : engines[0];
      if (!e) continue;
      const d = DATABASES[e];
      environment[`ConnectionStrings__${k}`] =
        e === 'redis'
          ? 'redis:6379'
          : e === 'mongo'
            ? d.url
            : `${e === 'mysql' ? 'Server' : 'Host'}=${e};Port=${d.port};Database=app;Username=app;Password=\${DEPLOYOS_DB_PASSWORD}`;
      needs.add(e);
      found ||= e !== 'redis';
    }
    // How .NET apps that were started together by Aspire find each other.
    if (s.app.language === '.NET')
      for (const o of servers)
        if (o !== s && o.app.language === '.NET')
          environment[`services__${nameOf(o)}__http__0`] = `http://${inside(o)}`;
    const mine = s.engines.find((e) => e !== 'redis');
    if (mine && !found)
      warnings.push(
        `${name} uses ${mine}, but reads no variable for its address. If the address is fixed in the code, change that to a variable.`,
      );
    for (const e of needs) used.add(e);

    // A new database is empty. These commands do nothing when the tables are already there.
    const migrations = files
      .list()
      .some((f) => f.startsWith(`${s.app.path ? `${s.app.path}/` : ''}prisma/migrations/`));
    const tables = !needs.size
      ? null
      : s.prisma
        ? `npx prisma ${migrations ? 'migrate deploy' : 'db push'}`
        : s.app.framework === 'Django'
          ? 'python manage.py migrate --noinput'
          : null;
    if (tables && !s.app.startCommand)
      warnings.push(`${name} may need its database tables created once with "${tables}".`);
    const worker = !site && !s.listens;
    services.push({
      ...blank,
      name,
      image: null,
      command:
        tables && s.app.startCommand
          ? [
              'sh',
              '-c',
              literal(
                `${s.app.workspace ? `(cd ${s.app.workspace} && ${tables})` : tables} && exec ${s.app.startCommand}`,
              ),
            ]
          : null,
      dependsOn: [...needs],
      rootDirectory: s.app.rootDirectory,
      dockerfilePath: s.app.dockerfilePath,
      workspace: s.app.workspace,
      portless: worker,
      port: worker ? null : s.app.port,
      isPublic: site ? !behind.has(s) : !main && !worker && (!front || s === front),
      cpu: s.app.cpu,
      memoryMb: s.app.memoryMb,
      environment,
      volumes: [],
    });
    if (site && !behind.has(s)) hosts.push({ example: site, service: name });
  }
  for (const s of behind) {
    const all = [api!, ...servers.filter((x) => x !== api)];
    const fixed = new Map(
      [...s.local.keys()]
        .sort((a, b) => b.length - a.length)
        .map((u) => [u, route(servers.find((x) => x.devPort === Number(u.split(':')[2])) ?? api!)]),
    );
    const relative = new Map(s.proxied);
    // These answer /api themselves.
    if (!/^(Next\.js|Nuxt|SvelteKit)$/.test(s.app.framework ?? '') && !relative.size) relative.set('/api', false);
    services.push({
      ...blank,
      name: `${nameOf(s)}-web`,
      image: 'nginxinc/nginx-unprivileged:1.29-alpine',
      command: gateway(
        inside(s),
        all.map((x) => ({ path: route(x), address: inside(x) })),
        fixed,
        relative,
        s.sockets || api!.sockets,
      ),
      dependsOn: [nameOf(s), ...all.map(nameOf)],
      rootDirectory: '',
      dockerfilePath: null,
      port: 8080,
      isPublic: true,
      cpu: 0.25,
      memoryMb: 64,
      environment: {},
      volumes: [],
    });
    hosts.push({ example: address.get(s)!, service: `${nameOf(s)}-web` });
  }
  for (const e of used) {
    const { path, port, image, environment, healthCommand, memoryMb } = DATABASES[e];
    services.unshift({
      ...blank,
      name: e,
      image,
      environment,
      healthCommand,
      memoryMb,
      dependsOn: [],
      rootDirectory: '',
      dockerfilePath: null,
      port,
      isPublic: false,
      cpu: 0.5,
      volumes: [{ name: `${e}-data`, path }],
    });
  }
  if (services.length < 2) return null;
  if (front) warnings.push(`Only ${nameOf(front)} gets a public address. Turn on others below if visitors need them.`);
  if (used.has('postgres') || used.has('mysql'))
    variables.set('DEPLOYOS_DB_PASSWORD', {
      key: 'DEPLOYOS_DB_PASSWORD',
      value: '',
      generate: { format: 'hex', bytes: 24 },
      required: false,
      secret: true,
    });
  if (unset.size)
    warnings.push(
      `No value was found for ${[...unset].slice(0, 12).join(', ')}${unset.size > 12 ? ` and ${unset.size - 12} more` : ''}. Parts of the project that use them do not work until you set them.`,
    );
  // The main site comes first, because the first public service gets the project's own address.
  if (main) {
    const first = behind.has(main) ? `${nameOf(main)}-web` : nameOf(main);
    services.unshift(
      ...services.splice(
        services.findIndex((s) => s.name === first),
        1,
      ),
    );
  }
  return { files: [], services, variables: [...variables.values()], hosts, warnings, confirm: [] };
}
