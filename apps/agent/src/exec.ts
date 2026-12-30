import { spawn } from 'node:child_process';
import { config } from './config.js';
import type { Readable, Writable } from 'node:stream';

export class TaskError extends Error {
  constructor(
    message: string,
    public retryable = false,
  ) {
    super(message);
  }
}
export class CancelledError extends Error {}
type Options = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
  stdin?: Readable;
  stdout?: Writable;
};

/** Runs a program without a shell. Arguments are never interpreted, so user input cannot add commands. */
export function run(
  file: string,
  args: string[],
  o: Options = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(new CancelledError('Cancelled'));
    const child = spawn(file, args, {
      cwd: o.cwd,
      env: o.env ?? process.env,
      stdio: [o.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const text = { stdout: '', stderr: '' },
      partial = { stdout: '', stderr: '' };
    let ended: Error | undefined;
    const kill = (e: Error) => {
      ended ??= e;
      const send = (s: NodeJS.Signals) => {
        try {
          if (process.platform === 'win32') child.kill(s);
          else process.kill(-child.pid!, s);
        } catch {
          /* already gone */
        }
      };
      send('SIGTERM');
      setTimeout(() => send('SIGKILL'), 5000).unref();
    };
    const abort = () => kill(new CancelledError('Cancelled'));
    o.signal?.addEventListener('abort', abort, { once: true });
    const timer = o.timeoutMs
      ? setTimeout(() => kill(new TaskError(`Timed out after ${Math.round(o.timeoutMs! / 1000)} seconds`)), o.timeoutMs)
      : undefined;
    for (const name of ['stdout', 'stderr'] as const) {
      if (name === 'stdout' && o.stdout) {
        child.stdout!.pipe(o.stdout);
        continue;
      }
      child[name]!.setEncoding('utf8').on('data', (d: string) => {
        text[name] = (text[name] + d).slice(-1_000_000);
        if (!o.onLine) return;
        const lines = (partial[name] + d).split(/\r?\n|\r/);
        partial[name] = lines.pop()!.slice(-16000);
        lines.forEach((l) => o.onLine!(l, name));
      });
    }
    if (o.stdin) {
      child.stdin!.on('error', () => {});
      o.stdin.on('error', (e) => kill(e));
      o.stdin.pipe(child.stdin!);
    }
    const done = () => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', abort);
    };
    child.on('error', (e) => {
      done();
      reject(new TaskError(`${file} could not be started: ${e.message}`));
    });
    child.on('close', (code) => {
      done();
      for (const s of ['stdout', 'stderr'] as const) if (partial[s]) o.onLine?.(partial[s], s);
      if (ended) reject(ended);
      else resolve({ code: code ?? 1, ...text });
    });
  });
}
/** Runs the Docker command-line client, which is needed for BuildKit builds and `docker exec`. */
export const dockerCli = (args: string[], o?: Options) =>
  run(config.DOCKER_BIN[0]!, [...config.DOCKER_BIN.slice(1), ...args], o);
export async function must(file: string, args: string[], o: Options & { what: string }) {
  const r = file === 'docker' ? await dockerCli(args, o) : await run(file, args, o);
  if (r.code !== 0)
    throw new TaskError(
      `${o.what}: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ').slice(0, 1000) || `exit code ${r.code}`}`,
    );
  return r.stdout;
}
