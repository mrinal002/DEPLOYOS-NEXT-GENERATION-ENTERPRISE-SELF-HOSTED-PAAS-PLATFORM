import { expect, it } from 'vitest';
import { chooseServer } from '../deployments/placement';
import { buildTraefikConfig } from './traefik';

const route = {
  hostname: 'a.example.com',
  targetId: 't1',
  isPlatform: true,
  healthPath: null,
  servers: ['http://10.0.0.1:20001'],
};
it('routes each host to its live containers', () => {
  const c = buildTraefikConfig([route, { ...route, hostname: 'b.example.com' }], {
    https: true,
    certResolver: 'le',
  }) as { http: { routers: Record<string, unknown>; services: object } };
  expect(c.http.routers['a-example-com']).toEqual({
    rule: 'Host(`a.example.com`)',
    service: 'target-t1',
    entryPoints: ['websecure'],
    tls: { certResolver: 'le' },
  });
  expect(Object.keys(c.http.services)).toEqual(['target-t1']);
});
it('skips hosts with no containers or unsafe names', () => {
  expect(
    buildTraefikConfig(
      [
        { ...route, servers: [] },
        { ...route, hostname: 'x`) || Host(`y' },
      ],
      { https: false },
    ),
  ).toEqual({});
});
it('places containers on the server with the most free memory', () => {
  const s = [
    { id: 'a', memoryMb: 4096, reservedMb: 3000 },
    { id: 'b', memoryMb: 4096, reservedMb: 0 },
  ];
  expect(chooseServer(s, 512)?.id).toBe('b');
  expect(chooseServer(s, 4000)).toBeNull();
});
