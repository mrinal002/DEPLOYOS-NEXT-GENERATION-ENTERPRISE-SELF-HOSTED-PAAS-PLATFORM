import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PASSWORD, User, startStack, type Stack } from '../harness/stack';

let s: Stack, outsider: User;
beforeAll(async () => {
  s = await startStack();
  outsider = await s.user('Outsider');
});
afterAll(() => s?.stop());

describe('access policy', () => {
  it('refuses anonymous access to every documented route except the public ones', async () => {
    const spec = (await (await fetch(`${s.base}/api/openapi.json`)).json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const open: string[] = [],
      anon = new User(s.base);
    let n = 0;
    for (const [path, ops] of Object.entries(spec.paths))
      for (const method of Object.keys(ops)) {
        n++;
        anon.ip = `203.0.113.${n % 250}`;
        const r = await anon.raw(
          method.toUpperCase(),
          path.replace(/\{\w+\}/g, '00000000-0000-4000-8000-000000000000'),
          method === 'get' ? undefined : {},
        );
        if (r.body?.error?.code !== 'UNAUTHENTICATED') open.push(`${method} ${path}`);
      }
    expect(n).toBeGreaterThan(90);
    expect(open.sort()).toEqual(
      [
        'get /api/v1/auth/github',
        'get /api/v1/auth/github/callback',
        'get /api/v1/auth/status',
        'post /agent/v1/register',
        'post /api/v1/auth/forgot-password',
        'post /api/v1/auth/login',
        'post /api/v1/auth/register',
        'post /api/v1/auth/reset-password',
        'post /api/v1/auth/setup',
        'post /api/v1/auth/verify-email',
        'post /api/v1/webhooks/github',
      ].sort(),
    );
  });
  it('hides one organization from members of another', async () => {
    const { admin, organizationId } = s;
    const p = await admin.ok('POST', '/projects', { organizationId, name: 'Secret' });
    const svc = await admin.ok('POST', '/services', {
      projectId: p.id,
      name: 'web',
      repositoryUrl: 'https://github.com/a/b',
    });
    const mine = await outsider.ok('POST', '/organizations', { name: 'Mine' });
    const own = await outsider.ok('POST', '/projects', { organizationId: mine.id, name: 'Own' });
    for (const [m, u, b] of [
      ['GET', `/projects/${p.id}`],
      ['GET', `/services/${svc.id}`],
      ['GET', `/organizations/${organizationId}/members`],
      ['GET', `/services/${svc.id}/logs`],
      ['PATCH', `/services/${svc.id}`, { name: 'x' }],
      ['POST', '/deployments', { serviceId: svc.id }],
      ['POST', `/projects/${p.id}/variables`, { variables: [{ key: 'A', value: '1' }] }],
      ['POST', '/services', { projectId: p.id, name: 'x', repositoryUrl: 'a/b' }],
      ['GET', `/deployments?organizationId=${organizationId}`],
    ] as const)
      expect([u, await outsider.status(m, u, b)]).toEqual([u, 404]);
    // IDs from another organization are refused even inside a request the caller may otherwise make.
    expect(
      await outsider.status('POST', `/projects/${own.id}/variables`, {
        serviceId: svc.id,
        variables: [{ key: 'A', value: '1' }],
      }),
    ).toBe(404);
    expect(await outsider.status('GET', `/projects/${own.id}/variables?serviceId=${svc.id}`)).toBe(404);
    expect(
      await admin.status('POST', '/deployments', { serviceId: svc.id, environmentId: own.environments[0].id }),
    ).toBe(404);
    expect(await outsider.status('GET', '/servers')).toBe(403);
  });
  it('enforces roles, and stops members granting more than they have', async () => {
    const { admin, organizationId } = s,
      dev = await s.user('Dev');
    const { roles } = await admin.ok('GET', `/organizations/${organizationId}/roles`);
    const role = (n: string) => roles.find((r: { name: string }) => r.name === n).id;
    const invite = async (u: User, r: string) => {
      const { url } = await admin.ok('POST', `/organizations/${organizationId}/invitations`, {
        email: u.email,
        roleId: role(r),
      });
      return new URL(url).searchParams.get('token')!;
    };
    const token = await invite(dev, 'Viewer');
    expect(await outsider.status('POST', '/invitations/accept', { token })).toBe(403);
    await dev.ok('POST', '/invitations/accept', { token });
    expect(await dev.status('POST', '/invitations/accept', { token })).toBe(400);
    expect(await dev.status('GET', `/organizations/${organizationId}/projects`)).toBe(200);
    expect(await dev.status('POST', '/projects', { organizationId, name: 'No' })).toBe(403);
    const me = (await dev.ok('GET', '/auth/me')).user.id,
      owner = (await admin.ok('GET', '/auth/me')).user.id;
    expect(await dev.status('PATCH', `/organizations/${organizationId}/members/${me}`, { roleId: role('Owner') })).toBe(
      403,
    );
    await admin.ok('PATCH', `/organizations/${organizationId}/members/${me}`, { roleId: role('Admin') });
    expect(await dev.status('PATCH', `/organizations/${organizationId}/members/${me}`, { roleId: role('Owner') })).toBe(
      403,
    );
    expect(await dev.status('DELETE', `/organizations/${organizationId}/members/${owner}`)).toBe(403);
    expect(await admin.status('DELETE', `/organizations/${organizationId}/members/${owner}`)).toBe(409);
    expect(
      await dev.status('POST', `/organizations/${organizationId}/roles`, {
        name: 'Sneaky',
        permissions: ['billing.manage'],
      }),
    ).toBe(403);
    await dev.ok('POST', `/organizations/${organizationId}/roles`, {
      name: 'Deployer',
      permissions: ['project.read', 'deployment.create'],
    });
    const audit = await admin.ok('GET', `/organizations/${organizationId}/audit`);
    expect(audit.items.map((a: { action: string }) => a.action)).toEqual(
      expect.arrayContaining(['member.invited', 'member.joined', 'member.role_changed', 'role.created']),
    );
  });
});
describe('sessions', () => {
  it('blocks cross-site requests', async () => {
    const u = await s.user();
    expect(
      (await u.raw('POST', '/api/v1/organizations', { name: 'x' }, { origin: 'https://evil.example' })).body.error.code,
    ).toBe('CSRF');
    const res = await fetch(`${s.base}/api/v1/organizations`, {
      method: 'POST',
      headers: { cookie: `dos_access=${u.cookies.get('dos_access')}`, 'content-type': 'application/json' },
      body: '{"name":"x"}',
    });
    expect(res.status).toBe(403);
  });
  it('rotates refresh tokens and revokes the session when an old one is reused', async () => {
    const u = await s.user(),
      old = u.cookies.get('dos_refresh')!;
    expect(await u.status('POST', '/auth/refresh')).toBe(204);
    expect(u.cookies.get('dos_refresh')).not.toBe(old);
    await s.db.session.updateMany({
      where: { user: { email: u.email } },
      data: { rotatedAt: new Date(Date.now() - 60000) },
    });
    const thief = new User(s.base);
    thief.cookies.set('dos_refresh', old);
    expect(await thief.status('POST', '/auth/refresh')).toBe(401);
    expect(await u.status('GET', '/auth/me')).toBe(401);
  });
  it('signs out at once, limits guessing, and does not reveal accounts', async () => {
    const u = await s.user(),
      copy = new User(s.base, u.email);
    copy.cookies = new Map(u.cookies);
    await u.ok('POST', '/auth/logout');
    expect(await copy.status('GET', '/auth/me')).toBe(401);
    const bad = await copy.raw('POST', '/api/v1/auth/login', { email: u.email, password: 'nope' }),
      missing = await copy.raw('POST', '/api/v1/auth/login', { email: 'nobody@example.com', password: 'nope' });
    expect([bad.status, bad.body.error.message]).toEqual([missing.status, missing.body.error.message]);
    const codes = [];
    for (let i = 0; i < 10; i++)
      codes.push(await copy.status('POST', '/auth/login', { email: u.email, password: 'nope' }));
    expect(codes.at(-1)).toBe(429);
  });
  it('only lets the setup token be used once', async () => {
    expect(
      await new User(s.base).status('POST', '/auth/setup', {
        setupToken: 'wrong',
        email: 'x@example.com',
        password: PASSWORD,
        name: 'X',
        organizationName: 'X',
      }),
    ).toBe(403);
    expect(
      await new User(s.base).status('POST', '/auth/setup', {
        setupToken: 'setup-token',
        email: 'x@example.com',
        password: PASSWORD,
        name: 'X',
        organizationName: 'X',
      }),
    ).toBe(409);
  });
  it('limits API tokens to their organization', async () => {
    const { token } = await s.admin.ok('POST', '/auth/tokens', { name: 'ci', organizationId: s.organizationId });
    const other = await s.admin.ok('POST', '/organizations', { name: 'Other' });
    const call = (p: string) =>
      fetch(`${s.base}/api/v1${p}`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.status);
    expect(await call(`/organizations/${s.organizationId}/projects`)).toBe(200);
    expect(await call(`/organizations/${other.id}/projects`)).toBe(404);
    expect(await call('/auth/sessions')).toBe(403);
  });
});
describe('secrets and input', () => {
  it('stores variables encrypted, masks them, and audits reveals', async () => {
    const { admin, organizationId, db } = s,
      p = await admin.ok('POST', '/projects', { organizationId, name: 'Vars' });
    await admin.ok('POST', `/projects/${p.id}/variables`, {
      variables: [
        { key: 'KEY', value: 'top-secret-value' },
        { key: 'MODE', value: 'dark', isSecret: false },
      ],
    });
    const list = await admin.ok('GET', `/projects/${p.id}/variables`);
    expect(list.map((v: { key: string; value: string | null }) => [v.key, v.value])).toEqual([
      ['KEY', null],
      ['MODE', 'dark'],
    ]);
    expect(JSON.stringify(await db.variableVersion.findMany())).not.toContain('top-secret');
    expect((await admin.ok('GET', `/variables/${list[0].id}/value`)).value).toBe('top-secret-value');
    expect(await db.auditLog.count({ where: { action: 'variable.revealed' } })).toBe(1);
    await admin.ok('POST', `/projects/${p.id}/variables/import`, { dotenv: 'KEY=two\nNEW="a b"' });
    expect(
      (await admin.ok('GET', `/projects/${p.id}/variables`)).find((v: { key: string }) => v.key === 'KEY').version,
    ).toBe(2);
    expect(s.api.output).not.toContain('top-secret-value');
  });
  it.each([
    'http://127.0.0.1/a/b',
    'https://169.254.169.254/a/b',
    'file:///etc/passwd',
    'https://internal.example/a/b',
  ])('refuses the repository URL %s', async (repositoryUrl) =>
    expect(
      await s.admin.status('POST', '/repositories/analyze', { organizationId: s.organizationId, repositoryUrl }),
    ).toBe(422),
  );
  it('refuses private webhook targets, platform domains, and unverified domains', async () => {
    const { admin, organizationId } = s,
      p = await admin.ok('POST', '/projects', { organizationId, name: 'Dom' }),
      svc = await admin.ok('POST', '/services', { projectId: p.id, name: 'web', repositoryUrl: 'a/b' });
    expect(
      await admin.status('POST', `/organizations/${organizationId}/channels`, {
        kind: 'WEBHOOK',
        target: 'https://10.0.0.5/x',
        events: ['deployment.failed'],
      }),
    ).toBe(422);
    expect(await admin.status('POST', '/domains', { serviceId: svc.id, hostname: 'x.apps.test' })).toBe(422);
    const d = await admin.ok('POST', '/domains', { serviceId: svc.id, hostname: 'shop.invalid-domain-for-tests.com' });
    expect(d.records[0].name).toBe('_deployos.shop.invalid-domain-for-tests.com');
    expect(await admin.status('POST', `/domains/${d.id}/verify`)).toBe(422);
  });
  it('protects internal endpoints and never leaks stack traces', async () => {
    for (const p of ['/internal/traefik', '/metrics']) expect((await fetch(s.base + p)).status).toBe(401);
    const r = await s.admin.raw('POST', '/api/v1/projects', '{bad');
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).not.toMatch(/\\n\s+at |node_modules/);
  });
  it('does not pretend to take payments', async () => {
    expect(await s.admin.status('POST', `/organizations/${s.organizationId}/billing/checkout`, { planId: 'pro' })).toBe(
      501,
    );
    const small = await s.user('Small'),
      o = await small.ok('POST', '/organizations', { name: 'Tiny' });
    for (let i = 0; i < 3; i++) await small.ok('POST', '/projects', { organizationId: o.id, name: `P${i}` });
    expect(await small.status('POST', '/projects', { organizationId: o.id, name: 'P4' })).toBe(402);
    // A second organization does not give the same person a second allowance.
    const [workspace] = (await small.ok('GET', '/organizations')).filter((x: { id: string }) => x.id !== o.id);
    expect(await small.status('POST', '/projects', { organizationId: workspace.id, name: 'P4' })).toBe(402);
    await s.admin.ok('PUT', `/admin/organizations/${o.id}/plan`, { planId: 'pro' });
    expect(await small.status('POST', '/projects', { organizationId: o.id, name: 'P4' })).toBe(201);
  });
});
