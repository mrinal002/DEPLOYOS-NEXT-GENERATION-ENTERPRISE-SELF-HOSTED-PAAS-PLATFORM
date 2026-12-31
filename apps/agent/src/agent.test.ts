import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

process.env.CONTROL_PLANE_URL = 'http://localhost:1';
let m: {
  docker: typeof import('./docker');
  repo: typeof import('./repo');
  build: typeof import('./build');
  runtime: typeof import('./runtime');
  exec: typeof import('./exec');
};
beforeAll(async () => {
  m = {
    docker: await import('./docker'),
    repo: await import('./repo'),
    build: await import('./build'),
    runtime: await import('./runtime'),
    exec: await import('./exec'),
  };
});

const frame = (type: number, text: string) => {
  const h = Buffer.alloc(8);
  h[0] = type;
  h.writeUInt32BE(Buffer.byteLength(text), 4);
  return Buffer.concat([h, Buffer.from(text)]);
};
it('splits log frames at any chunk boundary', () => {
  const all = Buffer.concat([frame(1, 'héllo\n'), frame(2, 'err\n')]);
  for (let cut = 1; cut < all.length; cut++) {
    const out: string[] = [];
    const d = m.docker.createDemuxer((s, t) => out.push(`${s}:${t}`));
    d(all.subarray(0, cut));
    d(all.subarray(cut));
    expect(out).toEqual(['stdout:héllo\n', 'stderr:err\n']);
  }
});
describe('repository access', () => {
  it('keeps the token out of arguments and scopes it to the host', () => {
    const env = m.repo.gitEnv({ url: 'https://github.com/a/b.git', token: 'tok' });
    const keys = Object.entries(env)
      .filter(([k]) => k.startsWith('GIT_CONFIG_KEY'))
      .map(([, v]) => v);
    expect(keys).toContain('http.https://github.com/.extraheader');
    expect(keys[0]).toBe('protocol.allow');
    expect(Object.keys(env)).not.toContain('AGENT_TOKEN');
  });
  it('does not follow links out of the repository', () => {
    const base = mkdtempSync(join(tmpdir(), 'dos-')),
      root = join(base, 'repo');
    mkdirSync(root);
    mkdirSync(join(base, 'secret'));
    writeFileSync(join(base, 'secret', 'package.json'), '{"stolen":1}');
    writeFileSync(join(root, 'ok.txt'), 'x');
    symlinkSync(join(base, 'secret'), join(root, 'link'), 'junction');
    const f = m.repo.repoFiles(root);
    expect(f.read('ok.txt')).toBe('x');
    expect(f.read('link/package.json')).toBeNull();
    expect(m.repo.insideRepo(root, '../secret')).toBeNull();
    expect(f.list()).toEqual(['ok.txt']);
  });
});
it('quotes values for the build environment file', () => expect(m.build.shellQuote(`a'b $(x)`)).toBe(`'a'\\''b $(x)'`));
it('finds the useful build error', () =>
  expect(
    m.build.buildError(
      'x\nERROR: failed to build: failed to solve: process "/bin/sh" did not complete: exit code: 1\n',
    ),
  ).toBe('Build failed: process "/bin/sh" did not complete: exit code: 1'));
it('locks containers down', () =>
  expect(m.runtime.hardening(0.5, 256)).toMatchObject({
    Privileged: false,
    CapDrop: ['ALL'],
    SecurityOpt: ['no-new-privileges:true'],
    NanoCpus: 5e8,
    Memory: 268435456,
    PidsLimit: 512,
  }));
it('checks health over HTTP and TCP', async () => {
  const s = createServer((q, r) => r.writeHead(q.url === '/ok' ? 200 : 500).end()).listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const { port } = s.address() as AddressInfo;
  expect(await m.runtime.probe('127.0.0.1', port, '/ok', true)).toBeNull();
  expect(await m.runtime.probe('127.0.0.1', port, '/bad', true)).toContain('500');
  expect(await m.runtime.probe('127.0.0.1', port, null, true)).toBeNull();
  expect(await m.runtime.probe('127.0.0.1', port, null, false)).toBeNull();
  await new Promise((r) => s.close(r));
  expect(await m.runtime.probe('127.0.0.1', port, null, false)).toContain('nothing is listening');
});
it('stops programs on timeout and cancel', async () => {
  const forever = ['-e', 'setInterval(()=>{},1000)'];
  await expect(m.exec.run(process.execPath, forever, { timeoutMs: 200 })).rejects.toThrow('Timed out');
  const c = new AbortController();
  setTimeout(() => c.abort(), 200);
  await expect(m.exec.run(process.execPath, forever, { signal: c.signal })).rejects.toThrow('Cancelled');
});

it('does not follow a repository that redirects elsewhere', async () => {
  const { config } = await import('./config');
  Object.assign(config, { GIT_ALLOW_HTTP: 'true' });
  let reached = 0;
  const listen = (h: Parameters<typeof createServer>[1]) =>
    new Promise<ReturnType<typeof createServer>>((ok) => {
      const s = createServer(h!).listen(0, '127.0.0.1', () => ok(s));
    });
  const url = (s: ReturnType<typeof createServer>) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const internal = await listen((_q, r) => {
    reached++;
    r.end();
  });
  const outside = await listen((q, r) => {
    r.writeHead(302, { location: url(internal) + q.url }).end();
  });
  try {
    await expect(
      m.repo.branches({ url: `${url(outside)}/a/b.git`, token: null } as never, new AbortController().signal),
    ).rejects.toThrow(/has moved/);
    expect(reached).toBe(0);
  } finally {
    internal.close();
    outside.close();
    Object.assign(config, { GIT_ALLOW_HTTP: 'false' });
  }
}, 20000);
describe('submodule addresses', () => {
  const parent = 'https://github.com/acme/app.git';
  it.each([
    ['https://github.com/acme/lib.git', 'https://github.com/acme/lib.git'],
    ['git@github.com:acme/lib.git', 'https://github.com/acme/lib.git'],
    ['ssh://git@github.com/acme/lib.git', 'https://github.com/acme/lib.git'],
    ['../lib.git', 'https://github.com/acme/lib.git'],
    ['https://evil.example/acme/lib.git', null],
    ['git@evil.example:acme/lib.git', null],
    ['http://github.com/acme/lib.git', null],
    ['https://user:pass@github.com/acme/lib.git', null],
    ['file:///etc/passwd', null],
    ['ext::sh -c whoami', null],
    ['/etc', null],
    ['../../../../x', null],
  ])('%s', (raw, want) => {
    expect(m.repo.submoduleUrl(raw, parent)).toBe(want);
  });
});
