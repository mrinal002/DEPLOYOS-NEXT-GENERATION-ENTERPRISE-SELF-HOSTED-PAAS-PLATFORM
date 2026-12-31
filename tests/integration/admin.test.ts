import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { startFakeAgent } from '../harness/fake-agent';
import { PASSWORD, User, startStack, until, type Stack } from '../harness/stack';

let s: Stack;
beforeAll(async () => {
  s = await startStack();
});
afterAll(() => s?.stop());
const me = async (u: User) => (await u.ok('GET', '/auth/me')).user;
const workspace = async (u: User) => (await u.ok('GET', '/organizations'))[0].id as string;
async function administrator(permissions: string[]) {
  const u = await s.user('Helper'),
    id = (await me(u)).id;
  await s.admin.ok('POST', `/admin/users/${id}/verify`);
  await s.admin.ok('PUT', `/admin/administrators/${id}`, { permissions });
  return { u, id };
}
const code = async (u: User, m: string, path: string, b?: unknown) =>
  (await u.raw(m, `/api/v1${path}`, b)).body?.error?.code;

describe('administrators', () => {
  it('have only what the super administrator gave them', async () => {
    const { u, id } = await administrator(['users.read']);
    expect(await u.status('GET', '/admin/users')).toBe(200);
    for (const [m, path, body] of [
      ['GET', '/admin/settings'],
      ['GET', '/admin/audit'],
      ['GET', '/servers'],
      ['GET', '/admin/deployments'],
      ['POST', '/admin/users', { email: 'x@example.com', name: 'X' }],
      ['PUT', `/admin/administrators/${id}`, { permissions: ['audit.read'] }],
      ['POST', '/admin/administrators/transfer', { userId: id, password: PASSWORD }],
    ] as const)
      expect([path, await u.status(m, path, body)]).toEqual([path, 403]);
    await s.admin.ok('DELETE', `/admin/administrators/${id}`);
    expect(await u.status('GET', '/admin/users')).toBe(403);
  });
  it('cannot touch each other, the super administrator, or themselves', async () => {
    const a = await administrator(['users.read', 'users.manage']),
      b = await administrator(['users.read']),
      root = (await me(s.admin)).id;
    for (const id of [b.id, root])
      for (const [path, body] of [
        ['suspend', { reason: 'x' }],
        ['reset-credentials', {}],
        ['delete', { confirm: 'x' }],
        ['sign-out', {}],
      ] as const)
        expect(await a.u.status('POST', `/admin/users/${id}/${path}`, body)).toBe(403);
    expect(await a.u.status('POST', `/admin/users/${a.id}/suspend`, { reason: 'x' })).toBe(409);
    expect(await s.admin.status('POST', `/admin/users/${root}/suspend`, { reason: 'x' })).toBe(409);
  });
  it('there is always exactly one super administrator', async () => {
    const { u, id } = await administrator(['users.read']);
    const root = (await me(s.admin)).id;
    expect(await s.admin.status('POST', '/admin/administrators/transfer', { userId: id, password: 'wrong' })).toBe(403);
    await expect(s.db.user.update({ where: { id }, data: { isSuperAdmin: true } })).rejects.toThrow();
    await s.admin.ok('POST', '/admin/administrators/transfer', { userId: id, password: PASSWORD });
    expect((await me(s.admin)).isSuperAdmin).toBe(false);
    await u.ok('POST', '/admin/administrators/transfer', { userId: root, password: PASSWORD });
    expect(await s.db.user.count({ where: { isSuperAdmin: true } })).toBe(1);
  });
});

describe('users', () => {
  it('are created, edited, verified, reset, and deleted with safeguards', async () => {
    const made = await s.admin.ok('POST', '/admin/users', { email: 'New@Example.com', name: 'New', planId: 'pro' });
    const id = made.user.id,
      u = new User(s.base, 'new@example.com');
    expect(await s.admin.status('POST', '/admin/users', { email: 'new@example.com', name: 'Twice' })).toBe(409);
    await u.ok('POST', '/auth/reset-password', {
      token: new URL(made.url).searchParams.get('token'),
      password: PASSWORD,
    });
    await u.ok('POST', '/auth/login', { email: u.email, password: PASSWORD });
    const org = await workspace(u);
    expect((await u.ok('GET', `/organizations/${org}/billing`)).subscription.planId).toBe('pro');

    const { token } = await u.ok('POST', '/auth/tokens', { name: 'ci', organizationId: org });
    const reset = await s.admin.ok('POST', `/admin/users/${id}/reset-credentials`);
    expect(await u.status('GET', '/auth/me')).toBe(401);
    expect(await u.status('POST', '/auth/login', { email: u.email, password: PASSWORD })).toBe(401);
    const old = await fetch(`${s.base}/api/v1/organizations/${org}/projects`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(old.status).toBe(401);
    const next = { token: new URL(reset.url).searchParams.get('token'), password: `${PASSWORD} 2` };
    await u.ok('POST', '/auth/reset-password', next);
    await u.ok('POST', '/auth/login', { email: u.email, password: next.password });

    await u.ok('POST', '/projects', { organizationId: org, name: 'Keep me' });
    await s.admin.ok('PATCH', `/admin/users/${id}`, { name: 'Renamed' });
    expect((await me(u)).name).toBe('Renamed');
    expect(await code(s.admin, 'POST', `/admin/users/${id}/delete`, { confirm: 'wrong@example.com' })).toBe('INVALID');
    expect(await code(s.admin, 'POST', `/admin/users/${id}/delete`, { confirm: u.email })).toBe('HAS_PROJECTS');
    await s.admin.ok('POST', `/admin/users/${id}/delete`, { confirm: u.email, deleteProjects: true });
    expect(await u.status('GET', '/auth/me')).toBe(401);
    const row = await s.db.user.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ name: 'Deleted user', passwordHash: null });
    expect(await s.db.organization.findUnique({ where: { id: org } })).toMatchObject({ deletedAt: expect.any(Date) });
    // The address can be used again.
    await new User(s.base).ok('POST', '/auth/register', { email: u.email, password: PASSWORD, name: 'Again' });
  });
  it('leave shared organizations to another owner', async () => {
    const first = await s.user('First'),
      second = await s.user('Second'),
      org = await workspace(first);
    const { roles } = await first.ok('GET', `/organizations/${org}/roles`);
    const owner = roles.find((r: { name: string }) => r.name === 'Owner').id;
    const { url } = await first.ok('POST', `/organizations/${org}/invitations`, { email: second.email, roleId: owner });
    await second.ok('POST', '/invitations/accept', { token: new URL(url).searchParams.get('token') });
    const id = (await me(first)).id;
    await s.admin.ok('POST', `/admin/users/${id}/delete`, { confirm: first.email });
    expect((await s.db.organization.findUniqueOrThrow({ where: { id: org } })).ownerId).toBe((await me(second)).id);
    expect(await second.status('GET', `/organizations/${org}/members`)).toBe(200);
  });
  it('change their own password, which signs out their other devices', async () => {
    const u = await s.user(),
      phone = new User(s.base, u.email);
    await phone.ok('POST', '/auth/login', { email: u.email, password: PASSWORD });
    const password = 'another long password';
    expect(await u.status('POST', '/auth/password', { currentPassword: 'wrong', password })).toBe(403);
    await u.ok('POST', '/auth/password', { currentPassword: PASSWORD, password });
    expect(await u.status('GET', '/auth/me')).toBe(200);
    expect(await phone.status('GET', '/auth/me')).toBe(401);
  });
  it('lose live updates the moment they are suspended', async () => {
    const u = await s.user(),
      org = await workspace(u),
      id = (await me(u)).id;
    const ws = new WebSocket(`${s.base.replace('http', 'ws')}/api/v1/ws`, {
      headers: { origin: s.base, cookie: `dos_access=${u.cookies.get('dos_access')}` },
    });
    const messages: string[] = [];
    let closed = 0;
    ws.on('message', (m) => messages.push(String(m)));
    ws.on('close', (c) => (closed = c));
    await new Promise((ok) => ws.once('open', ok));
    ws.send(JSON.stringify({ action: 'subscribe', channel: `org:${org}` }));
    ws.send(JSON.stringify({ action: 'subscribe', channel: `org:${s.organizationId}` }));
    await until('answers', async () => messages.length === 2);
    expect(messages.filter((m) => m.includes('refused'))).toHaveLength(1);
    await s.admin.ok('POST', `/admin/users/${id}/suspend`, { reason: 'Abuse' });
    await until('the socket to close', async () => closed === 4001);
  });
});

describe('limits', () => {
  const service = (u: User, projectId: string, name: string, o: object = {}) =>
    u.raw('POST', '/api/v1/services', { projectId, name, repositoryUrl: 'a/b', ...o });
  const limit = async (u: User, limits: object) =>
    s.admin.ok('PUT', `/admin/users/${(await me(u)).id}/limits`, { limits });
  it('hold when requests arrive at the same moment', async () => {
    const u = await s.user(),
      org = await workspace(u);
    await limit(u, { projects: 4 });
    const all = await Promise.all(
      Array.from({ length: 12 }, (_, i) => u.status('POST', '/projects', { organizationId: org, name: `P${i}` })),
    );
    expect(all.filter((x) => x === 201)).toHaveLength(4);
    expect(all.filter((x) => x === 402)).toHaveLength(8);
    await until('the notice', async () =>
      (await u.ok('GET', '/notifications')).items.some((n: { type: string }) => n.type === 'quota.exceeded'),
    );
  });
  it('cover services, CPU, memory, containers, storage, databases and deployments', async () => {
    await startFakeAgent(s);
    const u = await s.user(),
      org = await workspace(u),
      p = await u.ok('POST', '/projects', { organizationId: org, name: 'P' });
    await limit(u, { services: 2, containers: 3, totalCpu: 2, totalMemoryMb: 1500, storageMb: 1000, databases: 1 });
    const a = (await service(u, p.id, 'a', { replicas: 2 })).body.id,
      b = (await service(u, p.id, 'b', { replicas: 2 })).body.id;
    expect((await service(u, p.id, 'c')).status).toBe(402);
    const deploy = (serviceId: string) => u.raw('POST', '/api/v1/deployments', { serviceId });
    expect((await deploy(a)).status).toBe(201);
    expect((await deploy(a)).status).toBe(201); // replaces the first, so it is not counted twice
    expect((await deploy(b)).body.error.details.limit).toBe('containers');
    await u.ok('PATCH', `/services/${b}`, { replicas: 1, memoryMb: 1024 });
    expect((await deploy(b)).body.error.details.limit).toBe('totalMemoryMb');
    await u.ok('PATCH', `/services/${b}`, { memoryMb: 256, cpu: 1 });
    expect((await deploy(b)).status).toBe(201);
    const data = { projectId: p.id, name: 'db', engine: 'redis', memoryMb: 128, cpu: 0.1 };
    expect((await u.raw('POST', '/api/v1/databases', data)).body.error.details.limit).toBe('containers');
    await limit(u, { databases: 0 });
    expect((await u.raw('POST', '/api/v1/databases', data)).body.error.details.limit).toBe('databases');
    await limit(u, { storageMb: 1000 });
    await u.ok('POST', '/volumes', { projectId: p.id, name: 'v1', sizeMb: 800 });
    expect(await u.status('POST', '/volumes', { projectId: p.id, name: 'v2', sizeMb: 300 })).toBe(402);
    await limit(u, { deploymentsPerMonth: 3 });
    expect((await deploy(a)).body.error.details.limit).toBe('deploymentsPerMonth');
    await limit(u, {});
    await s.db.usageRecord.create({
      data: { organizationId: org, metric: 'network_egress_bytes', period: new Date(), quantity: 1e15 },
    });
    expect((await deploy(a)).body.error.details.limit).toBe('bandwidthMbPerMonth');
  });
  it('gives apps with the same name their own address, even when deployed at the same moment', async () => {
    await startFakeAgent(s);
    const services = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const u = await s.user(),
          p = await u.ok('POST', '/projects', { organizationId: await workspace(u), name: 'Same' });
        return { u, id: (await service(u, p.id, 'name')).body.id as string };
      }),
    );
    const sent = await Promise.all(services.map(({ u, id }) => u.status('POST', '/deployments', { serviceId: id })));
    expect(sent).toEqual(services.map(() => 201));
    const domains = await s.db.domain.findMany({ where: { serviceId: { in: services.map((x) => x.id) } } });
    expect(new Set(domains.map((d) => d.hostname)).size).toBe(6);
  });
  it.each(['user', 'organization'])('let no deployment slip in while a %s is being suspended', async (kind) => {
    const u = await s.user(),
      id = (await me(u)).id,
      org = await workspace(u),
      p = await u.ok('POST', '/projects', { organizationId: org, name: 'Race' }),
      serviceId = (await service(u, p.id, 'race')).body.id as string;
    // Holding the account's lock stops the deployment after its first checks, exactly when the suspension arrives.
    let release!: () => void, locked!: () => void;
    const held = new Promise<void>((ok) => (release = ok)),
      ready = new Promise<void>((ok) => (locked = ok));
    const holder = s.db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(4203, hashtext(${id}))`;
        locked();
        await held;
      },
      { timeout: 20000 },
    );
    await ready;
    const waiting = async () =>
      Number(
        (
          await s.db.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM pg_locks l JOIN pg_database d ON d.oid = l.database
            WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`
        )[0]!.n,
      );
    const deploying = u.status('POST', '/deployments', { serviceId });
    await until('the deployment to wait', async () => (await waiting()) >= 1);
    const path = kind === 'user' ? `/admin/users/${id}/suspend` : `/admin/organizations/${org}/suspend`;
    const suspending = s.admin.ok('POST', path, { reason: 'Abuse' });
    await until('the suspension to be recorded', async () =>
      kind === 'user'
        ? (await s.db.user.findUniqueOrThrow({ where: { id } })).suspendedAt
        : (await s.db.organization.findUniqueOrThrow({ where: { id: org } })).suspendedAt,
    );
    // Without a lock of its own, the suspension finishes here and misses the deployment.
    await Promise.race([suspending, until('the suspension to wait', async () => (await waiting()) >= 2)]);
    release();
    await Promise.all([holder, suspending]);
    expect(await deploying).toBe(403);
    expect(await s.db.deployment.count({ where: { serviceId } })).toBe(0);
  });
  it('cap build time and simultaneous builds, and give everybody a turn', async () => {
    const agent = await startFakeAgent(s, ['build']);
    await s.db.agentTask.updateMany({
      where: { status: 'PENDING' },
      data: { status: 'CANCELLED', handledAt: new Date() },
    });
    const busy = await s.user(),
      quiet = await s.user();
    const queue = async (u: User, n: number) => {
      const p = await u.ok('POST', '/projects', { organizationId: await workspace(u), name: 'Q' });
      for (let i = 0; i < n; i++)
        await u.ok('POST', '/deployments', { serviceId: (await service(u, p.id, `s${i}`)).body.id });
    };
    await limit(busy, { concurrentBuilds: 2, buildSeconds: 120 });
    await queue(busy, 4);
    await queue(quiet, 1);
    const [first, second] = [await agent.lease(), await agent.lease()];
    expect(first).toHaveLength(3); // two for the busy user and one for the other, although it asked last
    expect(first.filter((t) => t.payload.timeoutSeconds === 120)).toHaveLength(2);
    expect(second).toHaveLength(0);
  });
  it('measure bandwidth, and report crashes and recoveries', async () => {
    const agent = await startFakeAgent(s);
    const u = await s.user(),
      org = await workspace(u),
      p = await u.ok('POST', '/projects', { organizationId: org, name: 'Net' }),
      svc = (await service(u, p.id, 'web')).body.id,
      d = (await u.ok('POST', '/deployments', { serviceId: svc })).id;
    const c = await s.db.container.create({
      data: {
        deploymentId: d,
        serverId: agent.serverId,
        replica: 0,
        name: `t-${d}`,
        status: 'RUNNING',
        startedAt: new Date(0),
      },
    });
    const beat = (networkTxBytes: number, running = true) =>
      agent.beat([
        {
          containerId: c.id,
          running,
          restartCount: 0,
          exitCode: running ? null : 1,
          oomKilled: false,
          hostPort: null,
          stats: {
            cpuPercent: 1,
            memoryBytes: 1,
            networkRxBytes: 0,
            networkTxBytes,
            diskReadBytes: 0,
            diskWriteBytes: 0,
          },
        },
      ]);
    const later = () =>
      s.db
        .$executeRaw`UPDATE "Server" SET usage = jsonb_set(usage, '{sampledAt}', '"2026-01-01T00:00:00Z"') WHERE id = ${agent.serverId}::uuid`;
    expect((await beat(1000)).status).toBe(200);
    await later();
    await beat(5000);
    await later();
    await beat(700); // the counter started again
    const sum = await s.db.usageRecord.aggregate({
      where: { organizationId: org, metric: 'network_egress_bytes' },
      _sum: { quantity: true },
    });
    expect(sum._sum.quantity).toBe(5700);
    await beat(700, false);
    await beat(700, true);
    await until('both notices', async () => {
      const types = (await u.ok('GET', '/notifications')).items.map((n: { type: string }) => n.type);
      return types.includes('container.crashed') && types.includes('container.recovered');
    });
  });
});

describe('plans and settings', () => {
  it('edits plans, and refuses to delete one in use', async () => {
    const free = (await s.admin.ok('GET', '/admin/plans')).find((x: { id: string }) => x.id === 'free');
    const limits = { ...free.limits, projects: 1 };
    await s.admin.ok('POST', '/admin/plans', { id: 'tiny', name: 'Tiny', limits });
    expect(await s.admin.status('POST', '/admin/plans', { id: 'bad', name: 'Bad', limits: { projects: 1 } })).toBe(400);
    const u = await s.user(),
      org = await workspace(u);
    await s.admin.ok('PUT', `/admin/organizations/${org}/plan`, { planId: 'tiny' });
    await u.ok('POST', '/projects', { organizationId: org, name: 'One' });
    expect(await u.status('POST', '/projects', { organizationId: org, name: 'Two' })).toBe(402);
    await s.admin.ok('PUT', '/admin/plans/tiny', { name: 'Tiny', limits: { ...limits, projects: 2 } });
    expect(await u.status('POST', '/projects', { organizationId: org, name: 'Two' })).toBe(201);
    expect(await s.admin.status('DELETE', '/admin/plans/tiny')).toBe(409);
    await until('the billing notice', async () =>
      (await u.ok('GET', '/notifications')).items.some((n: { type: string }) => n.type === 'plan.changed'),
    );
  });
  it('closes registration and pauses deployments at once', async () => {
    const u = await s.user(),
      p = await u.ok('POST', '/projects', { organizationId: await workspace(u), name: 'P' }),
      svc = (await u.ok('POST', '/services', { projectId: p.id, name: 'web', repositoryUrl: 'a/b' })).id;
    const settings = await s.admin.ok('GET', '/admin/settings');
    await s.admin.ok('PUT', '/admin/settings', { ...settings, allowRegistration: false, deploymentsPaused: true });
    const register = () =>
      new User(s.base).status('POST', '/auth/register', {
        email: 'late@example.com',
        password: PASSWORD,
        name: 'Late',
      });
    expect(await register()).toBe(403);
    expect(await u.status('POST', '/deployments', { serviceId: svc })).toBe(503);
    await s.admin.ok('PUT', '/admin/settings', settings);
    expect(await register()).toBe(201);
    expect(await u.status('POST', '/deployments', { serviceId: svc })).toBe(201);
  });
  it('announces to everyone and respects notification choices', async () => {
    const u = await s.user();
    await s.admin.ok('POST', '/admin/announcements', { title: 'Maintenance', body: 'Tonight' });
    expect((await u.ok('GET', '/notifications')).items[0]).toMatchObject({
      type: 'announcement',
      title: 'Maintenance',
    });
    await u.ok('PUT', '/notifications/preferences', {
      preferences: [{ event: 'plan.changed', inApp: false, email: false }],
    });
    await s.admin.ok('PUT', `/admin/organizations/${await workspace(u)}/plan`, { planId: 'pro' });
    await until('delivery', async () => !(await s.db.outboxEvent.count({ where: { publishedAt: null } })));
    await new Promise((r) => setTimeout(r, 1000));
    expect(
      (await u.ok('GET', '/notifications')).items.filter((n: { type: string }) => n.type === 'plan.changed'),
    ).toEqual([]);
  });
});

describe('records and constraints', () => {
  it('keeps suspended organizations readable but unchangeable', async () => {
    const u = await s.user(),
      org = await workspace(u);
    await s.admin.ok('POST', `/admin/organizations/${org}/suspend`, { reason: 'Review' });
    expect(await u.status('GET', `/organizations/${org}/projects`)).toBe(200);
    expect(await code(u, 'POST', '/projects', { organizationId: org, name: 'No' })).toBe('ORGANIZATION_SUSPENDED');
    // The organization sees that an administrator acted, but not who or from where.
    const entry = (await u.ok('GET', `/organizations/${org}/audit`)).items[0];
    expect(entry).toMatchObject({
      action: 'admin.organization.suspended',
      actorEmail: 'Platform administrator',
      ip: null,
    });
    await s.admin.ok('POST', `/admin/organizations/${org}/activate`);
    expect(await u.status('POST', '/projects', { organizationId: org, name: 'Yes' })).toBe(201);
  });
  it('records sign-ins and every look at a tenant’s logs', async () => {
    const u = await s.user(),
      org = await workspace(u),
      p = await u.ok('POST', '/projects', { organizationId: org, name: 'P' });
    await u.ok('POST', '/services', { projectId: p.id, name: 'web', repositoryUrl: 'a/b' });
    await u.status('POST', '/auth/login', { email: u.email, password: 'wrong' });
    expect(await s.admin.status('GET', '/admin/logs')).toBe(422);
    await s.admin.ok('GET', `/admin/logs?organizationId=${org}`);
    expect((await u.ok('GET', `/organizations/${org}/audit`)).items[0].action).toBe('admin.logs.viewed');
    const { items } = await s.admin.ok('GET', '/admin/audit?status=SIGN_IN');
    expect(items[0]).toMatchObject({ action: 'auth.login_failed', metadata: { email: u.email } });
  });
  it('the database refuses changes to the audit log and rows that mix tenants', async () => {
    await expect(s.db.auditLog.updateMany({ data: { action: 'x' } })).rejects.toThrow(/audit log/);
    await expect(s.db.auditLog.deleteMany()).rejects.toThrow(/audit log/);
    await expect(s.db.$executeRaw`TRUNCATE "AuditLog"`).rejects.toThrow(/audit log/);
    const [a, b] = [await s.user(), await s.user()],
      [oa, ob] = [await workspace(a), await workspace(b)];
    const pa = await a.ok('POST', '/projects', { organizationId: oa, name: 'A' }),
      pb = await b.ok('POST', '/projects', { organizationId: ob, name: 'B' });
    const svc = await a.ok('POST', '/services', { projectId: pa.id, name: 'web', repositoryUrl: 'a/b' });
    const env = pa.environments[0].id;
    await expect(
      s.db.variable.create({ data: { projectId: pb.id, serviceId: svc.id, scope: 'x', key: 'K' } }),
    ).rejects.toThrow(/tenant_fkey/);
    const row = {
      serviceId: svc.id,
      environmentId: env,
      number: 1,
      trigger: 'MANUAL',
      strategy: 'RECREATE',
      branch: 'main',
      config: {},
      correlationId: svc.id,
      deadlineAt: new Date(),
    } as const;
    await expect(s.db.deployment.create({ data: { ...row, organizationId: ob, projectId: pa.id } })).rejects.toThrow(
      /tenant_fkey/,
    );
    await expect(s.db.deployment.create({ data: { ...row, organizationId: ob, projectId: pb.id } })).rejects.toThrow(
      /tenant_fkey/,
    );
  });
});
