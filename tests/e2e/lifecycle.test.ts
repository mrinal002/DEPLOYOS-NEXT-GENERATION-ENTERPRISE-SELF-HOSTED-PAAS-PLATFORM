import { afterAll, beforeAll, expect, it } from 'vitest';
import WebSocket from 'ws';
import { app, startPlatform, type Platform } from '../harness/platform';
import { until } from '../harness/stack';

let p: Platform;
beforeAll(async () => {
  p = await startPlatform();
});
afterAll(() => p?.end());

it('deploys, updates without downtime, rolls back, restarts, stops and starts', async () => {
  const { github, admin, edge, project } = p;
  const first = github.commit('acme/shop', app('v1'));
  const analysis = await admin.ok('POST', '/repositories/analyze', {
    organizationId: p.organizationId,
    repositoryUrl: `${github.base}/acme/shop`,
  });
  const done = await until('analysis', async () => {
    const a = await admin.ok('GET', `/analyses/${analysis.id}`);
    return a.status === 'SUCCEEDED' && a;
  });
  expect(done).toMatchObject({
    commitSha: first,
    branches: ['main'],
    report: { plan: { language: 'Node.js', startCommand: 'node server.js' } },
  });

  const service = await p.service('web', 'acme/shop');
  await admin.ok('POST', `/projects/${project.id}/variables`, {
    serviceId: service.id,
    variables: [
      { key: 'API_TOKEN', value: 'super-secret-token' },
      { key: 'GREETING', value: 'hello there', isSecret: false },
    ],
  });
  const ws = new WebSocket(`${p.base.replace('http', 'ws')}/api/v1/ws`, {
      headers: { cookie: `dos_access=${admin.cookies.get('dos_access')}`, origin: p.base },
    }),
    live: string[] = [];
  await new Promise((r) => ws.once('open', r));
  ws.on('message', (m) => {
    const e = JSON.parse(String(m));
    if (e.data?.state) live.push(e.data.state);
  });
  ws.send(JSON.stringify({ action: 'subscribe', channel: `org:${p.organizationId}` }));
  await new Promise((r) => ws.once('message', r));

  const v1 = await p.deploy(service.id),
    d1 = await p.settled(v1, 'ACTIVE');
  expect(d1.events.map((e: { toState: string }) => e.toState)).toEqual([
    'QUEUED',
    'PREPARING',
    'CLONING',
    'DETECTING',
    'BUILDING',
    'SCHEDULING',
    'STARTING',
    'HEALTH_CHECKING',
    'ACTIVE',
  ]);
  expect(d1.commitSha).toBe(first);
  await until('live updates', async () => live.includes('ACTIVE'));
  ws.close();
  const host = await p.host(service.id);
  expect(host).toBe('web-shop.apps.test');
  await until('route', async () => (await edge.get(host)).body === 'v1');
  expect((await edge.get(host, '/env')).body).toBe('hello there');

  expect(await p.logs(v1)).toContain('Checked out');
  const runtime = await until('runtime logs', async () => {
    const l = await p.logs(v1, 'RUNTIME');
    return l.includes('booting v1') && l;
  });
  expect(runtime).toContain('token=••••••');
  expect(JSON.stringify(await p.db.logEntry.findMany({ select: { message: true } }))).not.toContain(
    'super-secret-token',
  );
  expect((await admin.ok('GET', `/services/${service.id}/logs?kind=RUNTIME&search=booting`)).items).toHaveLength(1);
  await until('metrics', async () => (await admin.ok('GET', `/services/${service.id}/metrics`)).length > 0);

  // Request continuously through the update and the rollback. Every request must succeed.
  const seen: string[] = [];
  let on = true;
  const load = (async () => {
    while (on) {
      const r = await edge.get(host);
      seen.push(r.status === 200 ? r.body : `error ${r.status}`);
    }
  })();
  github.commit('acme/shop', app('v2'));
  const v2 = await p.deploy(service.id);
  await p.settled(v2, 'ACTIVE');
  await until('v2', async () => (await edge.get(host)).body === 'v2');
  await admin.ok('POST', `/projects/${project.id}/variables`, {
    serviceId: service.id,
    variables: [{ key: 'GREETING', value: 'changed', isSecret: false }],
  });
  const back = await admin.ok('POST', `/deployments/${v1}/rollback`);
  await p.settled(back.id, 'ACTIVE');
  await until('v1 again', async () => (await edge.get(host)).body === 'v1');
  on = false;
  await load;
  expect(seen.filter((x) => x.startsWith('error'))).toEqual([]);
  expect(new Set(seen)).toEqual(new Set(['v1', 'v2']));
  expect((await edge.get(host, '/env')).body).toBe('hello there'); // a rollback also restores the variables
  expect((await p.deployment(v2)).state).toBe('STOPPED');
  await until(
    'old containers removed',
    async () => (await p.db.container.count({ where: { status: 'RUNNING' } })) === 1,
  );

  await admin.ok('POST', `/services/${service.id}/restart`);
  await until(
    'restart',
    async () => (await p.db.agentTask.count({ where: { kind: 'container.restart', status: 'SUCCEEDED' } })) === 1,
  );
  await until('answer after restart', async () => (await edge.get(host)).body === 'v1');
  await admin.ok('POST', `/services/${service.id}/stop`);
  await until('no route', async () => (await edge.get(host)).status === 404);
  await p.settled((await admin.ok('POST', `/services/${service.id}/start`)).id, 'ACTIVE');
  await until('answer after start', async () => (await edge.get(host)).body === 'v1');
  const notes = await until('notifications', async () => {
    const n = await admin.ok('GET', '/notifications');
    return n.items.some((x: { type: string }) => x.type === 'deployment.rolled_back') && n;
  });
  expect(notes.items.some((n: { type: string }) => n.type === 'deployment.completed')).toBe(true);
}, 120000);

it('detects a crash and recovers', async () => {
  p.github.commit('acme/crash', app('c1'));
  const s = await p.service('crashy', 'acme/crash'),
    id = await p.deploy(s.id);
  await p.settled(id, 'ACTIVE');
  const host = await p.host(s.id);
  await until('route', async () => (await p.edge.get(host)).body === 'c1');
  await p.edge.get(host, '/crash').catch(() => {});
  await until('crash event', () => p.db.outboxEvent.findFirst({ where: { type: 'container.crashed' } }));
  await until('recovery', async () => (await p.edge.get(host)).body === 'c1');
  expect((await p.deployment(id)).containers[0].restartCount).toBeGreaterThan(0);
});
