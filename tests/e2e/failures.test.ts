import { afterAll, beforeAll, expect, it } from 'vitest';
import { app, startPlatform, type Platform } from '../harness/platform';
import { until } from '../harness/stack';

let p: Platform;
beforeAll(async () => {
  p = await startPlatform();
});
afterAll(() => p?.end());

it('explains a missing repository, branch, and unsupported project', async () => {
  const s = await p.service('missing', 'acme/none');
  expect((await p.settled(await p.deploy(s.id), 'FAILED')).failureReason).toContain('not found');
  p.github.commit('acme/empty', { 'README.md': 'hi' });
  const e = await p.service('empty', 'acme/empty');
  expect((await p.settled(await p.deploy(e.id), 'FAILED')).failureReason).toContain('No supported language');
  expect((await p.settled(await p.deploy(e.id, { branch: 'nope' }), 'FAILED')).failureReason).toContain(
    'was not found',
  );
});
it('reports a failing build command and gives it the build secrets', async () => {
  const sha = p.github.commit(
    'acme/bad',
    app('x', {
      'package.json': JSON.stringify({ scripts: { build: 'node build.js' } }),
      'build.js': `console.log('token is ' + process.env.TOKEN); process.exit(process.env.TOKEN ? 7 : 0)`,
    }),
  );
  const s = await p.service('bad', 'acme/bad');
  await p.admin.ok('POST', `/projects/${p.project.id}/variables`, {
    serviceId: s.id,
    variables: [{ key: 'TOKEN', value: `it's-a-$ecret` }],
  });
  const id = await p.deploy(s.id);
  const failed = await p.settled(id, 'FAILED');
  expect(failed.failureReason).toContain('npm run build');
  expect(failed.commitSha).toBe(sha);
  const log = await p.logs(id);
  expect(log).toContain('token is ••••••');
  expect(log).not.toContain('$ecret');
});
it('fails the health check when the app never listens', async () => {
  p.github.commit('acme/deaf', app('x', { 'server.js': 'setInterval(() => {}, 1000)' }));
  const s = await p.service('deaf', 'acme/deaf', { healthCheck: { path: null, timeoutSeconds: 5 } });
  expect((await p.settled(await p.deploy(s.id), 'FAILED')).failureReason).toContain('health check did not pass');
});
it('cancels a running build, and a newer deployment replaces an older one', async () => {
  p.github.commit(
    'acme/slow',
    app('slow', {
      'package.json': JSON.stringify({ scripts: { build: 'node wait.js' } }),
      'wait.js': 'setTimeout(() => {}, 15000)',
    }),
  );
  const s = await p.service('slow', 'acme/slow'),
    a = await p.deploy(s.id);
  await until('building', async () => (await p.deployment(a)).state === 'BUILDING');
  const b = await p.deploy(s.id);
  expect((await p.deployment(a)).failureReason ?? (await p.deployment(a)).state).toBe('CANCELLED');
  await until('second build', async () => (await p.deployment(b)).state === 'BUILDING');
  await p.admin.ok('POST', `/deployments/${b}/cancel`);
  expect(await p.admin.status('POST', `/deployments/${b}/cancel`)).toBe(409);
  await until(
    'agent stops',
    async () => (await p.db.agentTask.count({ where: { subjectId: { in: [a, b] }, status: 'LEASED' } })) === 0,
    12000,
  );
});
it('refuses a deployment that does not fit on any server', async () => {
  p.github.commit('acme/huge', app('x'));
  const s = await p.service('huge', 'acme/huge', { memoryMb: 131072 });
  await p.db.server.updateMany({ data: { memoryMb: 8192 } });
  expect((await p.settled(await p.deploy(s.id), 'FAILED')).failureReason).toMatch(/No runtime server has/);
});
