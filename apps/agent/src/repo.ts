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
/** Turns a submodule's address into one on the main repository's own host, or null when it is somewhere else. */
export function submoduleUrl(raw: string, parent: string) {
  const { origin, host } = new URL(parent);
  const ssh = /^(?:ssh:\/\/)?git@([\w.-]+)[:/](.+)$/.exec(raw);
  try {
    // Relative addresses start from the parent repository, so `../lib.git` is its neighbour.
    const u = ssh
      ? new URL(`/${ssh[2]}`, `https://${ssh[1]}`)
      : new URL(raw, /^\.\.?\//.test(raw) ? `${parent}/` : undefined);
    if (u.username || u.password || (ssh ? u.host !== host : u.origin !== origin)) return null;
    return /^(\/[\w.-]+){2,6}$/.test(u.pathname) ? `${origin}${u.pathname}` : null;
  } catch {
    return null;
  }
}
const MAX_SUBMODULES = 20,
  MAX_DEPTH = 3;
/**
 * Fetches linked repositories. They are named by the repository's own files, so only its own host is contacted and the
 * token is never sent. One that cannot be fetched is reported, because many projects build without it.
 */
async function submodules(
  git: Git,
  dir: string,
  signal: AbortSignal,
  onLine: (l: string) => void,
  depth: number,
  linkedMs: number,
) {
  const deadline = Date.now() + linkedMs;
  const file = insideRepo(dir, '.gitmodules');
  if (!file || lstatSync(join(dir, '.gitmodules')).isSymbolicLink() || !lstatSync(file).isFile()) return;
  const o = { cwd: dir, env: gitEnv({ url: git.url, token: null }), signal, timeoutMs: 30000 };
  const listed = await run(
    'git',
    ['config', '--file', file, '--no-includes', '--null', '--get-regexp', '^submodule\\..*\\.(path|url)$'],
    o,
  );
  const found = new Map<string, { path?: string; url?: string }>();
  for (const entry of listed.stdout.split('\0').filter(Boolean)) {
    const i = entry.indexOf('\n'),
      m = /^submodule\.(.*)\.(path|url)$/s.exec(entry.slice(0, i));
    if (m) found.set(m[1]!, { ...found.get(m[1]!), [m[2]!]: entry.slice(i + 1) });
  }
  if (found.size > MAX_SUBMODULES)
    onLine(`Warning: only the first ${MAX_SUBMODULES} of ${found.size} submodules are used`);
  for (const { path, url } of [...found.values()].slice(0, MAX_SUBMODULES)) {
    if (!path || !url || path.startsWith('-')) continue;
    const skip = (why: string) => onLine(`Warning: submodule ${path} was not fetched: ${why}`);
    const tree = await run('git', ['ls-tree', '--full-tree', 'HEAD', '--', path], o);
    const commitSha = /^160000 commit ([0-9a-f]{40,64})\t/.exec(tree.stdout)?.[1];
    if (!commitSha) continue;
    const target = insideRepo(dir, path),
      from = submoduleUrl(url, git.url);
    if (!target || target !== join(realpathSync(dir), path)) skip('its folder is not a plain folder');
    else if (!from) skip(`${url.replace(/\/\/[^/@]*@/, '//')} is not on the same Git host as this repository`);
    else if (/(^|\/)(tests?|e2e|docs?|examples?|samples?|fixtures|benchmarks?|test-[\w-]+)(\/|$)/i.test(path))
      skip('it holds tests, examples or documentation');
    else if (Date.now() >= deadline) skip('the ones before it took too long');
    else if (depth >= MAX_DEPTH) skip('submodules are nested too deeply');
    else
      try {
        await checkout(
          { url: from, branch: '', commitSha, token: null },
          target,
          signal,
          onLine,
          depth + 1,
          deadline - Date.now(),
        );
        onLine(`Fetched submodule ${path} (${commitSha.slice(0, 7)})`);
      } catch (e) {
        if (signal.aborted) throw e;
        rmSync(join(target, '.git'), { recursive: true, force: true, maxRetries: 3 });
        skip((e as Error).message);
      }
  }
}
export async function checkout(
  git: Git,
  dir: string,
  signal: AbortSignal,
  onLine: (l: string) => void,
  depth = 0,
  /** How long linked repositories may take together. Reading a repository can do without the slow ones. */
  linkedMs = 300000,
): Promise<{ sha: string; author: string; message: string }> {
  await mkdir(dir, { recursive: true });
  const env = gitEnv(git),
    o = { cwd: dir, env, signal, timeoutMs: depth ? Math.max(1000, linkedMs) : 300000 };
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
  await submodules(git, dir, signal, onLine, depth, linkedMs);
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
