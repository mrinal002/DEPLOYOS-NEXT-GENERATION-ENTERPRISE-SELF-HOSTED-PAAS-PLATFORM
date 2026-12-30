// Installs DeployOS from this checkout on a real Linux server and uses it. It changes the machine, so run it only on a disposable one: sudo node tests/install/smoke.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
if (process.env.DISPOSABLE_SERVER !== 'yes') {
  console.error('Set DISPOSABLE_SERVER=yes to confirm that this machine can be changed.');
  process.exit(2);
}
const base = 'http://127.0.0.1.sslip.io',
  apps = 'apps.127.0.0.1.sslip.io',
  password = `Smoke-${Date.now()}-test`;
const sh = (...a) => {
  console.log(`$ ${a.join(' ')}`);
  execFileSync(a[0], a.slice(1), { stdio: 'inherit' });
};
const setting = (k) =>
  readFileSync('/etc/deployos/deployos.env', 'utf8')
    .split('\n')
    .findLast((l) => l.startsWith(`${k}=`))
    .slice(k.length + 1);
const cookies = new Map();
async function api(method, path, body) {
  const r = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: {
      'x-deployos-client': '1',
      cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body && JSON.stringify(body),
  });
  for (const c of r.headers.getSetCookie()) {
    const [k, ...v] = c.split(';')[0].split('=');
    cookies.set(k, v.join('='));
  }
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
const until = async (what, seconds, fn) => {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Timed out: ${what} (${last?.message ?? last})`);
};
const live = (id) =>
  until(`deployment ${id}`, 600, async () => {
    const d = await api('GET', `/deployments/${id}`);
    if (d.state === 'FAILED') {
      console.error((await api('GET', `/deployments/${id}/logs?limit=100`)).items.map((l) => l.message).join('\n'));
      console.error(d.failureReason);
      process.exit(1);
    }
    return d.state === 'ACTIVE' && d;
  });
const ok = (m) => console.log(`PASS ${m}`);

sh('bash', 'scripts/install.sh', '--http', '--domain', '127.0.0.1.sslip.io', '--apps-domain', apps);
sh('deployos', 'status');
const page = await (await fetch(`${base}/projects`)).text();
if (!page.includes('id="app"')) throw new Error('The dashboard is not served');
ok('dashboard is served through the proxy');
if ((await fetch(`${base}/internal/traefik`)).headers.get('content-type')?.includes('json'))
  throw new Error('Internal routes are public');
ok('internal routes are not public');
await api('POST', '/auth/setup', {
  setupToken: setting('SETUP_TOKEN'),
  email: 'smoke@example.com',
  password,
  name: 'Smoke',
  organizationName: 'Smoke',
});
const organizationId = (await api('GET', '/organizations'))[0].id;
ok('administrator created');
await api('PUT', `/admin/organizations/${organizationId}/plan`, { planId: 'enterprise' }); // the free plan allows two databases
const project = await api('POST', '/projects', { organizationId, name: 'Smoke' }),
  environmentId = project.environments[0].id;
const service = await api('POST', '/services', {
  projectId: project.id,
  name: 'web',
  repositoryUrl: 'https://github.com/heroku/node-js-getting-started',
  healthCheck: { path: '/', timeoutSeconds: 90 },
});
const first = await api('POST', '/deployments', { serviceId: service.id });
await live(first.id);
const url = (await api('GET', `/services/${service.id}`)).urls[0].url;
const open = () => until(url, 60, async () => (await fetch(url)).ok);
await open();
ok(`app is live at ${url}`);
const second = await api('POST', '/deployments', { serviceId: service.id });
await live(second.id);
await open();
ok('second deployment');
await live((await api('POST', `/deployments/${first.id}/rollback`)).id);
await open();
ok('rollback');

for (const engine of ['postgres', 'mysql', 'redis']) {
  const d = await api('POST', '/databases', {
    projectId: project.id,
    environmentId,
    name: `${engine}-db`,
    engine,
    memoryMb: 512,
  });
  await until(`${engine} to run`, 300, async () => {
    const x = await api('GET', `/databases/${d.id}`);
    if (x.status === 'FAILED') throw new Error(x.error);
    return x.status === 'RUNNING';
  });
  await api('POST', `/databases/${d.id}/backups`);
  const b = await until(`${engine} backup`, 180, async () => {
    const x = (await api('GET', `/databases/${d.id}`)).backups[0];
    if (x?.status === 'FAILED') throw new Error(x.error);
    return x?.status === 'SUCCEEDED' && x;
  });
  if (!b.objectKey) throw new Error('The backup did not reach object storage');
  await api('POST', `/backups/${b.id}/restore`);
  await until(
    `${engine} restore`,
    180,
    async () => (await api('GET', `/databases/${d.id}`)).backups[0].restoreStatus === 'SUCCEEDED',
  );
  ok(`${engine}: create, back up, restore`);
}
sh('deployos', 'backup');
await api('PATCH', `/projects/${project.id}`, { name: 'Changed after backup' });
const file = readdirSync('/var/backups/deployos')
  .filter((f) => f.endsWith('.tar'))
  .sort()
  .at(-1);
sh('deployos', 'restore', `/var/backups/deployos/${file}`, '--yes');
if ((await until('sign-in after restore', 60, () => api('GET', `/projects/${project.id}`))).name !== 'Smoke')
  throw new Error('The restore did not bring back the old name');
await open();
ok('platform backup and restore');
sh('deployos', 'upgrade', '--source', process.cwd());
await open();
sh('deployos', 'status');
ok('upgrade');
sh('deployos', 'uninstall', '--delete-data', '--yes');
const left = execFileSync('docker', ['ps', '-aq', '--filter', 'label=deployos.managed=true']).toString().trim();
if (left) throw new Error('Containers were left behind');
ok('uninstall');
