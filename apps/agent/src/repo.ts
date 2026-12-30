import type { RepoFiles } from '@deployos/detection';
import type { TaskPayload } from '@deployos/contracts';
import { lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { config } from './config.js';
import { TaskError, must, run } from './exec.js';

type Git = TaskPayload<'image.build'>['git'];
/** The token travels in environment variables, so it is not visible in the process list or saved in .git/config. */
export function gitEnv(git: Pick<Git, 'url' | 'token'>): NodeJS.ProcessEnv {
  const settings: [string, string][] = [
    ['protocol.allow', 'never'],
    ['protocol.https.allow', 'always'],
    // An allowed host must not be able to send this server to an internal address.
    ['http.followRedirects', 'false'],
    ['core.symlinks', process.platform === 'win32' ? 'false' : 'true'],
    ['core.autocrlf', 'false'],
  ];
  if (config.GIT_ALLOW_HTTP === 'true') settings.push(['protocol.http.allow', 'always']);
  if (git.token)
    settings.push([
      `http.${new URL(git.url).origin}/.extraheader`,
      `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${git.token}`).toString('base64')}`,
    ]);
  return {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    HOME: config.DATA_DIR,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_ASKPASS: 'true',
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(
      settings.flatMap(([k, v], i) => [
        [`GIT_CONFIG_KEY_${i}`, k],
        [`GIT_CONFIG_VALUE_${i}`, v],
      ]),
    ),
  };
}
const explain = (stderr: string, branch: string) =>
  /error: 30\d/.test(stderr)
    ? new TaskError('The repository has moved. Enter its new address.')
    : /not found|could not read Username|Authentication failed|403|terminal prompts disabled/i.test(stderr)
      ? new TaskError(
          'The repository was not found, or DeployOS has no access to it. Private repositories need the GitHub App.',
        )
      : /couldn't find remote ref|not our ref|unadvertised object/i.test(stderr)
        ? new TaskError(`${branch ? `Branch or commit "${branch}"` : 'That commit'} was not found in the repository`)
        : new TaskError(`Git failed: ${stderr.trim().split('\n').slice(-2).join(' ').slice(0, 400)}`, true);

export async function branches(git: Git, signal: AbortSignal) {
  const r = await run('git', ['ls-remote', '--symref', '--', git.url, 'HEAD', 'refs/heads/*'], {
    env: gitEnv(git),
    signal,
    timeoutMs: 60000,
  });
  if (r.code !== 0) throw explain(r.stderr, '');
  return {
    head: /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(r.stdout)?.[1] ?? 'main',
    names: [...r.stdout.matchAll(/\trefs\/heads\/(.+)$/gm)].map((m) => m[1]!),
  };
}
export async function checkout(git: Git, dir: string, signal: AbortSignal, onLine: (l: string) => void) {
  await mkdir(dir, { recursive: true });
  const env = gitEnv(git),
    o = { cwd: dir, env, signal, timeoutMs: 300000 };
  await must('git', ['init', '--quiet', '--template=', '.'], { ...o, what: 'Could not prepare the checkout' });
  const ref = git.commitSha ?? `refs/heads/${git.branch}`;
  const size = new AbortController();
  // A huge repository is stopped while it downloads, before it can fill the disk.
  const timer = setInterval(() => {
    if (directorySize(dir) > config.MAX_REPO_MB * 1048576) size.abort();
  }, 2000);
  const r = await run('git', ['fetch', '--depth=1', '--no-tags', '--no-recurse-submodules', '--', git.url, ref], {
    ...o,
    signal: AbortSignal.any([signal, size.signal]),
    onLine,
  })
    .catch((e: Error) => {
      throw size.signal.aborted ? new TaskError(`The repository is larger than ${config.MAX_REPO_MB} MB`) : e;
    })
    .finally(() => clearInterval(timer));
  if (r.code !== 0) throw explain(r.stderr, git.commitSha ?? git.branch);
  await must('git', ['checkout', '--quiet', '--detach', 'FETCH_HEAD'], {
    ...o,
    what: 'Could not check out the commit',
  });
  if (directorySize(dir) > config.MAX_REPO_MB * 1048576)
    throw new TaskError(`The repository is larger than ${config.MAX_REPO_MB} MB`);
  const [sha, author, ...message] = (
    await must('git', ['log', '-1', '--format=%H%n%an%n%B'], { ...o, what: 'Could not read the commit' })
  ).split('\n');
  rmSync(join(dir, '.git'), { recursive: true, force: true, maxRetries: 3 });
  return { sha: sha!, author: author ?? '', message: message.join('\n').trim() };
}
export function directorySize(dir: string): number {
  let total = 0;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) total += directorySize(p);
      else if (e.isFile()) total += lstatSync(p).size;
    }
  } catch {
    /* removed while reading */
  }
  return total;
}
/** Resolves a path and refuses links that leave the checkout, so a repository cannot read files from this server. */
export function insideRepo(root: string, path: string) {
  const base = realpathSync(root);
  let real: string;
  try {
    real = realpathSync(join(base, path));
  } catch {
    return null;
  }
  return real === base || real.startsWith(base + sep) ? real : null;
}
export function repoFiles(root: string): RepoFiles {
  let listing: string[] | undefined;
  const walk = (dir: string, depth: number, out: string[]) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (out.length > 20000 || e.name === 'node_modules' || e.name === '.git') continue;
      const p = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory() && depth < 6) walk(p, depth + 1, out);
      else if (e.isFile()) out.push(p);
    }
    return out;
  };
  const file = (p: string) => {
    const real = insideRepo(root, p);
    return real && lstatSync(real).isFile() ? real : null;
  };
  return {
    has: (p) => file(p) !== null,
    read: (p) => {
      const f = file(p);
      return f && lstatSync(f).size < 2_000_000 ? readFileSync(f, 'utf8').replace(/^\uFEFF/, '') : null;
    },
    list: () => (listing ??= walk('', 0, [])),
  };
}
