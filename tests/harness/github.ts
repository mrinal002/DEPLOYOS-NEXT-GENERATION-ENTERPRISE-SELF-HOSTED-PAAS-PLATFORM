import { spawn } from 'node:child_process';
import { createHmac, createVerify, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { git, githubKeys } from './stack';

/** A local stand-in for GitHub: a real git server over HTTP plus the API calls DeployOS makes. Private repositories need a valid token. */
export async function startGithub(dir: string) {
  const root = join(dir, 'git');
  mkdirSync(root, { recursive: true });
  const tokens = new Map<string, { repositories?: string[]; permissions: Record<string, string> }>();
  const statuses: { sha: string; state: string; context: string }[] = [];
  const repos = new Map<string, { private: boolean }>();
  const json = (res: import('node:http').ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x'),
      chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks),
      path = url.pathname;
    const m = /^\/([\w.-]+\/[\w.-]+)\.git(\/.*)$/.exec(path);
    if (m) {
      const repo = repos.get(m[1]!);
      if (!repo) return void res.writeHead(404).end();
      const token = Buffer.from((req.headers.authorization ?? '').replace(/^basic /i, ''), 'base64')
        .toString()
        .split(':')[1];
      const grant = tokens.get(token ?? '');
      if (
        repo.private &&
        !(grant?.permissions.contents && (!grant.repositories || grant.repositories.includes(m[1]!.split('/')[1]!)))
      )
        return void res.writeHead(401, { 'www-authenticate': 'Basic realm="git"' }).end();
      const cgi = spawn('git', ['http-backend'], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: path,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers['content-type'] ?? '',
          CONTENT_LENGTH: String(body.length),
          GIT_PROTOCOL: (req.headers['git-protocol'] as string) ?? '',
        },
      });
      cgi.stdin.end(body);
      const out: Buffer[] = [];
      cgi.stdout.on('data', (d) => out.push(d));
      cgi.on('close', () => {
        const all = Buffer.concat(out);
        const i = all.indexOf('\r\n\r\n');
        const head = Object.fromEntries(
          all
            .subarray(0, i)
            .toString()
            .split('\r\n')
            .map((l) => l.split(': ') as [string, string]),
        );
        res.writeHead(Number((head.Status ?? '200').slice(0, 3)), head).end(all.subarray(i + 4));
      });
      return;
    }
    const auth = (req.headers.authorization ?? '').replace('Bearer ', '');
    const data = body.length ? JSON.parse(body.toString()) : {};
    if (path === '/login/oauth/access_token')
      return json(res, 200, data.code === 'good' ? { access_token: 'user-token' } : { error: 'bad_verification_code' });
    if (path === '/user') return json(res, 200, { id: 42, login: 'octo', name: 'Octo' });
    if (path === '/user/emails') return json(res, 200, [{ email: 'octo@example.com', primary: true, verified: true }]);
    if (path === '/user/installations')
      return json(res, 200, { installations: [{ id: 7, account: { login: 'acme' } }] });
    if (/^\/app\/installations\/7\/access_tokens$/.test(path)) {
      const [h, p, s] = auth.split('.');
      if (!s || !createVerify('RSA-SHA256').update(`${h}.${p}`).verify(githubKeys.publicKey, s, 'base64url'))
        return json(res, 401, {});
      const token = `ghs_${randomUUID().replace(/-/g, '')}`;
      tokens.set(token, data);
      return json(res, 201, { token });
    }
    if (!tokens.has(auth)) return json(res, 401, {});
    const describe = (n: string) => ({
      full_name: n,
      clone_url: `${base}/${n}.git`,
      default_branch: 'main',
      private: repos.get(n)!.private,
      pushed_at: null,
      description: null,
    });
    if (path === '/installation/repositories')
      return json(res, 200, { total_count: repos.size, repositories: [...repos.keys()].map(describe) });
    const r = /^\/repos\/([\w.-]+\/[\w.-]+)(?:\/(\w+)(?:\/(\w+))?)?$/.exec(path);
    if (!r || !repos.has(r[1]!)) return json(res, 404, {});
    const bare = join(root, `${r[1]}.git`);
    if (!r[2]) return json(res, 200, describe(r[1]!));
    if (r[2] === 'branches')
      return json(
        res,
        200,
        git(bare, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads')
          .split('\n')
          .map((l) => ({ name: l.split(' ')[0], commit: { sha: l.split(' ')[1] } })),
      );
    if (r[2] === 'commits')
      return json(
        res,
        200,
        git(bare, 'log', '--format=%H%x09%s', url.searchParams.get('sha')!)
          .split('\n')
          .map((l) => ({
            sha: l.split('\t')[0],
            commit: { message: l.split('\t')[1], author: { name: 'Test', date: '2026-01-01' } },
          })),
      );
    if (r[2] === 'statuses') {
      statuses.push({ sha: r[3]!, ...data });
      return json(res, 201, {});
    }
    json(res, 404, {});
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env = {
    GIT_ALLOWED_HOSTS: base,
    GITHUB_WEB_URL: base,
    GITHUB_API_URL: base,
    GITHUB_APP_ID: '1',
    GITHUB_APP_SLUG: 'deployos-test',
    GITHUB_CLIENT_ID: 'cid',
    GITHUB_CLIENT_SECRET: 'csecret',
    GITHUB_WEBHOOK_SECRET: 'hook-secret',
    GITHUB_PRIVATE_KEY: githubKeys.privateKey,
  };
  return {
    base,
    env,
    statuses,
    /** Commits files to a branch and returns the new commit. */
    commit(
      name: string,
      files: Record<string, string>,
      o: { branch?: string; private?: boolean; message?: string } = {},
    ) {
      const bare = join(root, `${name}.git`),
        work = join(dir, 'work', name),
        branch = o.branch ?? 'main';
      if (!repos.has(name)) {
        mkdirSync(bare, { recursive: true });
        mkdirSync(work, { recursive: true });
        git(bare, 'init', '--quiet', '--bare', '-b', 'main', '.');
        git(bare, 'config', 'uploadpack.allowReachableSHA1InWant', 'true');
        git(work, 'init', '--quiet', '-b', 'main', '.');
        git(work, 'remote', 'add', 'origin', bare);
        repos.set(name, { private: !!o.private });
      }
      git(work, 'checkout', '--quiet', '-B', branch);
      for (const [f, text] of Object.entries(files)) {
        mkdirSync(dirname(join(work, f)), { recursive: true });
        writeFileSync(join(work, f), text);
      }
      git(work, 'add', '-A');
      git(work, 'commit', '--quiet', '--allow-empty', '-m', o.message ?? 'Update');
      git(work, 'push', '--quiet', '--force', 'origin', branch);
      return git(work, 'rev-parse', 'HEAD');
    },
    async webhook(api: string, event: string, payload: object, o: { delivery?: string; secret?: string } = {}) {
      const body = JSON.stringify({ installation: { id: 7 }, ...payload });
      const res = await fetch(`${api}/api/v1/webhooks/github`, {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-github-delivery': o.delivery ?? randomUUID(),
          'x-hub-signature-256': `sha256=${createHmac('sha256', o.secret ?? 'hook-secret')
            .update(body)
            .digest('hex')}`,
        },
      });
      return { status: res.status, body: (await res.json()) as { duplicate: boolean; deployments: string[] } };
    },
    push: (name: string, sha: string, branch = 'main') => ({
      ref: `refs/heads/${branch}`,
      after: sha,
      deleted: false,
      repository: { full_name: name },
      head_commit: { message: 'Pushed', author: { name: 'Test' } },
    }),
    stop: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(r);
      }),
  };
}
