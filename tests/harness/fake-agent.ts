import { randomUUID } from 'node:crypto';
import type { Stack } from './stack';

export const capacity = { cpus: 4, memoryMb: 8192, diskMb: 50000 };
/** Speaks the agent protocol by hand, so failures can be produced exactly. */
export async function startFakeAgent(s: Stack, roles = ['build', 'runtime']) {
  const { token } = await s.admin.ok('POST', '/servers/tokens', { name: `n${randomUUID().slice(0, 4)}`, roles });
  const body = {
    token,
    name: 'x',
    advertiseAddress: '10.0.0.9',
    roles,
    version: '1',
    capacity,
    capabilities: { dockerVersion: '1', os: 'x', arch: 'x', securityOptions: [] },
  };
  const post = (path: string, b: unknown, auth = '') =>
    fetch(`${s.base}/agent/v1/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${auth}` },
      body: JSON.stringify(b),
    });
  const id = (await (await post('register', body)).json()) as { serverId: string; secret: string };
  const auth = `${id.serverId}.${id.secret}`;
  return {
    ...id,
    again: () => post('register', body).then((r) => r.status),
    post: (p: string, b: unknown) => post(p, b, auth),
    beat: (containers: object[] = []) =>
      post(
        'heartbeat',
        {
          usage: { cpuPercent: 1, memoryUsedMb: 1, diskUsedMb: 1 },
          capacity,
          activeTasks: [],
          containers,
          databases: [],
        },
        auth,
      ),
    lease: async (role = 'build') =>
      (
        (await (await post('tasks/lease', { roles: [role], slots: 5, waitSeconds: 0 }, auth)).json()) as {
          tasks: { id: string; kind: string; attempt: number; payload: any }[];
        }
      ).tasks,
  };
}
