import type { TaskPayload, TaskResult } from '@deployos/contracts';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import type { TaskContext } from './client.js';
import { config } from './config.js';
import type { Docker } from './docker.js';
import { dockerCli, must, TaskError } from './exec.js';

const dir = () => {
  const d = join(config.DATA_DIR, 'backups');
  mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
};
/** Commands run inside the database container and read credentials from its own environment. */
const DUMP = {
  postgres:
    'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -h 127.0.0.1 -U "$POSTGRES_USER" --clean --if-exists --no-owner "$POSTGRES_DB"',
  mysql:
    'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysqldump -u root --single-transaction --routines --triggers "$MYSQL_DATABASE"',
};
const LOAD = {
  postgres:
    'PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -q -v ON_ERROR_STOP=1 --single-transaction',
  mysql: 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -u root "$MYSQL_DATABASE"',
};
export const helper = (volume: string, readOnly: boolean, ...cmd: string[]) => [
  'run',
  '--rm',
  '-i',
  '--network',
  'none',
  '--cap-drop',
  'ALL',
  '--cap-add',
  'CHOWN',
  '--cap-add',
  'DAC_OVERRIDE',
  '--cap-add',
  'FOWNER',
  '--security-opt',
  'no-new-privileges',
  '-v',
  `${volume}:/data${readOnly ? ':ro' : ''}`,
  config.HELPER_IMAGE,
  ...cmd,
];
async function sha256(file: string) {
  const h = createHash('sha256');
  for await (const c of createReadStream(file)) h.update(c as Buffer);
  return h.digest('hex');
}
const isSql = (e: string | null): e is 'postgres' | 'mysql' => e === 'postgres' || e === 'mysql';

export async function createBackup(
  docker: Docker,
  p: TaskPayload<'backup.create'>,
  t: TaskContext,
): Promise<TaskResult<'backup.create'>> {
  const file = join(dir(), `${p.backupId}.gz`),
    out = createWriteStream(file, { mode: 0o600 });
  try {
    if (isSql(p.engine)) {
      const gzip = createGzip(),
        written = pipeline(gzip, out);
      const r = await dockerCli(['exec', p.containerName!, 'sh', '-c', DUMP[p.engine]], {
        stdout: gzip,
        signal: t.signal,
        timeoutMs: 6 * 3600000,
      });
      await written;
      if (r.code !== 0) throw new TaskError(`The dump failed: ${r.stderr.trim().slice(-400)}`);
    } else {
      if (p.engine === 'redis')
        await must('docker', ['exec', p.containerName!, 'redis-cli', 'SAVE'], {
          what: 'Redis could not save its data',
        });
      await docker.pullIfMissing(config.HELPER_IMAGE);
      const closed = new Promise<void>((ok, fail) => out.on('close', ok).on('error', fail));
      const r = await dockerCli(helper(p.volumeName, true, 'tar', '-C', '/data', '-czf', '-', '.'), {
        stdout: out,
        signal: t.signal,
        timeoutMs: 6 * 3600000,
      });
      await closed;
      if (r.code !== 0) throw new TaskError(`The volume could not be read: ${r.stderr.trim().slice(-400)}`);
    }
    const sizeBytes = statSync(file).size,
      hash = await sha256(file);
    if (p.uploadUrl) {
      const res = await fetch(p.uploadUrl, {
        method: 'PUT',
        body: Readable.toWeb(createReadStream(file)) as ReadableStream,
        duplex: 'half',
        headers: { 'content-length': String(sizeBytes) },
        signal: t.signal,
      } as RequestInit);
      if (!res.ok) throw new TaskError(`The backup could not be uploaded (${res.status})`, true);
      rmSync(file);
    }
    return { sizeBytes, sha256: hash };
  } catch (e) {
    out.destroy();
    rmSync(file, { force: true });
    throw e;
  }
}
export async function restoreBackup(docker: Docker, p: TaskPayload<'backup.restore'>, t: TaskContext) {
  const local = join(dir(), `${p.backupId}.gz`),
    file = p.downloadUrl ? `${local}.restore` : local;
  try {
    if (p.downloadUrl) {
      const res = await fetch(p.downloadUrl, { signal: t.signal });
      if (!res.ok || !res.body) throw new TaskError(`The backup could not be downloaded (${res.status})`);
      await pipeline(Readable.fromWeb(res.body as never), createWriteStream(file, { mode: 0o600 }));
    }
    // Check the file before touching live data.
    if (
      (await sha256(file).catch(() => {
        throw new TaskError('The backup file is missing from this server');
      })) !== p.sha256
    )
      throw new TaskError('The backup file is damaged, so nothing was changed');
    if (isSql(p.engine)) {
      const r = await dockerCli(['exec', '-i', p.containerName!, 'sh', '-c', LOAD[p.engine]], {
        stdin: createReadStream(file).pipe(createGunzip()),
        signal: t.signal,
        timeoutMs: 6 * 3600000,
      });
      if (r.code !== 0) throw new TaskError(`The restore failed: ${r.stderr.trim().slice(-400)}`);
      return {};
    }
    const users = [...p.stopContainers, ...(p.containerName ? [p.containerName] : [])];
    await docker.pullIfMissing(config.HELPER_IMAGE);
    for (const c of users) await docker.stop(c, 30);
    try {
      const r = await dockerCli(
        helper(p.volumeName, false, 'sh', '-c', 'find /data -mindepth 1 -delete && tar -C /data -xzf -'),
        { stdin: createReadStream(file), signal: t.signal, timeoutMs: 6 * 3600000 },
      );
      if (r.code !== 0) throw new TaskError(`The restore failed: ${r.stderr.trim().slice(-400)}`);
    } finally {
      for (const c of users) await docker.start(c);
    }
    return {};
  } finally {
    if (p.downloadUrl) rmSync(file, { force: true });
  }
}
