import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app, startPlatform, type Platform } from '../harness/platform';
import { REAL_DOCKER, until } from '../harness/stack';

/** Needs real Docker (E2E_ENGINE=docker). It checks the stored rows and files, not only the reported status. */
describe.skipIf(!REAL_DOCKER)('databases and volumes on real Docker', () => {
  let p: Platform;
  beforeAll(async () => {
    p = await startPlatform();
  });
  afterAll(() => p?.end());
  const docker = (...a: string[]) => execFileSync('docker', a, { encoding: 'utf8' }).trim();
  const database = async (engine: string) => {
    const d = await p.admin.ok('POST', '/databases', { projectId: p.project.id, name: engine, engine, memoryMb: 512 });
    return until(
      `${engine} to run`,
      async () => {
        const x = await p.admin.ok('GET', `/databases/${d.id}`);
        if (x.status === 'FAILED') throw new Error(x.error);
        return x.status === 'RUNNING' ? x : null;
      },
      240000,
      1000,
    );
  };
  const backup = async (kind: 'databases' | 'volumes', id: string) => {
    const b = await p.admin.ok('POST', `/${kind}/${id}/backups`);
    return until(
      'backup',
      async () => {
        const x = await p.db.backup.findUniqueOrThrow({ where: { id: b.id } });
        if (x.status === 'FAILED') throw new Error(x.error!);
        return x.status === 'SUCCEEDED' ? x : null;
      },
      120000,
      500,
    );
  };
  const restore = async (id: string) => {
    await p.admin.ok('POST', `/backups/${id}/restore`);
    await until(
      'restore',
      async () => {
        const x = await p.db.backup.findUniqueOrThrow({ where: { id } });
        if (x.restoreStatus === 'FAILED') throw new Error(x.restoreError!);
        return x.restoreStatus === 'SUCCEEDED';
      },
      120000,
      500,
    );
  };
  const RUN: Record<string, (c: string, q: 'write' | 'break' | 'read') => string> = {
    postgres: (c, q) =>
      docker(
        'exec',
        c,
        'sh',
        '-c',
        `psql -tA -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "${{ write: "create table t(v text); insert into t values ('kept')", break: "update t set v = 'lost'", read: 'select v from t' }[q]}"`,
      ),
    mysql: (c, q) =>
      docker(
        'exec',
        c,
        'sh',
        '-c',
        `MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -N -u root "$MYSQL_DATABASE" -e "${{ write: "create table t(v text); insert into t values ('kept')", break: "update t set v = 'lost'", read: 'select v from t' }[q]}"`,
      ),
    redis: (c, q) =>
      docker(
        'exec',
        c,
        'redis-cli',
        ...{ write: ['set', 'v', 'kept'], break: ['set', 'v', 'lost'], read: ['get', 'v'] }[q],
      ),
  };
  it.each(['postgres', 'mysql', 'redis'])(
    '%s keeps data over a restart and brings it back from a backup',
    async (engine) => {
      const d = await database(engine),
        run = (q: 'write' | 'break' | 'read') => RUN[engine]!(d.containerName, q);
      run('write');
      const b = await backup('databases', d.id);
      run('break');
      expect(run('read')).toContain('lost');
      await restore(b.id);
      await until('restored data', async () => run('read').includes('kept'), 60000, 1000);
      await p.admin.ok('POST', `/databases/${d.id}/restart`);
      await until('data after restart', async () => run('read').includes('kept'), 60000, 1000);
      expect(docker('port', d.containerName)).toBe(''); // never published to the host
      await p.admin.ok('POST', `/databases/${d.id}/delete`, { confirm: engine });
      await until('removal', async () => !docker('ps', '-aq', '--filter', `name=${d.containerName}`), 60000, 500);
    },
    400000,
  );
  it('keeps files in a volume between deployments, and limits the container', async () => {
    p.github.commit(
      'acme/files',
      app('v', {
        'server.js': `const fs=require('fs');fs.appendFileSync('/data/boots','x');require('http').createServer((q,s)=>s.end(fs.readFileSync('/data/boots','utf8'))).listen(process.env.PORT,'0.0.0.0')`,
      }),
    );
    const s = await p.service('files', 'acme/files', { memoryMb: 256 }),
      v = await p.admin.ok('POST', '/volumes', { projectId: p.project.id, name: 'files', sizeMb: 100 });
    await p.admin.ok('POST', `/volumes/${v.id}/attach`, { serviceId: s.id, mountPath: '/data' });
    await p.settled(await p.deploy(s.id), 'ACTIVE');
    const id = await p.deploy(s.id);
    await p.settled(id, 'ACTIVE');
    const c = await p.db.container.findFirstOrThrow({ where: { deploymentId: id } }),
      [info] = JSON.parse(docker('inspect', c.name));
    expect(docker('exec', c.name, 'cat', '/data/boots')).toBe('xx');
    expect(info.HostConfig).toMatchObject({
      Privileged: false,
      Memory: 256 * 1048576,
      NetworkMode: expect.stringContaining('deployos-env-'),
    });
    expect(info.HostConfig.CapDrop).toEqual(['ALL']);
    expect(JSON.stringify(info.Mounts)).not.toContain('docker.sock');
    const b = await backup('volumes', v.id);
    docker('exec', c.name, 'sh', '-c', 'echo lost > /data/boots');
    await restore(b.id);
    await until(
      'restored file',
      async () => docker('exec', c.name, 'cat', '/data/boots').startsWith('xx'),
      60000,
      1000,
    );
  }, 400000);
});
