import { afterAll, beforeAll, expect, it } from 'vitest';
import { startFakeAgent } from '../harness/fake-agent';
import { startStack, type Stack } from '../harness/stack';

let s: Stack, agent: Awaited<ReturnType<typeof startFakeAgent>>, project: any;
beforeAll(async () => {
  s = await startStack({
    S3_ENDPOINT: 'http://127.0.0.1:1',
    S3_PUBLIC_ENDPOINT: 'http://storage.test',
    S3_BUCKET: 'b',
    S3_ACCESS_KEY: 'k',
    S3_SECRET_KEY: 's',
  });
  await s.admin.ok('PUT', `/admin/organizations/${s.organizationId}/plan`, { planId: 'enterprise' });
  agent = await startFakeAgent(s);
  await agent.beat();
  project = await s.admin.ok('POST', '/projects', { organizationId: s.organizationId, name: 'Shop' });
});
afterAll(() => s?.stop());
const next = async (kind: string) => {
  const [t] = await agent.lease('runtime');
  expect(t?.kind).toBe(kind);
  return t!;
};
const finish = (id: string, result: object = {}) => agent.post(`tasks/${id}/finish`, { status: 'succeeded', result });
const fail = (id: string, error: string) =>
  agent.post(`tasks/${id}/finish`, { status: 'failed', error, retryable: false });
const create = (name: string, engine: string) =>
  s.admin.ok('POST', '/databases', { projectId: project.id, name, engine, memoryMb: 512 });
const read = (id: string) => s.admin.ok('GET', `/databases/${id}`);

it('creates a database, links it to a service and never exposes its password', async () => {
  const d = await create('Main DB', 'postgres');
  expect(JSON.stringify(d)).not.toContain('credentials');
  const t = await next('database.create');
  expect(t.payload).toMatchObject({
    engine: 'postgres',
    alias: 'main-db',
    credentials: { username: 'app', database: 'app' },
  });
  const password = (t.payload as any).credentials.password as string;
  expect(password.length).toBeGreaterThan(30);
  // The queue row and the database row hold no readable password.
  expect(JSON.stringify([await s.db.agentTask.findMany(), await s.db.databaseInstance.findMany()])).not.toContain(
    password,
  );
  await finish(t.id, { dockerId: 'x' });
  expect((await read(d.id)).status).toBe('RUNNING');
  const c = await s.admin.ok('GET', `/databases/${d.id}/credentials`);
  expect(c.reference).toBe('${{main-db.URL}}');
  expect(c.URL).toBe(`postgresql://app:${password}@main-db:5432/app`);
  expect(await s.db.auditLog.count({ where: { action: 'database.credentials_viewed' } })).toBe(1);
});
it('reports a failed database, retries it, and deletes it by name only', async () => {
  const d = await create('Broken', 'mysql');
  await fail((await next('database.create')).id, 'The image could not be downloaded');
  expect(await read(d.id)).toMatchObject({ status: 'FAILED', error: 'The image could not be downloaded' });
  // Starting it again retries the creation.
  await s.admin.ok('POST', `/databases/${d.id}/start`);
  expect((await read(d.id)).status).toBe('CREATING');
  await fail((await next('database.create')).id, 'Still no image');
  expect(await s.admin.status('POST', `/databases/${d.id}/delete`, { confirm: 'wrong' })).toBe(422);
  await s.admin.ok('POST', `/databases/${d.id}/delete`, { confirm: 'Broken' });
  const t = await next('database.action');
  expect(t.payload).toMatchObject({ action: 'delete' });
  await finish(t.id);
  expect(await s.admin.status('GET', `/databases/${d.id}`)).toBe(404);
});
it('stores backups through signed addresses and restores only finished ones', async () => {
  const d = await create('Orders', 'postgres');
  await finish((await next('database.create')).id, { dockerId: 'x' });
  const b = await s.admin.ok('POST', `/databases/${d.id}/backups`);
  expect(await s.admin.status('POST', `/backups/${b.id}/restore`)).toBe(409);
  const t = await next('backup.create');
  expect((t.payload as any).uploadUrl).toMatch(/^http:\/\/storage\.test\/b\/backups\/.+X-Amz-Signature=/);
  await finish(t.id, { sizeBytes: 1234, sha256: 'c'.repeat(64) });
  await s.admin.ok('POST', `/backups/${b.id}/restore`);
  expect(await s.admin.status('POST', `/backups/${b.id}/restore`)).toBe(409);
  const r = await next('backup.restore');
  expect(r.payload).toMatchObject({ sha256: 'c'.repeat(64) });
  await fail(r.id, 'The backup file is damaged, so nothing was changed');
  expect((await read(d.id)).backups[0]).toMatchObject({
    status: 'SUCCEEDED',
    sizeBytes: 1234,
    restoreStatus: 'FAILED',
    restoreError: 'The backup file is damaged, so nothing was changed',
  });
});
it('protects attached volumes and removes detached ones', async () => {
  const service = await s.admin.ok('POST', '/services', { projectId: project.id, name: 'web', repositoryUrl: 'a/b' });
  const v = await s.admin.ok('POST', '/volumes', { projectId: project.id, name: 'uploads', sizeMb: 500 });
  await s.admin.ok('POST', `/volumes/${v.id}/attach`, { serviceId: service.id, mountPath: '/data' });
  expect(await s.admin.status('POST', `/volumes/${v.id}/delete`, { confirm: 'uploads' })).toBe(409);
  expect(await s.admin.status('PATCH', `/services/${service.id}`, { replicas: 2 })).toBe(409);
  await s.admin.ok('POST', `/volumes/${v.id}/detach`);
  await s.admin.ok('POST', `/volumes/${v.id}/delete`, { confirm: 'uploads' });
  await finish((await next('volume.remove')).id);
  expect(await s.admin.ok('GET', `/projects/${project.id}/volumes`)).toEqual([]);
});
it('hides data from people outside the organization', async () => {
  const outsider = await s.user(),
    d = await s.db.databaseInstance.findFirstOrThrow();
  for (const [m, p] of [
    ['GET', `/databases/${d.id}`],
    ['GET', `/databases/${d.id}/credentials`],
    ['POST', `/databases/${d.id}/stop`],
  ] as const)
    expect(await outsider.status(m, p)).toBe(404);
});
