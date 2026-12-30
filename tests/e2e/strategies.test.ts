import { afterAll, beforeAll, expect, it } from 'vitest';
import { app, startPlatform, type Platform } from '../harness/platform';
import { until } from '../harness/stack';

let p: Platform;
beforeAll(async () => {
  p = await startPlatform();
});
afterAll(() => p?.end());

const live = async (name: string, o: object = {}) => {
  p.github.commit(`acme/${name}`, app('good'));
  const s = await p.service(name, `acme/${name}`, o);
  await p.settled(await p.deploy(s.id), 'ACTIVE');
  const host = await p.host(s.id);
  await until('route', async () => (await p.edge.get(host)).body === 'good');
  return { id: s.id as string, host };
};

it.concurrent.each(['BLUE_GREEN', 'ROLLING', 'RECREATE'])(
  'keeps the old version when a new one fails (%s)',
  async (strategy) => {
    const name = `keep-${strategy.toLowerCase().replace('_', '-')}`,
      { id, host } = await live(name, { strategy, replicas: 2, cpu: 0.1, memoryMb: 64 });
    p.github.commit(`acme/${name}`, { 'server.js': `console.log('config missing'); process.exit(1);` });
    const bad = await p.deploy(id),
      d = await p.settled(bad, 'FAILED');
    expect(d.failureReason).toContain('exited while starting');
    await until('start log', async () => (await p.logs(bad, 'DEPLOY')).includes('config missing'));
    await until('old version', async () => (await p.edge.get(host)).body === 'good');
    await until(
      'two healthy replicas',
      async () =>
        (await p.db.container.count({
          where: { deployment: { serviceId: id }, status: 'RUNNING', inRotation: true },
        })) === 2,
    );
    p.github.commit(`acme/${name}`, app('fixed'));
    await p.settled(await p.deploy(id), 'ACTIVE');
    await until('fixed version', async () => (await p.edge.get(host)).body === 'fixed');
  },
  120000,
);
