import { PrismaClient } from '@deployos/database';
import { Redis } from 'ioredis';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ROOT = join(import.meta.dirname, '../..');
export const REAL_DOCKER = process.env.E2E_ENGINE === 'docker';
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const freePort = () =>
  new Promise<number>((ok) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => ok(p));
    });
  });
export async function until<T>(
  what: string,
  fn: () => Promise<T | null | undefined | false>,
  timeout = 30000,
  every = 150,
): Promise<T> {
  const end = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(every);
  }
  throw new Error(`Timed out waiting for ${what}${last ? `: ${(last as Error).message}` : ''}`);
}
export const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args],
    { cwd, encoding: 'utf8' },
  );
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
export const githubKeys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

/** The migrated schema is cloned from a template database, so each test file gets its own in well under a second. */
export async function createDatabase() {
  const admin = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL });
  const url = (name: string) => {
    const u = new URL(process.env.TEST_DATABASE_URL!);
    u.pathname = `/${name}`;
    return u.toString();
  };
  const migrations = join(ROOT, 'packages/database/prisma/migrations');
  const sql = readdirSync(migrations, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => readFileSync(join(migrations, d.name, 'migration.sql'), 'utf8'))
    .join('\n');
  const template = `dos_template_${Buffer.from(sql).reduce((h, b) => (h * 31 + b) >>> 0, 7)}`,
    name = `dos_test_${randomBytes(6).toString('hex')}`;
  await admin
    .$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_lock(991)`;
      },
      { timeout: 60000 },
    )
    .catch(() => {});
  try {
    const [found] = await admin.$queryRaw<
      { n: bigint }[]
    >`SELECT count(*) AS n FROM pg_database WHERE datname = ${template}`;
    if (!Number(found!.n)) {
      await admin.$executeRawUnsafe(`CREATE DATABASE ${template}`).catch(() => {});
      const r = spawnSync(
        process.execPath,
        [join(ROOT, 'packages/database/node_modules/prisma/build/index.js'), 'migrate', 'deploy'],
        {
          cwd: join(ROOT, 'packages/database'),
          env: { ...process.env, DATABASE_URL: url(template) },
          encoding: 'utf8',
        },
      );
      if (r.status !== 0) throw new Error(r.stderr);
    }
    await until(
      'database clone',
      async () => {
        await admin.$executeRawUnsafe(`CREATE DATABASE ${name} TEMPLATE ${template}`);
        return true;
      },
      30000,
      300,
    );
  } finally {
    await admin.$executeRaw`SELECT pg_advisory_unlock_all()`.catch(() => {});
  }
  return {
    url: url(name),
    drop: async () => {
      await admin.$executeRawUnsafe(`DROP DATABASE ${name} WITH (FORCE)`).catch(() => {});
      await admin.$disconnect();
    },
  };
}

export class Proc {
  output = '';
  child!: ChildProcess;
  constructor(
    private file: string,
    private env: NodeJS.ProcessEnv,
  ) {
    this.start();
  }
  start() {
    this.child = spawn(process.execPath, [this.file], {
      env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: process.env.TEMP, ...this.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const s of [this.child.stdout!, this.child.stderr!])
      s.on('data', (d) => {
        this.output = (this.output + d).slice(-400000);
      });
  }
  kill(signal: NodeJS.Signals = 'SIGKILL') {
    return new Promise<void>((ok) => {
      if (this.child.exitCode !== null || this.child.signalCode) return ok();
      this.child.once('exit', () => ok());
      this.child.kill(signal);
    });
  }
}

let counter = 0;
/** An HTTP client with its own cookies and address, so rate limits and sessions do not mix between users. */
export class User {
  cookies = new Map<string, string>();
  ip = `198.51.${process.pid % 250}.${++counter % 250}`;
  constructor(
    public base: string,
    public email = `u${randomBytes(5).toString('hex')}@example.com`,
  ) {}
  async raw(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`${this.base}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        'x-deployos-client': '1',
        'x-forwarded-for': this.ip,
        cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair!.indexOf('=');
      if (/Expires=Thu, 01 Jan 1970/.test(c)) this.cookies.delete(pair!.slice(0, i));
      else this.cookies.set(pair!.slice(0, i), pair!.slice(i + 1));
    }
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers };
  }
  async ok(method: string, path: string, body?: unknown, headers?: Record<string, string>) {
    const r = await this.raw(method, `/api/v1${path}`, body, headers);
    if (r.status >= 400) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  }
  status = async (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    (await this.raw(method, `/api/v1${path}`, body, headers)).status;
}
export const PASSWORD = 'correct horse battery';

/** Every stack gets its own empty Redis database, so stacks running side by side never take each other's events. */
export async function createRedis() {
  const url = process.env.TEST_REDIS_URL!,
    counter = new Redis(url),
    n = 1 + ((await counter.incr('test-stacks')) % 15);
  await counter.select(n);
  await counter.flushdb();
  await counter.quit();
  return `${url}/${n}`;
}

export async function startStack(extra: NodeJS.ProcessEnv = {}) {
  const [port, database, redis] = await Promise.all([freePort(), createDatabase(), createRedis()]);
  const dir = mkdtempSync(join(tmpdir(), 'dos-stack-'));
  const base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    PORT: String(port),
    DATABASE_URL: `${database.url}?connection_limit=10`,
    REDIS_URL: redis,
    PUBLIC_URL: base,
    JWT_SECRET: randomBytes(32).toString('hex'),
    ENCRYPTION_KEYS: `v1:${randomBytes(32).toString('base64')}`,
    INTERNAL_TOKEN: randomBytes(24).toString('hex'),
    SETUP_TOKEN: 'setup-token',
    PLATFORM_DOMAIN: 'apps.test',
    APP_SCHEME: 'http',
    DRAIN_SECONDS: '1',
    RECONCILE_MS: '500',
    ...extra,
  };
  const api = new Proc(join(ROOT, 'apps/api/dist/main.js'), env);
  const db = new PrismaClient({ datasourceUrl: `${database.url}?connection_limit=4` });
  const ready = () =>
    until(
      'the API',
      async () => {
        if (api.child.exitCode !== null) throw new Error(api.output.slice(-2000));
        return (await fetch(`${base}/health/ready`)).ok;
      },
      40000,
    );
  await ready().catch((e) => {
    throw new Error(`${e.message}\n${api.output.slice(-3000)}`);
  });
  const admin = new User(base, 'admin@example.com');
  await admin.ok('POST', '/auth/setup', {
    setupToken: 'setup-token',
    email: admin.email,
    password: PASSWORD,
    name: 'Admin',
    organizationName: 'Acme',
  });
  const organizationId: string = (await admin.ok('GET', '/organizations'))[0].id;
  const agents: Proc[] = [];
  return {
    base,
    env,
    api,
    db,
    dir,
    admin,
    organizationId,
    ready,
    async user(name = 'User') {
      const u = new User(base);
      await u.ok('POST', '/auth/register', { email: u.email, password: PASSWORD, name });
      return u;
    },
    async agent(vars: NodeJS.ProcessEnv, roles = ['build', 'runtime'], name = 'node-1') {
      const { token } = await admin.ok('POST', '/servers/tokens', { name, roles });
      const p = new Proc(join(ROOT, 'apps/agent/dist/main.js'), {
        CONTROL_PLANE_URL: base,
        AGENT_TOKEN: token,
        AGENT_ROLES: roles.join(','),
        DATA_DIR: join(dir, name),
        HEARTBEAT_MS: '500',
        HEALTH_PORT: String(await freePort()),
        GIT_ALLOW_HTTP: 'true',
        ...vars,
      });
      agents.push(p);
      await until(`agent ${name}`, async () => {
        if (p.child.exitCode !== null) throw new Error(p.output);
        return db.server.findFirst({ where: { name } });
      });
      return p;
    },
    async stop() {
      await Promise.all(agents.map((a) => a.kill()));
      await api.kill();
      await db.$disconnect();
      await database.drop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
export type Stack = Awaited<ReturnType<typeof startStack>>;
