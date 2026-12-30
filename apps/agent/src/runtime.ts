import type { HealthCheck, TaskPayload, TaskResult } from '@deployos/contracts';
import { createRedactor } from '@deployos/security';
import { request } from 'node:http';
import { connect, createServer } from 'node:net';
import { helper } from './backup.js';
import type { TaskContext } from './client.js';
import { config } from './config.js';
import { DockerError, createDemuxer, type Docker, type Inspect } from './docker.js';
import { CancelledError, dockerCli, TaskError } from './exec.js';

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((ok, fail) => {
    if (signal?.aborted) return fail(new CancelledError('Cancelled'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      ok();
    }, ms);
    const stop = () => {
      clearTimeout(t);
      fail(new CancelledError('Cancelled'));
    };
    signal?.addEventListener('abort', stop, { once: true });
  });

/** Limits applied to every tenant container. Docker's default seccomp and AppArmor profiles stay on as well. */
export const hardening = (cpu: number, memoryMb: number) => ({
  Memory: memoryMb * 1048576,
  MemorySwap: memoryMb * 1048576,
  NanoCpus: Math.round(cpu * 1e9),
  PidsLimit: 512,
  Privileged: false,
  Init: true,
  CapDrop: ['ALL'],
  CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'KILL', 'NET_BIND_SERVICE', 'SETGID', 'SETUID'],
  SecurityOpt: ['no-new-privileges:true'],
  RestartPolicy: { Name: 'unless-stopped' },
  LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
});
const portFree = (port: number) =>
  new Promise<boolean>((ok) => {
    const s = createServer()
      .once('error', (e: NodeJS.ErrnoException) => ok(e.code === 'EADDRNOTAVAIL'))
      .once('listening', () => s.close(() => ok(true)))
      .listen(port, config.BIND_ADDRESS);
  });
async function freePort() {
  const [lo, hi] = config.PORT_RANGE.split('-').map(Number) as [number, number];
  for (let i = 0; i < 200; i++) {
    const p = lo + Math.floor(Math.random() * (hi - lo + 1));
    if (await portFree(p)) return p;
  }
  throw new TaskError('No free port is left on this server', true);
}
/** Docker's proxy accepts connections before the app listens, so a published port needs a real HTTP response. */
export function probe(host: string, port: number, path: string | null, needHttp: boolean): Promise<string | null> {
  if (!path && !needHttp)
    return new Promise((ok) => {
      const s = connect({ host, port, timeout: 3000 }, () => {
        s.destroy();
        ok(null);
      });
      s.on('timeout', () => {
        s.destroy();
        ok('the connection timed out');
      });
      s.on('error', (e: NodeJS.ErrnoException) =>
        ok(e.code === 'ECONNREFUSED' ? `nothing is listening on port ${port}` : e.message),
      );
    });
  return new Promise((ok) => {
    const r = request(
      { host, port, path: path ?? '/', timeout: 5000, headers: { 'user-agent': 'DeployOS-HealthCheck' } },
      (res) => {
        res.destroy();
        const s = res.statusCode ?? 0;
        ok(!path || (s >= 200 && s < 400) ? null : `${path} returned ${s}`);
      },
    );
    r.on('timeout', () => r.destroy(new Error('the request timed out')));
    r.on('error', (e: NodeJS.ErrnoException) =>
      ok(e.code === 'ECONNREFUSED' ? 'nothing is listening on the port' : e.message),
    );
    r.end();
  });
}
const hostPort = (c: Inspect, port: number) => {
  const p = c.HostConfig.PortBindings?.[`${port}/tcp`]?.[0]?.HostPort;
  return p ? Number(p) : null;
};

async function waitHealthy(docker: Docker, name: string, port: number, h: HealthCheck, t: TaskContext) {
  t.phase('HEALTH_CHECKING');
  const deadline = Date.now() + h.timeoutSeconds * 1000;
  const restarts = (await docker.inspect(name))?.RestartCount ?? 0;
  let good = 0,
    reason = 'it did not respond',
    wait = 500;
  while (Date.now() < deadline) {
    const c = await docker.inspect(name);
    if (!c) throw new TaskError('The container was removed while it was starting');
    if (!c.State.Running || c.State.Restarting || c.RestartCount > restarts)
      throw new TaskError(
        c.State.OOMKilled
          ? 'The app ran out of memory while starting'
          : // Docker may have started it again already, and then the code is no longer known.
            `The app exited while starting${c.State.Running ? '' : ` (exit code ${c.State.ExitCode})`}`,
      );
    const published = hostPort(c, port),
      ip = Object.values(c.NetworkSettings.Networks).find((n) => n.IPAddress)?.IPAddress;
    const viaPublished = config.HEALTH_VIA === 'published' && published !== null;
    const failure = await probe(
      viaPublished ? config.BIND_ADDRESS : (ip ?? '127.0.0.1'),
      viaPublished ? published : port,
      h.path,
      viaPublished,
    );
    if (failure === null) {
      if (++good >= 2) return;
      await sleep(300, t.signal);
      continue;
    }
    good = 0;
    reason = failure;
    await sleep(wait, t.signal);
    wait = Math.min(wait * 1.5, 3000);
  }
  throw new TaskError(
    `The health check did not pass within ${h.timeoutSeconds} seconds: ${reason}. The app must listen on 0.0.0.0 and port ${port}.`,
  );
}
/** A new volume belongs to root, so an app that runs as another user could not write to it. */
async function prepareVolumes(docker: Docker, image: string, volumes: string[], signal: AbortSignal) {
  if (!volumes.length) return;
  const user = (await docker.imageUser(image)).split(':')[0]!;
  let uid = user || '0';
  if (!/^\d+$/.test(uid)) {
    const limits = [
      '--network',
      'none',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--memory',
      '128m',
    ];
    const r = await dockerCli(['run', '--rm', ...limits, '--entrypoint', 'id', image, '-u'], {
      signal,
      timeoutMs: 30000,
    });
    uid = r.stdout.trim();
    if (r.code !== 0 || !/^\d+$/.test(uid)) return; // no "id" program, so the image has to manage this itself
  }
  if (uid === '0') return;
  await docker.pullIfMissing(config.HELPER_IMAGE);
  for (const v of volumes) {
    const r = await dockerCli(helper(v, false, 'sh', '-c', `[ "$(stat -c %u /data)" != 0 ] || chown ${uid} /data`), {
      signal,
      timeoutMs: 60000,
    });
    if (r.code !== 0) throw new TaskError(`The volume could not be prepared: ${r.stderr.trim().slice(-300)}`, true);
  }
}
async function tail(docker: Docker, name: string, t: TaskContext) {
  try {
    const res = await docker.raw('GET', `/containers/${encodeURIComponent(name)}/logs?stdout=1&stderr=1&tail=80`);
    if (res.statusCode !== 200) return res.resume();
    const demux = createDemuxer((s, text) =>
      text
        .split('\n')
        .filter(Boolean)
        .forEach((l) => t.log(l, s)),
    );
    for await (const c of res) demux(c as Buffer);
  } catch {
    /* the original error matters more */
  }
}
export async function startContainer(
  docker: Docker,
  p: TaskPayload<'container.start'>,
  t: TaskContext,
): Promise<TaskResult<'container.start'>> {
  t.redact = createRedactor(p.secretKeys.map((k) => p.env[k] ?? ''));
  t.phase('STARTING');
  if (p.pull) {
    t.log(`Pulling ${p.imageTag}`);
    await docker.pull(p.imageTag);
  }
  await docker.ensureNetwork(p.networkName);
  for (const m of p.mounts) await docker.ensureVolume(m.volumeName);
  await prepareVolumes(
    docker,
    p.imageTag,
    p.mounts.map((m) => m.volumeName),
    t.signal,
  );
  for (let attempt = 1; ; attempt++) {
    await docker.remove(p.name);
    const port = p.publish ? await freePort() : null,
      key = `${p.port}/tcp`;
    try {
      const id = await docker.create(p.name, {
        Image: p.imageTag,
        Hostname: p.name.slice(0, 63),
        Env: Object.entries(p.env).map(([k, v]) => `${k}=${v}`),
        Labels: { ...p.labels, 'deployos.secret-keys': p.secretKeys.join(',') },
        ExposedPorts: { [key]: {} },
        ...(p.startCommand ? { Cmd: ['sh', '-c', `exec ${p.startCommand}`] } : {}),
        HostConfig: {
          ...hardening(p.cpu, p.memoryMb),
          NetworkMode: p.networkName,
          PortBindings: port ? { [key]: [{ HostIp: config.BIND_ADDRESS, HostPort: String(port) }] } : {},
          Mounts: p.mounts.map((m) => ({ Type: 'volume', Source: m.volumeName, Target: m.path })),
        },
        NetworkingConfig: { EndpointsConfig: { [p.networkName]: { Aliases: [p.alias] } } },
      });
      await docker.start(p.name);
      t.log(`Started ${p.name}${port ? ` on port ${port}` : ''}`);
      try {
        await waitHealthy(docker, p.name, p.port, p.healthCheck, t);
      } catch (e) {
        await tail(docker, p.name, t);
        await docker.remove(p.name).catch(() => {});
        throw e;
      }
      t.log('Health check passed');
      return { dockerId: id, hostPort: port };
    } catch (e) {
      // Another process can take the port between the check and the start.
      if (
        attempt < 5 &&
        e instanceof DockerError &&
        /port is already allocated|address already in use/i.test(e.message)
      ) {
        t.log('That port was taken, trying another');
        continue;
      }
      throw e;
    }
  }
}
export async function stopContainer(docker: Docker, p: TaskPayload<'container.stop'>) {
  await docker.stop(p.name, p.graceSeconds);
  if (p.remove) await docker.remove(p.name);
  return {};
}
export async function restartContainer(
  docker: Docker,
  p: TaskPayload<'container.restart'>,
  t: TaskContext,
): Promise<TaskResult<'container.restart'>> {
  await docker.restart(p.name, 15);
  await waitHealthy(docker, p.name, p.port, p.healthCheck, t);
  const c = await docker.inspect(p.name);
  return { dockerId: c!.Id, hostPort: hostPort(c!, p.port) };
}

type Creds = TaskPayload<'database.create'>['credentials'];
const ENGINES = {
  postgres: {
    port: 5432,
    data: '/var/lib/postgresql/data',
    env: (c: Creds) => ({
      POSTGRES_USER: c.username,
      POSTGRES_PASSWORD: c.password,
      POSTGRES_DB: c.database,
      PGDATA: '/var/lib/postgresql/data/pgdata',
    }),
    cmd: undefined,
    ready: ['sh', '-c', 'pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
  },
  mysql: {
    port: 3306,
    data: '/var/lib/mysql',
    env: (c: Creds) => ({
      MYSQL_USER: c.username,
      MYSQL_PASSWORD: c.password,
      MYSQL_DATABASE: c.database,
      MYSQL_ROOT_PASSWORD: c.password,
    }),
    cmd: undefined,
    ready: [
      'sh',
      '-c',
      'MYSQL_PWD="$MYSQL_PASSWORD" mysql -h 127.0.0.1 -u "$MYSQL_USER" -e "SELECT 1" "$MYSQL_DATABASE"',
    ],
  },
  redis: {
    port: 6379,
    data: '/data',
    env: (c: Creds) => ({ REDISCLI_AUTH: c.password }),
    cmd: ['sh', '-c', 'exec redis-server --requirepass "$REDISCLI_AUTH" --appendonly yes'],
    ready: ['sh', '-c', 'redis-cli ping | grep -q PONG'],
  },
} as const;
export async function createDatabase(
  docker: Docker,
  p: TaskPayload<'database.create'>,
  t: TaskContext,
): Promise<TaskResult<'database.create'>> {
  const e = ENGINES[p.engine],
    image = `${p.engine}:${p.version}`;
  await docker.pullIfMissing(image);
  await docker.ensureNetwork(p.networkName);
  await docker.ensureVolume(p.volumeName);
  await docker.remove(p.name);
  const id = await docker.create(p.name, {
    Image: image,
    Env: Object.entries(e.env(p.credentials)).map(([k, v]) => `${k}=${v}`),
    Cmd: e.cmd,
    Labels: { 'deployos.managed': 'true', 'deployos.database': p.databaseId },
    HostConfig: {
      ...hardening(p.cpu, p.memoryMb),
      NetworkMode: p.networkName,
      Mounts: [{ Type: 'volume', Source: p.volumeName, Target: e.data }],
    },
    NetworkingConfig: { EndpointsConfig: { [p.networkName]: { Aliases: [p.alias] } } },
  });
  await docker.start(p.name);
  for (const until = Date.now() + 180000; Date.now() < until; await sleep(2000, t.signal)) {
    if ((await dockerCli(['exec', p.name, ...e.ready], { timeoutMs: 10000, signal: t.signal })).code === 0)
      return { dockerId: id };
    if (!(await docker.inspect(p.name))?.State.Running)
      throw new TaskError(`The ${p.engine} container stopped while starting. It may need more memory.`);
  }
  throw new TaskError(`${p.engine} did not become ready in time`);
}
export async function databaseAction(docker: Docker, p: TaskPayload<'database.action'>) {
  if (p.action === 'start') await docker.start(p.name);
  if (p.action === 'restart') await docker.restart(p.name, 30);
  if (p.action === 'stop' || p.action === 'delete') await docker.stop(p.name, 30);
  if (p.action === 'delete') {
    await docker.remove(p.name);
    await docker.removeVolume(p.volumeName);
  }
  return {};
}
export async function removeImages(docker: Docker, p: TaskPayload<'image.remove'>) {
  let removed = 0;
  for (const tag of p.imageTags)
    if ((await docker.call('DELETE', `/images/${encodeURIComponent(tag)}`, undefined, [404])) !== null) removed++;
  return { removed };
}
