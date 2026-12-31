import { spawn } from 'node:child_process';
import { createHmac, createVerify, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { git, githubKeys } from './stack';

type Person = { id: number; login: string; installations: { id: number; account: { login: string } }[] };
/** The authorization code decides who signs in. Each installation covers the repositories of its account. */
const PEOPLE: Record<string, Person> = {
  good: { id: 42, login: 'octo', installations: [{ id: 7, account: { login: 'acme' } }] },
  alice: { id: 101, login: 'alice', installations: [{ id: 11, account: { login: 'alice' } }] },
  bob: { id: 102, login: 'bob', installations: [{ id: 12, account: { login: 'bob' } }] },
  // Works at acme, but may only open some of its repositories.
  carol: { id: 103, login: 'carol', installations: [{ id: 7, account: { login: 'acme' } }] },
};
const OWNER: Record<string, string> = { '7': 'acme', '11': 'alice', '12': 'bob' };
/** A local stand-in for GitHub: a real git server over HTTP plus the API calls DeployOS makes. Private repositories need a valid token. */
export async function startGithub(dir: string) {
  const root = join(dir, 'git');
  mkdirSync(root, { recursive: true });
  const tokens = new Map<
    string,
    { repositories?: string[]; permissions: Record<string, string>; installation: string }
  >();
  const people = new Map<string, Person>(),
    refreshTokens = new Map<string, Person>(),
    issuedWith = new Map<string, string>();
  let expiresIn: number | undefined;
  const statuses: { sha: string; state: string; context: string }[] = [];
  const repos = new Map<string, { private: boolean; hiddenFrom?: string[] }>();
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
        !(
          grant?.permissions.contents &&
          m[1]!.startsWith(`${OWNER[grant.installation]}/`) &&
          (!grant.repositories || grant.repositories.includes(m[1]!.split('/')[1]!))
        )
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
      // git may answer and leave before it has read everything.
      cgi.stdin.on('error', () => {});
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
    if (path === '/login/oauth/access_token') {
      const who = data.grant_type === 'refresh_token' ? refreshTokens.get(data.refresh_token) : PEOPLE[data.code];
      if (!who) return json(res, 200, { error: 'bad_verification_code' });
      // As at GitHub, using a refresh token ends both itself and the access token it came with.
      refreshTokens.delete(data.refresh_token);
      people.delete(issuedWith.get(data.refresh_token) ?? '');
      const token = `ghu_${randomUUID().replace(/-/g, '')}`,
        refresh = `ghr_${randomUUID().replace(/-/g, '')}`;
      people.set(token, who);
      refreshTokens.set(refresh, who);
      issuedWith.set(refresh, token);
      return json(res, 200, {
        access_token: token,
        ...(expiresIn ? { expires_in: expiresIn, refresh_token: refresh } : {}),
      });
    }
    if (/^\/applications\/cid\/token$/.test(path)) {
      people.delete(data.access_token);
      return void res.writeHead(204).end();
    }
    const person = people.get(auth);
    if (path.startsWith('/user') && !person) return json(res, 401, {});
    if (path === '/user') return json(res, 200, { id: person!.id, login: person!.login, name: person!.login });
    if (path === '/user/emails')
      return json(res, 200, [{ email: `${person!.login}@example.com`, primary: true, verified: true }]);
    if (path === '/user/installations') return json(res, 200, { installations: person!.installations });
    const installation = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path)?.[1];
    if (installation && OWNER[installation]) {
      const [h, p, s] = auth.split('.');
      if (!s || !createVerify('RSA-SHA256').update(`${h}.${p}`).verify(githubKeys.publicKey, s, 'base64url'))
        return json(res, 401, {});
      const token = `ghs_${randomUUID().replace(/-/g, '')}`;
      tokens.set(token, { ...data, installation });
      return json(res, 201, { token });
    }
    const grant = tokens.get(auth);
    if (!grant && !person) return json(res, 401, {});
    /** An installation token reaches its account's repositories. A person also needs access of their own. */
    const visible = (n: string) =>
      grant
        ? n.startsWith(`${OWNER[grant.installation]}/`) &&
          (!grant.repositories || grant.repositories.includes(n.split('/')[1]!))
        : person!.installations.some((i) => n.startsWith(`${i.account.login}/`)) &&
          !repos.get(n)!.hiddenFrom?.includes(person!.login);
    const describe = (n: string) => ({
      full_name: n,
      clone_url: `${base}/${n}.git`,
      default_branch: 'main',
      private: repos.get(n)!.private,
      pushed_at: null,
      description: null,
    });
    const listed = /^\/user\/installations\/(\d+)\/repositories$/.exec(path)?.[1];
    if (listed) {
      if (!person!.installations.some((i) => String(i.id) === listed)) return json(res, 403, {});
      const names = [...repos.keys()].filter((n) => n.startsWith(`${OWNER[listed]}/`) && visible(n));
      return json(res, 200, { total_count: names.length, repositories: names.map(describe) });
    }
    const r = /^\/repos\/([\w.-]+\/[\w.-]+)(?:\/(\w+)(?:\/(\w+))?)?$/.exec(path);
    if (!r || !repos.has(r[1]!) || !visible(r[1]!)) return json(res, 404, {});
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
    /** Makes user tokens issued from now on expire, as GitHub Apps normally do. */
    expireTokensAfter: (seconds: number) => {
      expiresIn = seconds;
    },
    /** What happens when somebody removes the app in their GitHub settings. */
    withdraw: (login: string) => {
      for (const m of [people, refreshTokens]) for (const [k, p] of m) if (p.login === login) m.delete(k);
    },
    userTokens: () => [...people.keys(), ...refreshTokens.keys()],
    /** Access tokens GitHub still accepts for one person. */
    userTokensOf: (login: string) => [...people].filter(([, p]) => p.login === login).map(([token]) => token),
    hide: (repo: string, login: string) => {
      (repos.get(repo)!.hiddenFrom ??= []).push(login);
    },
    /** Commits files to a branch and returns the new commit. */
    commit(
      name: string,
      files: Record<string, string>,
      o: { branch?: string; private?: boolean; message?: string; submodules?: Record<string, string> } = {},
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
      for (const [path, sha] of Object.entries(o.submodules ?? {})) {
        mkdirSync(join(work, path), { recursive: true });
        git(work, 'update-index', '--add', '--cacheinfo', `160000,${sha},${path}`);
      }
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
