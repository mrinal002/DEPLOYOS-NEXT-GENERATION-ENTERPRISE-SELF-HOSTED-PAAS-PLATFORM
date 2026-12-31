import { afterAll, beforeAll, expect, it } from 'vitest';
import { startPlatform, type Platform } from '../harness/platform';
import { until } from '../harness/stack';

let p: Platform;
beforeAll(async () => {
  p = await startPlatform();
});
afterAll(() => p?.end());

const server = (body: string) =>
  `require('http').createServer((q, s) => s.end(${body})).listen(process.env.PORT, '0.0.0.0');\n`;
const files = (broken = false) => ({
  'compose.yml': `services:
  web:
    build: ./web
    ports: ["8080:3000"]
    environment: { DOMAIN: "\${DOMAIN}", API_URL: "\${API_URL}", MODE: "\${MODE:-plain}" }
    depends_on: [api]
  api:
    build: ./api
    environment: { API_SECRET: "\${API_SECRET:?required}", WORD: "\${WORD:?required}" }
`,
  '.env.example': 'DOMAIN=example.com\nAPI_URL=https://example.com/api\nAPI_SECRET=CHANGE_ME\nWORD=\n',
  'web/Dockerfile': 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nCMD ["node","server.js"]\n',
  'web/server.js': server('[process.env.DOMAIN, process.env.API_URL, process.env.MODE].join(" ")'),
  'api/Dockerfile': 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 4000\nCMD ["node","server.js"]\n',
  'api/server.js': broken ? 'process.exit(2)\n' : server('"api"'),
});
async function analyse(repo: string) {
  const { id } = await p.admin.ok('POST', '/repositories/analyze', {
    organizationId: p.organizationId,
    repositoryUrl: `${p.github.base}/${repo}`,
  });
  return until('analysis', async () => {
    const a = await p.admin.ok('GET', `/analyses/${id}`);
    return a.status !== 'PENDING' && a;
  });
}
const create = (analysisId: string, o: object = {}) => ({
  organizationId: p.organizationId,
  analysisId,
  name: 'Whole',
  branch: 'main',
  variables: { WORD: 'hello' },
  ...o,
});

it('turns a Compose file into one running project', async () => {
  p.github.commit('acme/whole', files());
  const a = await analyse('acme/whole');
  expect(a.report.stack.services.map((s: { name: string }) => s.name)).toEqual(['web', 'api']);

  const refused = await p.admin.raw('POST', '/api/v1/stacks', create(a.id, { variables: {} }));
  expect(refused.status).toBe(422);
  expect(JSON.stringify(refused.body)).toContain('WORD');
  expect(await (await p.user('Other')).status('POST', '/stacks', create(a.id))).toBe(404);

  const evil = [{ name: 'api', cpu: 0.5, memoryMb: 128, image: '127.0.0.1:5000/deployos/other' }];
  expect(await p.admin.status('POST', '/stacks', create(a.id, { services: evil }))).toBe(422);

  const r = await p.admin.ok('POST', '/stacks', create(a.id));
  expect(r.errors).toEqual([]);
  expect(r.deployments).toHaveLength(2);
  const [api, web] = await Promise.all(r.deployments.map((d: string) => p.settled(d, 'ACTIVE')));
  expect([api.service.name, web.service.name]).toEqual(['api', 'web']);
  const start = (d: any) => Date.parse(d.events.find((e: any) => e.toState === 'HEALTH_CHECKING').createdAt);
  expect(start(web)).toBeGreaterThanOrEqual(Date.parse(api.finishedAt)); // it waited for what it depends on

  await until('route', async () => (await p.edge.get('whole.apps.test')).status === 200);
  expect((await p.edge.get('whole.apps.test')).body).toBe('whole.apps.test http://whole.apps.test/api plain');
  const vars = await p.admin.ok('GET', `/projects/${r.projectId}/variables?serviceId=${api.service.id}`);
  const secret = vars.find((v: { key: string }) => v.key === 'API_SECRET');
  expect(secret).toMatchObject({ isSecret: true, value: null });
  expect((await p.admin.ok('GET', `/variables/${secret.id}/value`)).value).toMatch(/^[0-9a-f]{48}$/);

  const again = await p.admin.ok('POST', `/projects/${r.projectId}/deploy`);
  expect(again.deployments).toHaveLength(2);
  await Promise.all(again.deployments.map((d: string) => p.settled(d, 'ACTIVE')));
});
it('does not start a service when the one it needs fails', async () => {
  p.github.commit('acme/broken', files(true));
  const a = await analyse('acme/broken');
  const r = await p.admin.ok('POST', '/stacks', create(a.id, { name: 'Broken' }));
  const [, web] = await Promise.all(r.deployments.map((d: string) => p.settled(d, 'FAILED')));
  expect(web.failureReason).toBe('Not started, because api is not running');
});
it('deletes a project together with its data only when told to', async () => {
  const f = files();
  p.github.commit('acme/kept', {
    ...f,
    'compose.yml': f['compose.yml'].replace('build: ./api', 'build: ./api\n    volumes: ["data:/data"]'),
  });
  const a = await analyse('acme/kept');
  const r = await p.admin.ok('POST', '/stacks', create(a.id, { name: 'Kept' }));
  await Promise.all(r.deployments.map((d: string) => p.settled(d, 'ACTIVE')));
  const where = { where: { projectId: r.projectId } };
  expect(await p.db.volume.count(where)).toBe(1);
  expect(await p.admin.status('POST', `/projects/${r.projectId}/delete`, { confirm: 'Kept' })).toBe(409);
  expect(await p.admin.status('POST', `/projects/${r.projectId}/delete`, { confirm: 'wrong', deleteData: true })).toBe(
    422,
  );
  expect(await p.db.volume.count(where)).toBe(1);
  expect(await p.admin.status('POST', `/projects/${r.projectId}/delete`, { confirm: 'Kept', deleteData: true })).toBe(
    204,
  );
  await until('volume removed', async () => (await p.db.volume.count(where)) === 0);
});
it('refuses a project while deployments are paused, and leaves nothing behind', async () => {
  const a = await analyse('acme/whole');
  const pause = (deploymentsPaused: boolean) =>
    p.admin.ok('PUT', '/admin/settings', {
      allowRegistration: false,
      defaultPlanId: 'free',
      supportEmail: '',
      deploymentsPaused,
    });
  const before = await p.db.project.count();
  await pause(true);
  try {
    expect(await p.admin.status('POST', '/stacks', create(a.id, { name: 'Paused' }))).toBe(503);
  } finally {
    await pause(false);
  }
  expect(await p.db.project.count()).toBe(before);
});

it('runs a job once before what needs it, and gives both the same volume', async () => {
  const job = 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node","job.js"]\n';
  const compose = `services:
  web:
    build: ./web
    ports: ["8080:3000"]
    volumes: ["files:/files"]
    depends_on: { migrate: { condition: service_completed_successfully } }
  migrate: { build: ./job, volumes: ["files:/data"] }
`;
  const web = files();
  const repo = (code: number) => ({
    'compose.yml': compose,
    'web/Dockerfile': web['web/Dockerfile'],
    'web/server.js': server('"up"'),
    'job/Dockerfile': job,
    'job/job.js': `console.log("tables ready"); setTimeout(() => process.exit(${code}), 1500);\n`,
  });
  p.github.commit('acme/jobs', repo(0));
  const a = await analyse('acme/jobs');
  const r = await p.admin.ok('POST', '/stacks', create(a.id, { name: 'Jobs', variables: {} }));
  const all = await Promise.all(r.deployments.map((d: string) => p.settled(d, 'ACTIVE')));
  const of = (name: string) => all.find((d) => d.service.name === name);
  const at = Date.parse(of('web').events.find((e: any) => e.toState === 'HEALTH_CHECKING').createdAt);
  expect(at).toBeGreaterThanOrEqual(Date.parse(of('migrate').finishedAt));
  // Finished is not crashed, and frees its memory.
  await until('job stopped', async () => {
    const c = await p.db.container.findFirstOrThrow({ where: { deploymentId: of('migrate').id } });
    expect(c.status).not.toBe('CRASHED');
    return c.status === 'STOPPED';
  });
  expect(await p.db.volume.count({ where: { projectId: r.projectId } })).toBe(1);
  const starts = await p.db.agentTask.findMany({
    where: { kind: 'container.start' },
    orderBy: { createdAt: 'desc' },
    take: 2,
  });
  const mounts = starts.map((t) => (t.payload as any).mounts[0]);
  expect(mounts.map((m) => m.path).sort()).toEqual(['/data', '/files']);
  expect(mounts[0].volumeName).toBe(mounts[1].volumeName);

  p.github.commit('acme/badjob', repo(4));
  const b = await analyse('acme/badjob');
  const bad = await p.admin.ok('POST', '/stacks', create(b.id, { name: 'Bad job', variables: {} }));
  const ended = await Promise.all(bad.deployments.map((d: string) => p.settled(d, 'FAILED')));
  expect(ended.map((d) => d.failureReason).sort()).toEqual([
    'Not started, because migrate is not running',
    'This job failed with exit code 4',
  ]);
});
it('asks for agreement first when the analysis says so', async () => {
  p.github.commit('acme/vpn', {
    ...files(),
    'compose.yml': `services:
  web: { build: ./web, network_mode: "service:vpn" }
  api: { build: ./api }
  vpn: { image: qmcgaw/gluetun, devices: [/dev/net/tun], ports: ["8080:3000"] }
`,
  });
  const a = await analyse('acme/vpn');
  const refused = await p.admin.raw('POST', '/api/v1/stacks', create(a.id, { name: 'Vpn', variables: {} }));
  expect(refused.status).toBe(422);
  expect(JSON.stringify(refused.body)).toContain('VPN');
});
