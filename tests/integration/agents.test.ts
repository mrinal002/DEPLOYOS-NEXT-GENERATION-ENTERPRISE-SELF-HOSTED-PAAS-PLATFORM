import { afterAll, beforeAll, expect, it } from 'vitest';
import { startFakeAgent } from '../harness/fake-agent';
import { sleep, startStack, until, type Stack } from '../harness/stack';

let s: Stack, serviceId: string;
beforeAll(async () => {
  s = await startStack({ LEASE_SECONDS: '2', OFFLINE_AFTER_SECONDS: '3', REDIS_URL: 'redis://127.0.0.1:1' });
  const p = await s.admin.ok('POST', '/projects', { organizationId: s.organizationId, name: 'P' });
  serviceId = (await s.admin.ok('POST', '/services', { projectId: p.id, name: 'web', repositoryUrl: 'a/b' })).id;
});
afterAll(() => s?.stop());
const fakeAgent = (roles?: string[]) => startFakeAgent(s, roles);
const deploy = async (key?: string) =>
  (await s.admin.ok('POST', '/deployments', { serviceId }, key ? { 'idempotency-key': key } : {})).id as string;
const plan = {
  language: 'x',
  framework: null,
  runtimeVersion: null,
  packageManager: null,
  installCommand: null,
  buildCommand: null,
  startCommand: null,
  outputDirectory: null,
  port: 3000,
  portSource: 'default',
  healthCheckPath: null,
  requiredVariables: [],
  dockerfile: null,
  dockerfilePath: 'Dockerfile',
  recommended: { cpu: 1, memoryMb: 1 },
};
const built = {
  status: 'succeeded',
  result: {
    commitSha: 'a'.repeat(40),
    commitMessage: 'm',
    commitAuthor: 'a',
    imageTag: 't',
    imageBytes: 1,
    plan,
    report: { plan, evidence: [], warnings: [], monorepo: null, composeServices: [] },
  },
};

it('works while Redis is down, and reports it', async () =>
  expect(await (await fetch(`${s.base}/health/ready`)).json()).toMatchObject({
    status: 'degraded',
    database: 'ok',
    redis: 'down',
  }));
it('accepts a registration token once and rejects bad credentials', async () => {
  const a = await fakeAgent();
  expect(await a.again()).toBe(401);
  expect(
    (
      await fetch(`${s.base}/agent/v1/heartbeat`, {
        method: 'POST',
        headers: { authorization: `Bearer ${a.serverId}.wrong`, 'content-type': 'application/json' },
        body: '{}',
      })
    ).status,
  ).toBe(401);
  await s.admin.ok('DELETE', `/servers/${a.serverId}`);
  expect((await a.beat()).status).toBe(401);
});
it('gives each task to one agent and ignores repeated results', async () => {
  const [a, b] = [await fakeAgent(), await fakeAgent()],
    id = await deploy();
  const [x, y] = await Promise.all([a.lease(), b.lease()]);
  expect(x.length + y.length).toBe(1);
  const [owner, other, task] = x.length ? [a, b, x[0]!] : [b, a, y[0]!];
  expect((await other.post(`tasks/${task.id}/finish`, built)).status).toBe(404);
  await owner.post(`tasks/${task.id}/finish`, built);
  await owner.post(`tasks/${task.id}/finish`, built);
  expect(await s.db.container.count({ where: { deploymentId: id } })).toBe(1);
  const [start] = await owner.lease('runtime');
  expect(start!.payload).toMatchObject({ port: 3000, networkName: expect.stringContaining('deployos-env-') });
  await owner.post(`tasks/${start!.id}/finish`, { status: 'succeeded', result: { dockerId: 'd', hostPort: 20001 } });
  expect((await s.admin.ok('GET', `/deployments/${id}`)).state).toBe('ACTIVE');
  const routes = await (
    await fetch(`${s.base}/internal/traefik`, { headers: { 'x-internal-token': s.env.INTERNAL_TOKEN! } })
  ).json();
  expect(JSON.stringify(routes)).toContain('http://10.0.0.9:20001');
  // A crash report takes the container out of routing until it runs again.
  const containerId = start!.payload.containerId,
    report = { containerId, exitCode: 1, restartCount: 0, oomKilled: false, hostPort: 20001, stats: null };
  await owner.beat([{ ...report, running: false }]);
  expect((await s.db.container.findUniqueOrThrow({ where: { id: containerId } })).status).toBe('CRASHED');
  expect(
    await (
      await fetch(`${s.base}/internal/traefik`, { headers: { 'x-internal-token': s.env.INTERNAL_TOKEN! } })
    ).json(),
  ).toEqual({});
  await owner.beat([{ ...report, running: true, restartCount: 1 }]);
  expect((await s.db.container.findUniqueOrThrow({ where: { id: containerId } })).status).toBe('RUNNING');
});
it('returns the first deployment for a repeated idempotency key', async () => {
  const [a, b] = await Promise.all([deploy('k1'), deploy('k1')]);
  expect(a).toBe(b);
});
it('retries a build when its worker dies, then fails with a reason', async () => {
  const id = await deploy(),
    a = await fakeAgent(['build']);
  expect((await a.lease())[0]!.attempt).toBe(1);
  await until('requeue', async () => (await s.admin.ok('GET', `/deployments/${id}`)).state === 'QUEUED');
  const again = await until('second attempt', async () => (await a.lease())[0]);
  expect(again.attempt).toBe(2);
  await until('failure', async () => (await s.admin.ok('GET', `/deployments/${id}`)).state === 'FAILED');
  expect((await s.admin.ok('GET', `/deployments/${id}`)).failureReason).toBe('The worker stopped responding');
});
it('marks silent servers offline, and online when they return', async () => {
  const a = await fakeAgent(['runtime']),
    status = async () => (await s.db.server.findUniqueOrThrow({ where: { id: a.serverId } })).status;
  await until('offline', async () => (await status()) === 'OFFLINE');
  expect(await s.db.outboxEvent.count({ where: { type: 'worker.disconnected' } })).toBeGreaterThan(0);
  await a.beat();
  expect(await status()).toBe('ONLINE');
});
it('gives draining servers no new work, and fails deployments past their deadline', async () => {
  await s.db.server.updateMany({ data: { draining: true } });
  const a = await fakeAgent(),
    id = await deploy();
  await s.admin.ok('PATCH', `/servers/${a.serverId}`, { draining: true });
  expect(await a.lease()).toEqual([]);
  await s.db.deployment.update({ where: { id }, data: { deadlineAt: new Date(0) } });
  await until('deadline', async () => (await s.admin.ok('GET', `/deployments/${id}`)).state === 'FAILED');
  expect((await s.admin.ok('GET', `/deployments/${id}`)).failureReason).toContain('No build worker');
  await sleep(50);
});
it('finishes work that was recorded but not handled before a control-plane crash', async () => {
  await s.db.server.updateMany({ data: { draining: true } });
  const a = await fakeAgent(),
    id = await deploy(),
    [t] = await a.lease();
  await s.api.kill();
  await s.db.agentTask.update({
    where: { id: t!.id },
    data: { status: 'SUCCEEDED', result: built.result, finishedAt: new Date(Date.now() - 10000) },
  });
  s.api.start();
  await s.ready();
  const state = () =>
    s.db.deployment.findUniqueOrThrow({ where: { id }, select: { state: true, failureReason: true } });
  await until('recovery', async () => (await state()).state === 'STARTING', 15000).catch(async (e) => {
    throw new Error(
      `${e.message}; ${JSON.stringify(await state())} ${JSON.stringify(await s.db.agentTask.findUnique({ where: { id: t!.id } }))}\n${s.api.output.slice(-1500)}`,
    );
  });
});
