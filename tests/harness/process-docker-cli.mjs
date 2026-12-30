// TEST ONLY. Stands in for `docker buildx build`: copies the context, runs the shell steps of a generated Dockerfile, and records CMD.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [images, ...args] = process.argv.slice(2);
if (args[0] !== 'buildx') {
  console.error(`unsupported: ${args[0]}`);
  process.exit(1);
}
if (args[1] !== 'build') process.exit(0);
const opt = (n) => args[args.indexOf(n) + 1];
const out = join(images, opt('--tag').replace(/[^\w.-]/g, '_')),
  context = args.at(-1);
const secret = opt('--secret').split('src=')[1].replaceAll('\\', '/');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(context, out, { recursive: true });
let cmd = [];
for (const line of readFileSync(opt('--file'), 'utf8').split('\n')) {
  if (line.startsWith('CMD ')) cmd = JSON.parse(line.slice(4));
  const step = /^RUN .*?(\["sh".*\])$/.exec(line);
  if (!step) continue;
  const script = JSON.parse(step[1])[2].replaceAll('/run/secrets/deployos_env', secret);
  console.error(`#1 RUN ${script.split('set +a; ')[1]}`);
  const r = spawnSync('sh', ['-c', script], { cwd: out, stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0) {
    console.error(
      `ERROR: failed to build: failed to solve: process "${script.split('set +a; ')[1]}" did not complete successfully: exit code: ${r.status}`,
    );
    process.exit(1);
  }
}
writeFileSync(join(out, '.image.json'), JSON.stringify({ cmd }));
