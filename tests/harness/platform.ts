import { startEdge } from './edge';
import { startGithub } from './github';
import { startProcessEngine } from './process-engine';
import { REAL_DOCKER, startStack, until, type Stack } from './stack';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A small web app. `/version` returns its version and `/env` returns one variable. */
export const app = (version: string, extra: Record<string, string> = {}) => ({
  'package.json': JSON.stringify({ name: 'demo', version: '1.0.0', dependencies: {} }),
  'server.js': `const http = require('http');\nconsole.log('booting ${version} token=' + process.env.API_TOKEN);\nhttp.createServer((q, s) => { if (q.url === '/crash') process.exit(3); console.log('hit ' + q.url); s.end(q.url === '/env' ? String(process.env.GREETING) : '${version}'); }).listen(process.env.PORT, '0.0.0.0');\n`,
  ...extra,
});
export async function startPlatform(env: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dos-e2e-'));
  const github = await startGithub(dir);
  const s: Stack = await startStack({ ...github.env, ...env });
  const engine = REAL_DOCKER ? null : await startProcessEngine(dir);
  const agentEnv = engine?.env ?? {};
  const agent = await s.agent(agentEnv);
  const edge = await startEdge(s.base, s.env.INTERNAL_TOKEN!);
  const { admin, organizationId } = s;
  await admin.ok('PUT', `/admin/organizations/${organizationId}/plan`, { planId: 'enterprise' });
  const project = await admin.ok('POST', '/projects', { organizationId, name: 'Shop' });
  const deployment = (id: string) => admin.ok('GET', `/deployments/${id}`);
  return {
    ...s,
    github,
    engine,
    agent,
    agentEnv,
    edge,
    project,
    deployment,
    production: project.environments[0].id as string,
    service: (name: string, repo: string, o: object = {}) =>
      admin.ok('POST', '/services', {
        projectId: project.id,
        name,
        repositoryUrl: `${github.base}/${repo}`,
        healthCheck: { path: null, timeoutSeconds: 20 },
        ...o,
      }),
    deploy: async (serviceId: string, o: object = {}, headers = {}) =>
      (await admin.ok('POST', '/deployments', { serviceId, ...o }, headers)).id as string,
    /** Waits for a final state and fails with the reason if it is not the expected one. */
    async settled(id: string, state: string, timeout = REAL_DOCKER ? 300000 : 40000) {
      const d = await until(
        `deployment to be ${state}`,
        async () => {
          const x = await deployment(id);
          return ['ACTIVE', 'FAILED', 'CANCELLED', 'STOPPED'].includes(x.state) ? x : null;
        },
        timeout,
        // Many slow builds are watched at once, and polling faster would run into the API's rate limit.
        REAL_DOCKER ? 1000 : 150,
      ).catch(async (e) => {
        throw new Error(`${e.message}; state is ${(await deployment(id)).state}\n${agent.output.slice(-1500)}`);
      });
      if (d.state !== state) throw new Error(`Expected ${state}, got ${d.state}: ${d.failureReason}`);
      return d;
    },
    host: async (serviceId: string, environmentId = project.environments[0].id) =>
      (await s.db.domain.findFirstOrThrow({ where: { serviceId, environmentId, isPlatform: true } })).hostname,
    logs: async (id: string, kind = 'BUILD') =>
      ((await admin.ok('GET', `/deployments/${id}/logs?kind=${kind}&limit=1000`)).items as { message: string }[])
        .map((l) => l.message)
        .join('\n'),
    async end() {
      await edge.stop();
      await s.stop();
      await engine?.stop();
      await github.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
export type Platform = Awaited<ReturnType<typeof startPlatform>>;
