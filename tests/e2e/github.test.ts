import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { app, startPlatform, type Platform } from '../harness/platform';
import { User, until } from '../harness/stack';

let p: Platform, repositoryId: string, serviceId: string, host: string;
const name = 'acme/private';
beforeAll(async () => {
  p = await startPlatform();
  p.github.commit(name, app('g1'), { private: true });
});
afterAll(() => p?.end());
/** Follows the redirect to GitHub and comes back as GitHub would. */
async function oauth(u: User, start: string, extra = '') {
  const to = await u.raw('GET', start);
  expect(to.status).toBe(302);
  const state = new URL(to.headers.get('location')!).searchParams.get('state')!;
  return (path = '') => u.raw('GET', `/api/v1/auth/github/callback?code=good&state=${state}${extra}${path}`);
}
it('signs in with GitHub and rejects a stolen callback', async () => {
  const u = new User(p.base),
    finish = await oauth(u, '/api/v1/auth/github');
  const thief = new User(p.base);
  const res = await finish();
  expect(res.headers.get('location')).toBe(`${p.base}/`);
  expect((await u.ok('GET', '/auth/me')).user).toMatchObject({
    email: 'octo@example.com',
    githubLogin: 'octo',
    emailVerified: true,
  });
  const state = new URL(
    (await new User(p.base).raw('GET', '/api/v1/auth/github')).headers.get('location')!,
  ).searchParams.get('state')!;
  expect(
    (await thief.raw('GET', `/api/v1/auth/github/callback?code=good&state=${state}`)).headers.get('location'),
  ).toContain('error=');
});
it('connects an installation only if the user can access it', async () => {
  const start = `/api/v1/auth/github/install?organizationId=${p.organizationId}`;
  expect((await (await oauth(p.admin, start, '&installation_id=999'))()).headers.get('location')).toContain('error=');
  expect((await (await oauth(p.admin, start, '&installation_id=7'))()).headers.get('location')).toBe(
    `${p.base}/github`,
  );
  const [c] = await p.admin.ok('GET', `/organizations/${p.organizationId}/git-connections`);
  expect((await p.admin.ok('GET', `/git-connections/${c.id}/repositories`)).items[0]).toMatchObject({
    fullName: name,
    isPrivate: true,
  });
  repositoryId = (
    await p.admin.ok('POST', '/repositories', { organizationId: p.organizationId, connectionId: c.id, fullName: name })
  ).id;
  expect(await p.admin.ok('GET', `/repositories/${repositoryId}/branches`)).toMatchObject([{ name: 'main' }]);
  expect((await p.admin.ok('GET', `/repositories/${repositoryId}/commits`))[0].message).toBe('Update');
});
it('deploys a private repository without exposing the token', async () => {
  serviceId = (await p.service('site', name, { repositoryId, previews: true })).id;
  await p.settled(await p.deploy(serviceId), 'ACTIVE');
  host = await p.host(serviceId);
  await until('route', async () => (await p.edge.get(host)).body === 'g1');
  expect(
    JSON.stringify([await p.db.agentTask.findMany(), (await p.db.logEntry.findMany()).map((l) => l.message)]),
  ).not.toContain('ghs_');
  await until('status on GitHub', async () =>
    p.github.statuses.some((s) => s.state === 'success' && s.context === 'deployos/site/production'),
  );
});
it('deploys on push, once per delivery, and only for valid signatures', async () => {
  const sha = p.github.commit(name, app('g2')),
    delivery = randomUUID(),
    push = p.github.push(name, sha);
  expect((await p.github.webhook(p.base, 'push', push, { secret: 'wrong' })).status).toBe(401);
  const first = await p.github.webhook(p.base, 'push', push, { delivery });
  expect(first.body.deployments).toHaveLength(1);
  expect((await p.github.webhook(p.base, 'push', push, { delivery })).body).toEqual({
    duplicate: true,
    deployments: [],
  });
  expect((await p.github.webhook(p.base, 'push', p.github.push(name, sha, 'other'))).body.deployments).toEqual([]);
  const d = await p.settled(first.body.deployments[0]!, 'ACTIVE');
  expect(d).toMatchObject({ trigger: 'PUSH', commitSha: sha });
  await until('new version', async () => (await p.edge.get(host)).body === 'g2');
});
it('creates and removes pull request previews, but never for forks', async () => {
  const sha = p.github.commit(name, app('preview'), { branch: 'feature' });
  const pr = (action: string, from = name) => ({
    action,
    number: 5,
    repository: { full_name: name },
    pull_request: {
      title: 'Feature',
      user: { login: 'octo' },
      head: { ref: 'feature', sha, repo: { full_name: from } },
    },
  });
  expect((await p.github.webhook(p.base, 'pull_request', pr('opened', 'evil/fork'))).body.deployments).toEqual([]);
  const { body } = await p.github.webhook(p.base, 'pull_request', pr('opened'));
  await p.settled(body.deployments[0]!, 'ACTIVE');
  const env = await p.db.environment.findFirstOrThrow({ where: { previewPr: 5 } }),
    url = await p.host(serviceId, env.id);
  expect(url).toBe('site-shop-pr-5.apps.test');
  await until('preview', async () => (await p.edge.get(url)).body === 'preview');
  expect((await p.edge.get(host)).body).toBe('g2');
  await p.github.webhook(p.base, 'pull_request', pr('closed'));
  await until('preview removed', async () => (await p.edge.get(url)).status === 404);
});
it('stops using GitHub access after the app is uninstalled', async () => {
  await p.github.webhook(p.base, 'installation', { action: 'deleted', installation: { id: 7 } });
  expect(await p.admin.ok('GET', `/organizations/${p.organizationId}/repositories`)).toEqual([]);
  expect((await p.settled(await p.deploy(serviceId), 'FAILED')).failureReason).toContain('no access');
  expect((await p.edge.get(host)).body).toBe('g2');
});
it('fetches submodules from the same host only, and never with the token', async () => {
  const lib = p.github.commit('acme/lib', { 'version.txt': 'from the submodule' });
  const secret = p.github.commit('acme/secret-lib', { 'version.txt': 'private' }, { private: true });
  p.github.commit(
    'acme/parent',
    {
      ...app('p'),
      'server.js': `const fs = require('fs');\nconst has = (f) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : 'missing';\nrequire('http').createServer((q, s) => s.end(['near', 'closed', 'far'].map((d) => has(d + '/version.txt')).join('|'))).listen(process.env.PORT, '0.0.0.0');\n`,
      '.gitmodules': `[submodule "near"]\n\tpath = near\n\turl = ../lib.git\n[submodule "closed"]\n\tpath = closed\n\turl = ${p.github.base}/acme/secret-lib.git\n[submodule "far"]\n\tpath = far\n\turl = http://169.254.169.254/a/b.git\n`,
    },
    { submodules: { near: lib, closed: secret, far: lib } },
  );
  const s = await p.service('parent', 'acme/parent');
  const id = await p.deploy(s.id);
  await p.settled(id, 'ACTIVE');
  await until(
    'the app',
    async () => (await p.edge.get(await p.host(s.id))).body === 'from the submodule|missing|missing',
  );
  const log = await p.logs(id);
  expect(log).toContain('Fetched submodule near');
  expect(log).toMatch(/submodule closed was not fetched/);
  expect(log).toMatch(/submodule far was not fetched: .*not on the same Git host/);
});
