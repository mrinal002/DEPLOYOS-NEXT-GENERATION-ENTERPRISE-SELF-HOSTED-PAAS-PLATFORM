import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { app, startPlatform } from './harness/platform';
import setup from './harness/global';
import { PASSWORD, ROOT } from './harness/stack';

/** Local development: starts the API, an agent and the dashboard with a few real deployments. It needs TEST_DATABASE_URL, and Docker unless the stand-in engine is used. */
const stopRedis = await setup();
const origin = 'http://localhost:5173';
const p = await startPlatform({ PUBLIC_URL: origin });
const { github, production } = p;
const vite = spawn(process.execPath, [join(ROOT, 'apps/dashboard/node_modules/vite/bin/vite.js'), '--strictPort'], {
  cwd: join(ROOT, 'apps/dashboard'),
  env: { ...process.env, API_URL: p.base },
  stdio: 'inherit',
});
const stop = async () => {
  vite.kill();
  await p.end();
  await (stopRedis as unknown as () => Promise<void>)?.();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
console.log(`Dashboard: ${origin}  Sign in: admin@example.com / ${PASSWORD}`);
github.commit('acme/web', app('1'), { message: 'Add storefront' });
github.commit('acme/api', app('1'), { message: 'Add orders endpoint' });
github.commit(
  'acme/broken',
  app('1', {
    'package.json': JSON.stringify({
      name: 'demo',
      dependencies: {},
      scripts: { build: 'node -e "console.error(\'Missing config\');process.exit(2)"' },
    }),
  }),
  { message: 'Change the build' },
);
const web = await p.service('Storefront', 'acme/web'),
  api = await p.service('Orders API', 'acme/api'),
  broken = await p.service('Worker', 'acme/broken');
await p.admin.ok('POST', `/projects/${p.project.id}/variables`, {
  serviceId: web.id,
  environmentId: production,
  variables: [
    { key: 'API_TOKEN', value: 'super-secret-value', isSecret: true },
    { key: 'GREETING', value: 'hello', isSecret: false },
  ],
});
await p.settled(await p.deploy(web.id), 'ACTIVE');
github.commit('acme/web', app('2'), { message: 'Show delivery dates in the basket' });
await p.settled(await p.deploy(web.id), 'ACTIVE');
await p.settled(await p.deploy(api.id), 'ACTIVE');
await p.settled(await p.deploy(broken.id), 'FAILED');
console.log('Seeded');
setInterval(() => {}, 1 << 30);
