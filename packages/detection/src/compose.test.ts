import { NETWORK_SUBNET, interpolate } from '@deployos/contracts';
import { describe, expect, it } from 'vitest';
import { megabytes, words } from './compose.js';
import { findStack, type RepoFiles } from './index.js';

const repo = (f: Record<string, string>): RepoFiles => ({
  has: (p) => p in f,
  read: (p) => f[p] ?? null,
  list: () => Object.keys(f),
});
const stack = (f: Record<string, string>) => findStack(repo(f))!;
const byName = (s: ReturnType<typeof stack>, n: string) => s.services.find((x) => x.name === n)!;
const variable = (s: ReturnType<typeof stack>, k: string) => s.variables.find((x) => x.key === k)!;

it('fills in variables the way Compose does', () => {
  const v: Record<string, string> = { A: 'a', EMPTY: '' };
  const fill = (t: string) => interpolate(t, (k) => v[k]);
  expect(fill('$A ${A} ${B} $$A')).toBe('a a  $A');
  expect(fill('${B:-x} ${EMPTY:-x} ${EMPTY-x} ${A:-x}')).toBe('x x  a');
  expect(fill('${B:-${A}/y}')).toBe('a/y');
  expect(fill('${A:?needed} ${A:+on} ${B:+on}|')).toBe('a on |');
  expect(fill('100$ ${unclosed')).toBe('100$ ${unclosed');
  expect(interpolate('${A}', () => '${B}')).toBe('${B}'); // a value is never expanded again
});
it('splits commands and reads sizes', () => {
  expect(words(`sh -c "echo 'a b' \\"c\\"" ''`)).toEqual(['sh', '-c', `echo 'a b' "c"`, '']);
  expect(words(['a b'])).toEqual(['a b']);
  expect([megabytes('2G'), megabytes('512M'), megabytes(1048576), megabytes('lots')]).toEqual([2048, 512, 1, null]);
});

const product = {
  'docker/compose.shared.yml':
    'services:\n  db:\n    image: ${PG_IMAGE:?set}\n    environment:\n      POSTGRES_PASSWORD: ${DB_PASSWORD:?set}\n    volumes: [pg:/var/lib/postgresql/data]\n    healthcheck: { test: ["CMD-SHELL", "pg_isready"] }\nvolumes: { pg: }',
  'docker/compose.dev.yml':
    'services:\n  mail: { image: mailhog/mailhog }\n  api: { build: ../api, command: npm run dev }',
  'docker/compose.prod.yml': `networks:
  default: { ipam: { config: [{ subnet: "\${SUBNET:?}" }] } }
services:
  init: { image: x/api, restart: "no", entrypoint: [sh, -c, "chown -R 1 /data"] }
  db: { deploy: { resources: { limits: { memory: 1G }, reservations: { memory: 300M } } } }
  api:
    build: { context: ../api, target: prod, args: { MODE: "\${MODE}" } }
    environment:
      DB: "Host=db;Password=\${DB_PASSWORD}"
      KEY: \${APP_KEY:?}
      NODE_ENV: \${NODE_ENV}
      HOSTS: \${ALLOWED_HOSTS:?}
      NET: \${SUBNET}
      SMTP: \${SMTP_HOST}
      SSO: \${SSO_URL:-}
      URL: \${PUBLIC_URL:?}
    volumes: [data:/data]
    depends_on: { init: { condition: service_completed_successfully }, db: { condition: service_healthy } }
  edge:
    build: ./edge
    environment: [DOMAIN, ADMIN_DOMAIN]
    ports: ["\${HTTP_PORT}:80", "443:443"]
    depends_on: [api]`,
  'docker/.env.example': `PG_IMAGE=postgres:17
DB_PASSWORD=CHANGE_ME
MODE=local
# Must decode to 32 bytes: openssl rand -base64 32
APP_KEY=
NODE_ENV=development
ALLOWED_HOSTS=panel.example.test;api;localhost
SUBNET=172.30.0.0/24
SMTP_HOST=mail
SSO_URL=https://sso.example.com
PUBLIC_URL=https://yourdomain.com
DOMAIN=yourdomain.com
ADMIN_DOMAIN=admin.yourdomain.com
HTTP_PORT=8080
`,
  'api/Dockerfile': 'FROM node AS dev\nEXPOSE 9229\nFROM node AS prod\nEXPOSE 5000\nFROM node AS docs\nEXPOSE 1',
  'docker/edge/Dockerfile': 'FROM nginx',
};
describe('a product with separate files for production', () => {
  const s = stack(product);
  it('joins the files that belong together and leaves development out', () => {
    expect(s.files).toEqual(['docker/compose.shared.yml', 'docker/compose.prod.yml']);
    expect(s.services.map((x) => x.name)).toEqual(['db', 'api', 'edge']);
    expect(byName(s, 'api')).toMatchObject({
      rootDirectory: 'api',
      dockerfilePath: 'Dockerfile',
      target: 'prod',
      port: 5000,
      isPublic: false,
      dependsOn: ['db'],
      volumes: [{ name: 'data', path: '/data' }],
    });
    expect(byName(s, 'edge')).toMatchObject({ rootDirectory: 'docker/edge', port: 80, isPublic: true });
    expect(byName(s, 'db')).toMatchObject({ memoryMb: 600, healthCommand: ['CMD-SHELL', 'pg_isready'] });
  });
  it('knows which values to create, replace, ask for or clear', () => {
    expect(variable(s, 'DB_PASSWORD')).toMatchObject({ value: '', generate: { format: 'hex' }, secret: true });
    expect(variable(s, 'APP_KEY').generate).toEqual({ format: 'base64', bytes: 32 });
    expect(variable(s, 'NODE_ENV').value).toBe('production');
    expect(variable(s, 'SUBNET').value).toBe(NETWORK_SUBNET);
    expect(variable(s, 'SSO_URL').value).toBe('');
    expect(variable(s, 'SMTP_HOST').value).toBe('');
    expect(s.warnings.join()).toContain('SMTP_HOST pointed at mail');
    expect(variable(s, 'ALLOWED_HOSTS').value).toBe('yourdomain.com;admin.yourdomain.com;api;localhost');
    expect(s.hosts).toEqual([
      { example: 'yourdomain.com', service: 'edge' },
      { example: 'admin.yourdomain.com', service: 'edge' },
      { example: 'localhost:8080', service: 'edge' },
    ]);
  });
});
it('places repository files in published images and refuses access to the server', () => {
  const s = stack({
    'compose.yml': `services:
  proxy:
    image: nginx:1.29
    ports: ["8080:80"]
    volumes: ["./nginx.conf:/etc/nginx/nginx.conf:ro", "/var/run/docker.sock:/var/run/docker.sock", "../../etc:/x"]
  db: { image: mysql:8, privileged: true, ports: ["3306:3306"], volumes: ["./data:/var/lib/mysql"] }`,
    'nginx.conf': '',
  });
  expect(byName(s, 'proxy').files).toEqual([{ source: 'nginx.conf', target: '/etc/nginx/nginx.conf' }]);
  expect(byName(s, 'proxy').volumes).toEqual([]);
  expect(byName(s, 'db')).toMatchObject({ isPublic: false, volumes: [{ name: 'data', path: '/var/lib/mysql' }] });
  expect(s.warnings).toHaveLength(3);
});
it('is null for one service, broken files and development-only files', () => {
  expect(findStack(repo({ 'compose.yml': 'services: { a: { image: x } }' }))).toBeNull();
  expect(findStack(repo({ 'compose.yml': 'services: [' }))).toBeNull();
  expect(findStack(repo({ 'compose.dev.yml': 'services: { a: { image: x }, b: { image: y } }' }))).toBeNull();
});

describe('larger Compose projects', () => {
  const stack = (yaml: string, more: Record<string, string> = {}) => findStack(repo({ 'compose.yml': yaml, ...more }))!;
  const one = (r: ReturnType<typeof stack>, n: string) => r.services.find((s) => s.name === n)!;
  it('runs migrations once, shares volumes and replaces example passwords', () => {
    const r = stack(`services:
  db: { image: postgres:16, environment: { POSTGRES_PASSWORD: STRONG_DB_PASSWORD } }
  migrate: { image: acme/app, command: migrate, depends_on: [db] }
  app:
    image: acme/app
    ports: ["3000:3000"]
    volumes: ["files:/files"]
    environment: { DB: "postgres://postgres:STRONG_DB_PASSWORD@db/app" }
    depends_on: { migrate: { condition: service_completed_successfully } }
  worker: { image: acme/app, volumes: ["files:/data"] }
`);
    expect(one(r, 'migrate')).toMatchObject({ once: true, isPublic: false });
    expect(one(r, 'worker')).toMatchObject({ volumes: [], shared: [{ name: 'files', path: '/data' }] });
    expect(one(r, 'app').environment.DB).toBe('postgres://postgres:${POSTGRES_PASSWORD}@db/app');
    expect(r.variables).toMatchObject([{ key: 'POSTGRES_PASSWORD', generate: { format: 'hex' }, secret: true }]);
  });
  it('asks before it runs something without its VPN, and keeps tools private', () => {
    const r = stack(
      `services:
  app: { image: acme/app, network_mode: "service:vpn", depends_on: [vpn] }
  vpn: { image: qmcgaw/gluetun, devices: [/dev/net/tun], ports: ["3333:3333"] }
  grafana: { image: grafana/grafana, ports: ["3000:3000"] }
  loki: { image: grafana/loki:latest, volumes: ["./loki.yml:/etc/loki.yml"] }
`,
      { 'loki.yml': 'schema: v11\nstore: boltdb-shipper' },
    );
    expect(r.confirm).toHaveLength(1);
    expect(one(r, 'app')).toMatchObject({ port: 3333, isPublic: true, dependsOn: [] });
    expect(one(r, 'grafana').isPublic).toBe(false);
    expect(one(r, 'loki').image).toBe('grafana/loki:2.9.10');
  });
  it('takes over the routes of Traefik', () => {
    const r = stack(`services:
  proxy: { image: "traefik:v3", volumes: ["/var/run/docker.sock:/var/run/docker.sock"] }
  api: { image: acme/api, labels: ["traefik.http.services.api.loadbalancer.server.port=8000"] }
  db: { image: postgres:16 }
`);
    expect(r.services.map((s) => s.name)).toEqual(['api', 'db']);
    expect(one(r, 'api')).toMatchObject({ port: 8000, isPublic: true });
  });
  it('fills in what a repository leaves to the person installing it', () => {
    const r = stack(
      `services:
  app:
    image: acme/app
    env_file: [/data/acme/.env]
    ports: ["80:8080"]
    volumes: ["/data/acme/files:/files", "/etc/localtime:/etc/localtime:ro", "/data/acme/.env:/app/.env"]
  old: { image: acme/app, deploy: { replicas: 0 } }
  db: { image: postgres:16, environment: { POSTGRES_USER: "\${DB_USER}", POSTGRES_PASSWORD: "\${DB_PASSWORD}" } }
`,
      { '.env.production': 'APP_KEY=\nDB_USER=acme\nDB_PASSWORD=\nSTRIPE_SECRET_KEY=\n' },
    );
    expect(r.services.map((s) => s.name)).toEqual(['app', 'db']);
    expect(r.warnings).toEqual([]);
    expect(one(r, 'app').volumes).toEqual([{ name: 'data-acme-files', path: '/files' }]);
    expect(one(r, 'app').environment).toHaveProperty('DB_PASSWORD');
    const made = (k: string) => r.variables.find((v) => v.key === k)!.generate;
    expect(made('APP_KEY')).toEqual({ format: 'hex', bytes: 16 });
    expect(made('DB_PASSWORD')).toBeTruthy();
    expect(made('STRIPE_SECRET_KEY')).toBeNull();
  });
  it('prepares the database of a Rails app and fills in its blank password', () => {
    const r = stack(
      `services:
  rails: { image: acme/desk, env_file: .env, ports: ["3000:3000"], command: "bundle exec rails s", depends_on: [db] }
  sidekiq: { image: acme/desk, env_file: .env, command: bundle exec sidekiq, depends_on: [db] }
  db: { image: "postgres:16", environment: ["POSTGRES_PASSWORD="] }
  redis: { image: redis, env_file: .env, command: "redis-server --requirepass $REDIS_PASSWORD" }
`,
      {
        Gemfile: "gem 'rails'",
        Procfile: 'release: X=1 bundle exec rails db:desk_prepare && echo ok',
        '.env.example': 'POSTGRES_PASSWORD=\nREDIS_PASSWORD=\nSTRIPE_SECRET_KEY=\nSMTP_PASSWORD=\n',
      },
    );
    expect(one(r, 'rails-prepare')).toMatchObject({
      once: true,
      isPublic: false,
      command: ['bundle', 'exec', 'rails', 'db:desk_prepare'],
      dependsOn: ['db'],
    });
    expect(one(r, 'sidekiq').dependsOn).toEqual(['db', 'rails-prepare']);
    expect(one(r, 'rails').memoryMb).toBe(1024);
    const made = r.variables.filter((v) => v.generate).map((v) => v.key);
    expect(made.sort()).toEqual(['POSTGRES_PASSWORD', 'REDIS_PASSWORD']);
  });
});
