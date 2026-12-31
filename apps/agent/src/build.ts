import type { TaskPayload, TaskResult } from '@deployos/contracts';
import { DetectionError, detect } from '@deployos/detection';
import { createRedactor } from '@deployos/security';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TaskContext } from './client.js';
import { config } from './config.js';
import type { Docker } from './docker.js';
import { dockerCli, must, TaskError } from './exec.js';
import { branches, checkout, insideRepo, repoFiles } from './repo.js';

const BUILDER = 'deployos';
const workDir = (id: string) => join(config.DATA_DIR, 'work', id);
export const cleanWork = () => rmSync(join(config.DATA_DIR, 'work'), { recursive: true, force: true, maxRetries: 3 });
export const shellQuote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

/** BuildKit runs in its own limited container. Build steps run inside it and have no access to the Docker socket. */
let preparing: Promise<void> | undefined;
/** Builds start side by side, but on a new server only one of them may create the builder. */
const ensureBuilder = () => (preparing ??= createBuilder().finally(() => (preparing = undefined)));
async function createBuilder() {
  if ((await dockerCli(['buildx', 'inspect', BUILDER], { timeoutMs: 60000 })).code === 0) return;
  const file = join(config.DATA_DIR, 'buildkitd.toml');
  writeFileSync(
    file,
    `[worker.oci]\n  gc = true\n  max-parallelism = 4\n  [[worker.oci.gcpolicy]]\n    all = true\n    reservedSpace = "${config.BUILD_CACHE_GB}GB"\n    maxUsedSpace = "${config.BUILD_CACHE_GB}GB"\n`,
  );
  await must(
    'docker',
    [
      'buildx',
      'create',
      '--name',
      BUILDER,
      '--driver',
      'docker-container',
      '--driver-opt',
      `memory=${config.BUILD_MEMORY_MB}m`,
      '--driver-opt',
      `memory-swap=${config.BUILD_MEMORY_MB}m`,
      '--driver-opt',
      'cpu-period=100000',
      '--driver-opt',
      `cpu-quota=${Math.round(config.BUILD_CPUS * 100000)}`,
      '--buildkitd-config',
      file,
    ],
    { what: 'Could not create the build environment', timeoutMs: 120000 },
  );
}
function analyse(repo: string, root: string, overrides: TaskPayload<'image.build'>['overrides']) {
  const base = root ? insideRepo(repo, root) : repo;
  if (!base) throw new TaskError(`The root directory "${root}" does not exist in the repository`);
  try {
    return detect(repoFiles(repo), root, overrides);
  } catch (e) {
    if (e instanceof DetectionError) throw new TaskError(e.message);
    throw e;
  }
}
/** While choosing settings, finding apps in subfolders is an answer rather than an error. */
export function explore(repo: string, root: string, overrides: TaskPayload<'repo.analyze'>['overrides']) {
  try {
    if (!root || insideRepo(repo, root)) return detect(repoFiles(repo), root, overrides);
  } catch (e) {
    if (e instanceof DetectionError && e.report.apps.length) return e.report;
  }
  return analyse(repo, root, overrides);
}
export async function analyzeRepo(p: TaskPayload<'repo.analyze'>, t: TaskContext): Promise<TaskResult<'repo.analyze'>> {
  const dir = workDir(t.id);
  try {
    const remote = await branches(p.git, t.signal);
    const commit = await checkout({ ...p.git, branch: p.git.branch || remote.head }, dir, t.signal, () => {});
    return {
      report: explore(dir, p.rootDirectory, p.overrides),
      commitSha: commit.sha,
      branches: [remote.head, ...remote.names.filter((n) => n !== remote.head)],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
export async function buildImage(
  docker: Docker,
  p: TaskPayload<'image.build'>,
  t: TaskContext,
): Promise<TaskResult<'image.build'>> {
  const dir = workDir(t.id),
    repo = join(dir, 'repo');
  t.redact = createRedactor([
    ...p.env.filter((v) => v.secret).map((v) => v.value),
    ...(p.git.token ? [p.git.token] : []),
  ]);
  try {
    mkdirSync(dir, { recursive: true });
    t.phase('CLONING');
    t.log(`Cloning ${p.git.url} (${p.git.commitSha?.slice(0, 7) ?? p.git.branch})`);
    const commit = await checkout(p.git, repo, t.signal, (l) => t.log(l));
    t.checkedOut(commit);
    t.log(`Checked out ${commit.sha.slice(0, 7)}: ${commit.message.split('\n')[0]}`);

    t.phase('DETECTING');
    const report = analyse(repo, p.rootDirectory, p.overrides),
      plan = report.plan!;
    for (const e of report.evidence) t.log(`Found ${e.finding} in ${e.file}`);
    for (const w of report.warnings) t.log(`Warning: ${w}`);
    t.log(
      `Using ${[plan.framework, plan.language, plan.runtimeVersion].filter(Boolean).join(' / ')}, port ${plan.port} (${plan.portSource})`,
    );
    const context = p.rootDirectory ? insideRepo(repo, p.rootDirectory)! : repo;
    let file = join(dir, 'Dockerfile');
    if (plan.dockerfile) writeFileSync(file, plan.dockerfile);
    else {
      const found = insideRepo(repo, join(p.rootDirectory, plan.dockerfilePath!));
      if (!found) throw new TaskError('The Dockerfile points outside the repository');
      file = found;
    }
    const secrets = join(dir, 'env');
    writeFileSync(secrets, p.env.map((v) => `${v.key}=${shellQuote(v.value)}`).join('\n') + '\n', { mode: 0o600 });

    t.phase('BUILDING');
    await ensureBuilder();
    // Secrets are never build arguments, because those are stored in the image history.
    const args = plan.dockerfile
      ? []
      : p.env.filter((v) => !v.secret).flatMap((v) => ['--build-arg', `${v.key}=${v.value}`]);
    const r = await dockerCli(
      [
        'buildx',
        'build',
        '--builder',
        BUILDER,
        '--progress',
        'plain',
        '--load',
        '--provenance=false',
        '--secret',
        `id=deployos_env,src=${secrets}`,
        '--file',
        file,
        '--tag',
        p.imageTag,
        '--label',
        'deployos.managed=true',
        ...args,
        context,
      ],
      { signal: t.signal, timeoutMs: p.timeoutSeconds * 1000, onLine: (l, s) => t.log(l, s) },
    );
    if (r.code !== 0)
      throw new TaskError(
        buildError(r.stderr) ?? `The build failed with exit code ${r.code}. The log shows the failing step.`,
      );
    const imageBytes = await docker.imageSize(p.imageTag);
    if (imageBytes > config.MAX_IMAGE_MB * 1048576) {
      await docker.call('DELETE', `/images/${encodeURIComponent(p.imageTag)}`, undefined, [404, 409]);
      throw new TaskError(
        `The image is ${Math.round(imageBytes / 1048576)} MB, over the ${config.MAX_IMAGE_MB} MB limit`,
      );
    }
    t.log(`Built image (${Math.round(imageBytes / 1048576)} MB)`);
    if (p.push) {
      t.phase('PUSHING');
      const push = await dockerCli(['push', p.imageTag], {
        signal: t.signal,
        timeoutMs: 900000,
        onLine: (l) => t.log(l),
      });
      if (push.code !== 0) throw new TaskError(`Could not push the image: ${push.stderr.trim().slice(-300)}`, true);
    }
    return {
      commitSha: commit.sha,
      commitMessage: commit.message,
      commitAuthor: commit.author,
      imageTag: p.imageTag,
      imageBytes,
      plan,
      report,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
/** Picks the useful line out of BuildKit's error output. */
export function buildError(stderr: string) {
  const line = stderr
    .split('\n')
    .reverse()
    .find((l) => /^(ERROR|error):/i.test(l.trim()));
  return line
    ? `Build failed: ${line
        .trim()
        .replace(/^ERROR:\s*(failed to (build|solve):\s*)*/i, '')
        .slice(0, 500)}`
    : null;
}
