import type { LeasedTask, TaskPayload } from '@deployos/contracts';
import { createLogger } from '@deployos/logger';
import { readFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { createServer } from 'node:http';
import { cpus, freemem, totalmem } from 'node:os';
import { createBackup, restoreBackup } from './backup.js';
import { analyzeRepo, buildImage, cleanWork } from './build.js';
import { ApiError, Client, TaskContext } from './client.js';
import { VERSION, config, localAddresses } from './config.js';
import { Docker } from './docker.js';
import { CancelledError, TaskError } from './exec.js';
import { LogShipper } from './logs.js';
import {
  createDatabase,
  databaseAction,
  removeImages,
  restartContainer,
  startContainer,
  stopContainer,
} from './runtime.js';

const log = createLogger('agent');
const docker = new Docker(config.DOCKER_API);
const client = new Client();
const active = new Map<string, { role: 'build' | 'runtime'; context: TaskContext; done: Promise<void> }>();
const queues = new Map<string, Promise<unknown>>();
let draining = false,
  stopping = false,
  lastBeat = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Work on the same container runs in order, so a stop and a restart can never overlap. */
function inOrder<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  queues.set(key, next);
  void next
    .catch(() => {})
    .finally(() => {
      if (queues.get(key) === next) queues.delete(key);
    });
  return next;
}
function execute(t: LeasedTask, c: TaskContext): Promise<unknown> {
  switch (t.kind) {
    case 'repo.analyze':
      return analyzeRepo(t.payload, c);
    case 'image.build':
      return buildImage(docker, t.payload, c);
    case 'container.start':
      return inOrder(t.payload.name, () => startContainer(docker, t.payload as TaskPayload<'container.start'>, c));
    case 'container.stop':
      return inOrder(t.payload.name, () => stopContainer(docker, t.payload as TaskPayload<'container.stop'>));
    case 'container.restart':
      return inOrder(t.payload.name, () => restartContainer(docker, t.payload as TaskPayload<'container.restart'>, c));
    case 'image.remove':
      return removeImages(docker, t.payload);
    case 'database.create':
      return inOrder(t.payload.name, () => createDatabase(docker, t.payload as TaskPayload<'database.create'>, c));
    case 'database.action':
      return inOrder(t.payload.name, () => databaseAction(docker, t.payload as TaskPayload<'database.action'>));
    case 'backup.create':
      return inOrder(t.payload.volumeName, () => createBackup(docker, t.payload as TaskPayload<'backup.create'>, c));
    case 'backup.restore':
      return inOrder(t.payload.volumeName, () => restoreBackup(docker, t.payload as TaskPayload<'backup.restore'>, c));
    case 'volume.remove':
      return docker.removeVolume(t.payload.volumeName).then(() => ({}));
  }
}
async function handle(t: LeasedTask, context: TaskContext) {
  log.info({ taskId: t.id, kind: t.kind, attempt: t.attempt }, 'task started');
  let outcome: Parameters<Client['finish']>[1];
  try {
    outcome = { status: 'succeeded', result: await execute(t, context) };
  } catch (e) {
    if (e instanceof CancelledError || context.signal.aborted)
      outcome = stopping
        ? { status: 'failed', error: 'The worker shut down', retryable: true }
        : { status: 'cancelled' };
    else {
      const known = e instanceof TaskError;
      if (!known) log.error({ err: e, taskId: t.id }, 'unexpected task error');
      const message = known
        ? context.redact(e.message)
        : 'The worker hit an unexpected error. Its log has the details.';
      context.log(message, 'stderr');
      outcome = { status: 'failed', error: message, retryable: !known || e.retryable };
    }
  }
  await context.close();
  for (let wait = 1000; ; wait = Math.min(wait * 2, 30000)) {
    try {
      await client.finish(t.id, outcome);
      break;
    } catch (e) {
      if ((e instanceof ApiError && e.status < 500) || (stopping && wait > 4000)) {
        log.warn({ err: (e as Error).message, taskId: t.id }, 'task result not accepted');
        break;
      }
      await sleep(wait);
    }
  }
  log.info({ taskId: t.id, kind: t.kind, outcome: outcome.status }, 'task finished');
}
async function leaseLoop(role: 'build' | 'runtime', slots: number) {
  while (!stopping) {
    const free = slots - [...active.values()].filter((a) => a.role === role).length;
    if (free < 1) {
      await sleep(300);
      continue;
    }
    try {
      for (const t of await client.lease([role], free)) {
        const context = new TaskContext(t.id, client);
        const done = handle(t, context).finally(() => active.delete(t.id));
        active.set(t.id, { role, context, done });
      }
    } catch (e) {
      if (!stopping) log.warn({ err: (e as Error).message }, 'could not lease work');
      await sleep(3000);
    }
  }
}
let cpuBefore = cpuTimes();
function cpuTimes() {
  return cpus().reduce(
    (s, c) => {
      const t = Object.values(c.times).reduce((a, b) => a + b, 0);
      return { idle: s.idle + c.times.idle, total: s.total + t };
    },
    { idle: 0, total: 0 },
  );
}
async function machine() {
  const now = cpuTimes(),
    total = now.total - cpuBefore.total,
    busy = total ? (1 - (now.idle - cpuBefore.idle) / total) * 100 : 0;
  cpuBefore = now;
  let free = freemem();
  // On Linux "free" leaves out reclaimable cache, which would make a healthy server look full.
  try {
    free = Number(/MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))![1]) * 1024;
  } catch {
    /* not Linux */
  }
  const disk = await statfs(config.DATA_DIR),
    mb = 1048576;
  return {
    usage: {
      cpuPercent: Math.max(0, busy),
      memoryUsedMb: (totalmem() - free) / mb,
      diskUsedMb: ((disk.blocks - disk.bfree) * disk.bsize) / mb,
    },
    capacity: { cpus: cpus().length, memoryMb: totalmem() / mb, diskMb: (disk.blocks * disk.bsize) / mb },
  };
}
let memoryChecked = Date.now();
async function heartbeat(shipper: LogShipper) {
  const since = memoryChecked;
  memoryChecked = Date.now();
  const starved = await docker.outOfMemory(since - 5000);
  const list = await docker.managed();
  shipper.sync(list);
  const apps = list.filter((c) => c.Labels['deployos.container']);
  const containers = [];
  for (let i = 0; i < apps.length; i += 10)
    containers.push(
      ...(await Promise.all(
        apps.slice(i, i + 10).map(async (c) => {
          const [info, stats] = await Promise.all([
            docker.inspect(c.Id),
            c.State === 'running' ? docker.stats(c.Id).catch(() => null) : null,
          ]);
          const bound = Object.values(info?.HostConfig.PortBindings ?? {})[0]?.[0]?.HostPort;
          return {
            containerId: c.Labels['deployos.container']!,
            running: !!info?.State.Running && !info.State.Restarting,
            exitCode: info?.State.ExitCode ?? null,
            restartCount: info?.RestartCount ?? 0,
            oomKilled: !!info?.State.OOMKilled || starved.has(c.Id),
            hostPort: bound ? Number(bound) : null,
            stats,
          };
        }),
      )),
    );
  const databases = list
    .filter((c) => c.Labels['deployos.database'])
    .map((c) => ({ databaseId: c.Labels['deployos.database']!, running: c.State === 'running' }));
  const reply = await client.heartbeat({
    ...(await machine()),
    activeTasks: [...active.keys()],
    containers,
    databases,
  });
  lastBeat = Date.now();
  if (reply.draining !== draining) {
    draining = reply.draining;
    log.info({ draining }, 'drain state changed');
  }
  for (const id of reply.cancelTasks) active.get(id)?.context.controller.abort();
  for (const ref of reply.removeContainers) {
    const name = ref.startsWith('id:') ? apps.find((c) => c.Labels['deployos.container'] === ref.slice(3))?.Id : ref;
    if (name) {
      log.info({ container: ref }, 'removing a leftover container');
      await inOrder(ref, () => docker.remove(name));
    }
  }
}
async function main() {
  const info = (await docker.info())!;
  if (!localAddresses().includes(config.BIND_ADDRESS))
    log.warn({ address: config.BIND_ADDRESS }, 'BIND_ADDRESS is not an address of this machine');
  cleanWork();
  const registered = await client.connect(async () => ({
    name: config.AGENT_NAME,
    advertiseAddress: config.ADVERTISE_ADDRESS,
    roles: config.AGENT_ROLES,
    version: VERSION,
    capacity: (await machine()).capacity,
    capabilities: {
      dockerVersion: info.ServerVersion,
      os: info.OperatingSystem,
      arch: info.Architecture,
      securityOptions: info.SecurityOptions ?? [],
    },
  }));
  log.info({ registered, roles: client.roles, docker: info.ServerVersion }, 'agent connected');
  const shipper = new LogShipper(docker, client);
  const health = createServer((_q, res) => {
    const ok = Date.now() - lastBeat < config.HEARTBEAT_MS * 4;
    res
      .writeHead(ok ? 200 : 503, { 'content-type': 'application/json' })
      .end(JSON.stringify({ status: ok ? 'ok' : 'disconnected', draining, activeTasks: active.size }));
  }).listen(config.HEALTH_PORT, '127.0.0.1');
  if (client.roles.includes('build')) void leaseLoop('build', config.BUILD_SLOTS);
  if (client.roles.includes('runtime')) void leaseLoop('runtime', config.RUNTIME_SLOTS);
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log.info({ activeTasks: active.size }, 'shutting down; app containers keep running');
    for (const a of active.values()) if (a.role === 'build') a.context.controller.abort();
    await Promise.race([Promise.allSettled([...active.values()].map((a) => a.done)), sleep(25000)]);
    await shipper.stop();
    health.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop).on('SIGINT', stop);
  while (!stopping) {
    await heartbeat(shipper).catch((e: Error) => {
      log.warn({ err: e.message }, 'heartbeat failed');
      if (e instanceof ApiError && e.status === 401) {
        log.fatal('This server was removed from the control plane');
        process.exit(1);
      }
    });
    await sleep(config.HEARTBEAT_MS);
  }
}
main().catch((e) => {
  log.fatal({ err: e }, 'agent failed to start');
  process.exit(1);
});
