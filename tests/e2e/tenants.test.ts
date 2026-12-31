import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { app, startPlatform, type Platform } from '../harness/platform';
import { PASSWORD, REAL_DOCKER, User, until } from '../harness/stack';

/** The acceptance scenarios for a platform shared by two administrators and two unrelated users, in order. */
let p: Platform, adminB: User;
type Tenant = {
  user: User;
  id: string;
  org: string;
  project: string;
  service: string;
  deployment: string;
  host: string;
  repo: string;
};
const A = { repo: 'alice/shop' } as Tenant,
  B = { repo: 'bob/blog' } as Tenant;
const FINAL = ['ACTIVE', 'FAILED', 'CANCELLED', 'STOPPED'];
const wait = REAL_DOCKER ? 300000 : 40000;

beforeAll(async () => {
  p = await startPlatform();
  p.github.commit(A.repo, app('a1'), { private: true });
  p.github.commit(B.repo, app('b1'), { private: true });
});
afterAll(() => p?.end());

const settle = async (t: Tenant, id: string) => {
  const d = await until(
    'the deployment to finish',
    async () => {
      const x = await t.user.ok('GET', `/deployments/${id}`);
      return FINAL.includes(x.state) ? x : null;
    },
    wait,
  );
  expect([d.state, d.failureReason]).toEqual(['ACTIVE', null]);
  return d;
};
const workspace = async (u: User) => (await u.ok('GET', '/organizations'))[0].id as string;
async function connect(u: User, org: string, code: string) {
  const to = await u.raw('GET', `/api/v1/auth/github/connect?organizationId=${org}`);
  const state = new URL(to.headers.get('location')!).searchParams.get('state')!;
  return (await u.raw('GET', `/api/v1/auth/github/callback?code=${code}&state=${state}`)).headers.get('location');
}
const logs = async (u: User, id: string, kind: string) =>
  ((await u.ok('GET', `/deployments/${id}/logs?kind=${kind}&limit=1000`)).items as { message: string }[])
    .map((l) => l.message)
    .join('\n');

it('1. an administrator creates a user, who chooses their own password', async () => {
  const adminBEmail = 'admin-b@example.com';
  const made = await p.admin.ok('POST', '/admin/users', { email: adminBEmail, name: 'Admin B' });
  expect(JSON.stringify(made)).not.toMatch(/passwordHash/);
  adminB = new User(p.base, adminBEmail);
  const token = new URL(made.url).searchParams.get('token')!;
  await adminB.ok('POST', '/auth/reset-password', { token, password: PASSWORD });
  await adminB.ok('POST', '/auth/login', { email: adminBEmail, password: PASSWORD });
  expect(await adminB.status('GET', '/admin/users')).toBe(403);
  await p.admin.ok('PUT', `/admin/administrators/${made.user.id}`, {
    permissions: ['users.read', 'users.manage', 'tenants.read', 'tenants.manage', 'deployments.read'],
  });
  expect(await adminB.status('GET', '/admin/users')).toBe(200);
});
it('2-3. both users register, sign in, and get separate workspaces', async () => {
  for (const [t, name] of [
    [A, 'Alice'],
    [B, 'Bob'],
  ] as const) {
    t.user = await p.user(name);
    await t.user.ok('POST', '/auth/logout');
    await t.user.ok('POST', '/auth/login', { email: t.user.email, password: PASSWORD });
    t.id = (await t.user.ok('GET', '/auth/me')).user.id;
    t.org = await workspace(t.user);
  }
  expect(A.org).not.toBe(B.org);
});
it('4-5. each user connects their own GitHub account', async () => {
  expect(await connect(A.user, A.org, 'alice')).toBe(`${p.base}/github`);
  expect(await connect(B.user, B.org, 'bob')).toBe(`${p.base}/github`);
  // Nobody can attach GitHub to somebody else's workspace.
  expect((await B.user.raw('GET', `/api/v1/auth/github/connect?organizationId=${A.org}`)).status).toBe(404);
  const accounts = await A.user.ok('GET', '/github/accounts');
  expect(accounts.map((a: { login: string }) => a.login)).toEqual(['alice']);
  const seen = JSON.stringify([
    accounts,
    await A.user.ok('GET', `/organizations/${A.org}/git-connections`),
    await p.admin.ok('GET', '/admin/github-connections'),
    await p.db.githubAccount.findMany(),
  ]);
  expect(p.github.userTokens().filter((t) => seen.includes(t))).toEqual([]);
});
it('6-8. each user imports a private repository and creates a project', async () => {
  for (const t of [A, B]) {
    const [c] = await t.user.ok('GET', `/organizations/${t.org}/git-connections`);
    const list = await t.user.ok('GET', `/git-connections/${c.id}/repositories`);
    expect(list.items.map((r: { fullName: string }) => r.fullName)).toEqual([t.repo]);
    const other = t === A ? B : A;
    expect(
      await t.user.status('POST', '/repositories', {
        organizationId: t.org,
        connectionId: c.id,
        fullName: other.repo,
      }),
    ).toBe(404);
    const repo = await t.user.ok('POST', '/repositories', {
      organizationId: t.org,
      connectionId: c.id,
      fullName: t.repo,
    });
    t.project = (await t.user.ok('POST', '/projects', { organizationId: t.org, name: 'Site' })).id;
    t.service = (
      await t.user.ok('POST', '/services', {
        projectId: t.project,
        name: 'web',
        repositoryUrl: t.repo,
        repositoryId: repo.id,
        healthCheck: { path: null, timeoutSeconds: 20 },
      })
    ).id;
    await t.user.ok('POST', `/projects/${t.project}/variables`, {
      variables: [{ key: 'API_TOKEN', value: `secret-of-${t.repo}` }],
    });
  }
});
it('9-10. both deploy at the same time and get their own address', async () => {
  const started = await Promise.all([A, B].map((t) => t.user.ok('POST', '/deployments', { serviceId: t.service })));
  [A.deployment, B.deployment] = started.map((d) => d.id);
  await Promise.all([settle(A, A.deployment), settle(B, B.deployment)]);
  for (const t of [A, B]) {
    const s = await t.user.ok('GET', `/services/${t.service}`);
    t.host = new URL(s.urls[0].url).hostname;
  }
  expect(A.host).not.toBe(B.host);
  await until(
    'both apps',
    async () => (await p.edge.get(A.host)).body === 'a1' && (await p.edge.get(B.host)).body === 'b1',
  );
  const n = await until('the success notification', async () => {
    const x = await A.user.ok('GET', '/notifications');
    return x.items.some((y: { type: string }) => y.type === 'deployment.completed') && x;
  });
  expect(n.items.every((x: { organizationId: string }) => x.organizationId === A.org)).toBe(true);
});
it('11. both see their own build and runtime logs', async () => {
  for (const [t, v] of [
    [A, 'a1'],
    [B, 'b1'],
  ] as const) {
    expect((await logs(t.user, t.deployment, 'BUILD')).length).toBeGreaterThan(0);
    const runtime = await until('runtime logs', async () => {
      const l = await logs(t.user, t.deployment, 'RUNTIME');
      return l.includes('booting') && l;
    });
    expect(runtime).toContain(`booting ${v}`);
    expect(runtime).not.toContain('secret-of-');
  }
});
it('12-13. a push by user A deploys only user A’s app, and only once', async () => {
  const sha = p.github.commit(A.repo, app('a2')),
    delivery = randomUUID(),
    push = { ...p.github.push(A.repo, sha), installation: { id: 11 } };
  const sent = await Promise.all([1, 2, 3].map(() => p.github.webhook(p.base, 'push', push, { delivery })));
  const ids = new Set(sent.flatMap((r) => r.body.deployments));
  expect(ids.size).toBe(1);
  A.deployment = [...ids][0]!;
  expect(await settle(A, A.deployment)).toMatchObject({ trigger: 'PUSH', commitSha: sha });
  await until('the new version', async () => (await p.edge.get(A.host)).body === 'a2');
  expect((await p.edge.get(B.host)).body).toBe('b1');
  expect(await p.db.deployment.count({ where: { organizationId: A.org } })).toBe(2);
  expect(await p.db.deployment.count({ where: { organizationId: B.org } })).toBe(1);
  // A correctly signed event from another installation cannot reach this service.
  const forged = { ...push, installation: { id: 12 } };
  expect((await p.github.webhook(p.base, 'push', forged)).body.deployments).toEqual([]);
});
it('14-16. user B cannot reach anything that belongs to user A', async () => {
  const [variable] = await p.db.variable.findMany({ where: { projectId: A.project } });
  const [connection] = await p.db.repositoryConnection.findMany({ where: { organizationId: A.org } });
  const [repository] = await p.db.repository.findMany({ where: { organizationId: A.org } });
  const [account] = await p.db.githubAccount.findMany({ where: { userId: A.id } });
  const [domain] = await p.db.domain.findMany({ where: { organizationId: A.org } });
  for (const [m, u, b] of [
    ['GET', `/projects/${A.project}`],
    ['PATCH', `/projects/${A.project}`, { name: 'Mine now' }],
    ['POST', `/projects/${A.project}/delete`, { confirm: 'Site' }],
    ['GET', `/services/${A.service}`],
    ['GET', `/services/${A.service}/logs`],
    ['GET', `/services/${A.service}/metrics`],
    ['POST', `/services/${A.service}/stop`],
    ['POST', `/services/${A.service}/restart`],
    ['GET', `/deployments/${A.deployment}`],
    ['GET', `/deployments/${A.deployment}/logs`],
    ['POST', `/deployments/${A.deployment}/rollback`],
    ['POST', `/deployments/${A.deployment}/redeploy`],
    ['POST', '/deployments', { serviceId: A.service }],
    ['GET', `/projects/${A.project}/variables`],
    ['GET', `/variables/${variable!.id}/value`],
    ['DELETE', `/variables/${variable!.id}`],
    ['GET', `/organizations/${A.org}/projects`],
    ['GET', `/organizations/${A.org}/domains`],
    ['GET', `/organizations/${A.org}/volumes`],
    ['GET', `/organizations/${A.org}/databases`],
    ['GET', `/organizations/${A.org}/billing`],
    ['GET', `/organizations/${A.org}/audit`],
    ['GET', `/organizations/${A.org}/git-connections`],
    ['GET', `/organizations/${A.org}/repositories`],
    ['GET', `/git-connections/${connection!.id}/repositories`],
    ['DELETE', `/git-connections/${connection!.id}`],
    ['GET', `/repositories/${repository!.id}/commits`],
    ['DELETE', `/repositories/${repository!.id}/webhook`],
    ['DELETE', `/github/accounts/${account!.id}`],
    ['DELETE', `/domains/${domain!.id}`],
    ['GET', `/deployments?organizationId=${A.org}`],
  ] as const)
    expect([m, u, await B.user.status(m, u, b)]).toEqual([m, u, 404]);
  // Naming another owner in the request changes nothing.
  const mine = await B.user.ok('POST', '/projects', {
    organizationId: B.org,
    name: 'Claimed',
    userId: A.id,
    ownerId: A.id,
    createdById: A.id,
  });
  expect(await p.db.project.findUnique({ where: { id: mine.id } })).toMatchObject({
    organizationId: B.org,
    createdById: B.id,
  });
  for (const path of ['users', 'overview', 'deployments', 'audit', 'settings', 'logs', 'administrators'])
    expect(await B.user.status('GET', `/admin/${path}`)).toBe(403);
});
it('17. administrators see deployments of the whole platform, without secrets', async () => {
  const { items } = await adminB.ok('GET', '/admin/deployments');
  const orgs = items.map((d: any) => d.service.project.organization.id);
  expect(orgs).toEqual(expect.arrayContaining([A.org, B.org]));
  expect((await p.admin.ok('GET', '/admin/overview')).live).toBeGreaterThanOrEqual(2);
  const all = [];
  for (const path of ['users', 'organizations', 'projects', 'repositories', 'domains', 'containers', 'builds', 'audit'])
    all.push(await p.admin.ok('GET', `/admin/${path}`));
  all.push(await p.admin.ok('GET', `/admin/users/${A.id}`));
  expect(JSON.stringify(all)).not.toMatch(/secret-of-|passwordHash|envSnapshot|ciphertext|accessToken|\$scrypt/);
  // Being an administrator does not open tenants' own endpoints, so secrets stay out of reach.
  expect(await p.admin.status('GET', `/projects/${A.project}/variables`)).toBe(404);
});
it('18. an administrator changes user A’s limits, and only user A is affected', async () => {
  await adminB.ok('PUT', `/admin/users/${A.id}/limits`, { limits: { projects: 1 } });
  const make = (t: Tenant) => t.user.raw('POST', '/api/v1/projects', { organizationId: t.org, name: 'Second' });
  expect(await make(A)).toMatchObject({ status: 402, body: { error: { code: 'PLAN_LIMIT' } } });
  expect((await make(B)).status).toBe(201);
  await adminB.ok('PUT', `/admin/users/${A.id}/limits`, { limits: { projects: 5 } });
  expect((await make(A)).status).toBe(201);
});
it('19-20. a suspended user cannot sign in, use the API, or deploy by pushing', async () => {
  const { token } = await A.user.ok('POST', '/auth/tokens', { name: 'ci', organizationId: A.org });
  await adminB.ok('POST', `/admin/users/${A.id}/suspend`, { reason: 'Unpaid invoice' });
  expect(await A.user.status('GET', '/auth/me')).toBe(401);
  expect(await A.user.status('POST', '/auth/refresh')).toBe(401);
  expect(
    (await A.user.raw('POST', '/api/v1/auth/login', { email: A.user.email, password: PASSWORD })).body.error,
  ).toMatchObject({ code: 'ACCOUNT_SUSPENDED' });
  const viaToken = await fetch(`${p.base}/api/v1/deployments`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ serviceId: A.service }),
  });
  expect(viaToken.status).toBe(403);
  const push = { ...p.github.push(A.repo, p.github.commit(A.repo, app('a3'))), installation: { id: 11 } };
  expect((await p.github.webhook(p.base, 'push', push)).body.deployments).toEqual([]);
  expect(await p.db.deployment.count({ where: { organizationId: A.org } })).toBe(2);
  expect((await p.edge.get(A.host)).body).toBe('a2'); // what was running keeps running
});
it('21. user B is not affected', async () => {
  const push = { ...p.github.push(B.repo, p.github.commit(B.repo, app('b2'))), installation: { id: 12 } };
  const { body } = await p.github.webhook(p.base, 'push', push);
  await settle(B, body.deployments[0]!);
  await until('the new version', async () => (await p.edge.get(B.host)).body === 'b2');
});
it('22. user A works again after reactivation, and every step was recorded', async () => {
  await adminB.ok('POST', `/admin/users/${A.id}/activate`);
  await A.user.ok('POST', '/auth/login', { email: A.user.email, password: PASSWORD });
  await settle(A, (await A.user.ok('POST', '/deployments', { serviceId: A.service })).id);
  await until('the newest version', async () => (await p.edge.get(A.host)).body === 'a3');
  const audit = await p.admin.ok('GET', '/admin/audit?status=ADMIN&limit=200');
  const actions = audit.items.filter((a: any) => a.targetId === A.id).map((a: any) => a.action);
  expect(actions).toEqual([
    'admin.user.activated',
    'admin.user.suspended',
    'admin.user.limits_changed',
    'admin.user.limits_changed',
  ]);
  expect(audit.items[0].actorEmail).toBe(adminB.email);
});
it('goes back by itself when a new version crashes soon after going live', async () => {
  await B.user.ok('PATCH', `/services/${B.service}`, { autoRollback: true });
  p.github.commit(B.repo, app('b3'));
  const bad = await settle(B, (await B.user.ok('POST', '/deployments', { serviceId: B.service })).id);
  await until('b3', async () => (await p.edge.get(B.host)).body === 'b3');
  await p.edge.get(B.host, '/crash').catch(() => {});
  const back = await until(
    'the rollback',
    () => p.db.deployment.findFirst({ where: { serviceId: B.service, trigger: 'ROLLBACK', state: 'ACTIVE' } }),
    wait,
  );
  expect(back.number).toBe(bad.number + 1);
  await until('b2 again', async () => (await p.edge.get(B.host)).body === 'b2');
});
it('shows people only the repositories they can open on GitHub', async () => {
  p.github.commit('acme/open', app('x'), { private: true });
  p.github.commit('acme/payroll', app('x'), { private: true });
  p.github.hide('acme/payroll', 'carol');
  p.github.expireTokensAfter(30); // already due for a refresh when it is used
  const carol = await p.user('Carol'),
    org = await workspace(carol);
  await connect(carol, org, 'carol');
  const [c] = await carol.ok('GET', `/organizations/${org}/git-connections`);
  const names = async (q = '') =>
    (await carol.ok('GET', `/git-connections/${c.id}/repositories${q}`)).items.map((r: any) => r.fullName);
  expect(await names()).toEqual(['acme/open']);
  expect(await names('?q=PAY')).toEqual([]);
  expect(await names('?q=OPE')).toEqual(['acme/open']);
  const take = (fullName: string) =>
    carol.status('POST', '/repositories', { organizationId: org, connectionId: c.id, fullName });
  expect(await take('acme/payroll')).toBe(404);
  expect(await take('acme/open')).toBe(201);
  // A teammate shares the connection only while the person who made it is still in the organization.
  const dave = await p.user('Dave'),
    carolId = (await carol.ok('GET', '/auth/me')).user.id;
  const { roles } = await carol.ok('GET', `/organizations/${org}/roles`);
  const owner = roles.find((r: any) => r.name === 'Owner').id;
  const { url } = await carol.ok('POST', `/organizations/${org}/invitations`, { email: dave.email, roleId: owner });
  await dave.ok('POST', '/invitations/accept', { token: new URL(url).searchParams.get('token') });
  const asDave = () => dave.raw('GET', `/api/v1/git-connections/${c.id}/repositories`);
  expect((await asDave()).status).toBe(200);
  const where = { organizationId: org, userId: carolId };
  const member = await p.db.organizationMember.findFirstOrThrow({ where });
  await p.db.organizationMember.deleteMany({ where });
  expect((await asDave()).body.error.code).toBe('GITHUB_RECONNECT');
  await p.db.organizationMember.create({ data: member });
  p.github.withdraw('carol');
  expect((await carol.raw('GET', `/api/v1/git-connections/${c.id}/repositories`)).body.error.code).toBe(
    'GITHUB_RECONNECT',
  );
  expect((await carol.ok('GET', '/github/accounts'))[0].needsReconnect).toBe(true);
  await connect(carol, org, 'carol');
  expect(await names()).toEqual(['acme/open']);
  const [account] = await carol.ok('GET', '/github/accounts');
  await carol.ok('DELETE', `/github/accounts/${account.id}`);
  expect(await carol.ok('GET', `/organizations/${org}/git-connections`)).toEqual([]);
  expect(await carol.ok('GET', `/organizations/${org}/repositories`)).toEqual([]);
});
it('ignores pushes after webhooks are turned off for a repository', async () => {
  const repo = await p.db.repository.findFirstOrThrow({ where: { organizationId: B.org } });
  await B.user.ok('DELETE', `/repositories/${repo.id}/webhook`);
  const push = { ...p.github.push(B.repo, p.github.commit(B.repo, app('b4'))), installation: { id: 12 } };
  expect((await p.github.webhook(p.base, 'push', push)).body.deployments).toEqual([]);
  await B.user.ok('POST', `/repositories/${repo.id}/webhook`);
  expect((await p.github.webhook(p.base, 'push', push)).body.deployments).toHaveLength(1);
});
it('forgets a deleted user’s GitHub accounts, while shared organizations keep deploying', async () => {
  const erin = await p.user('Erin'),
    fay = await p.user('Fay');
  const erinId = (await erin.ok('GET', '/auth/me')).user.id,
    own = await workspace(erin),
    shared = (await erin.ok('POST', '/organizations', { name: 'Shared' })).id as string;
  for (const org of [own, shared]) await connect(erin, org, 'good');
  const [c] = await erin.ok('GET', `/organizations/${shared}/git-connections`);
  const repo = await erin.ok('POST', '/repositories', {
    organizationId: shared,
    connectionId: c.id,
    fullName: 'acme/open',
  });
  const { roles } = await erin.ok('GET', `/organizations/${shared}/roles`);
  const owner = roles.find((r: any) => r.name === 'Owner').id;
  const { url } = await erin.ok('POST', `/organizations/${shared}/invitations`, { email: fay.email, roleId: owner });
  await fay.ok('POST', '/invitations/accept', { token: new URL(url).searchParams.get('token') });
  const before = p.github.userTokensOf('octo').length;
  expect(before).toBeGreaterThan(0);

  await p.admin.ok('POST', `/admin/users/${erinId}/delete`, { confirm: erin.email });

  expect(await p.db.githubAccount.count({ where: { userId: erinId } })).toBe(0);
  expect(p.github.userTokensOf('octo').length).toBeLessThan(before); // withdrawn at GitHub, not only forgotten here
  expect(await p.db.repositoryConnection.count({ where: { organizationId: own } })).toBe(0);
  // Fay still has the repository, and is asked to connect GitHub before adding more.
  expect((await fay.ok('GET', `/organizations/${shared}/repositories`)).map((r: any) => r.id)).toEqual([repo.id]);
  expect(await fay.ok('GET', `/organizations/${shared}/git-connections`)).toMatchObject([
    { id: c.id, connectedBy: null, needsReconnect: true },
  ]);
});
