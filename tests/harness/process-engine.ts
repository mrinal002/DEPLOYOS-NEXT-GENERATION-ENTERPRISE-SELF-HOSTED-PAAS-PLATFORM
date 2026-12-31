import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { connect, createServer as createTcp, type AddressInfo, type Server as TcpServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { freePort } from './stack';

/**
 * TEST ONLY. Answers the part of the Docker Engine API the agent uses and runs each "container" as a local process.
 * It lets the orchestration run where Docker cannot. It proves nothing about isolation, networking, or real images.
 * Set E2E_ENGINE=docker to run the same tests against a real daemon.
 */
type Box = {
  id: string;
  name: string;
  spec: any;
  child?: ChildProcess;
  proxy?: TcpServer;
  sockets: Set<Socket>;
  running: boolean;
  exit: number;
  log: { t: string; s: 1 | 2; m: string }[];
  tails: Set<ServerResponse>;
  restarts: number;
  stopped: boolean;
};
export async function startProcessEngine(dir: string) {
  const boxes = new Map<string, Box>();
  const find = (ref: string) => boxes.get(ref) ?? [...boxes.values()].find((b) => b.id === ref);
  const images = join(dir, 'images');
  const imagePath = (tag: string) => join(images, tag.replace(/[^\w.-]/g, '_'));
  const frame = (l: Box['log'][0]) => {
    const b = Buffer.from(`${l.t} ${l.m}\n`),
      h = Buffer.alloc(8);
    h[0] = l.s;
    h.writeUInt32BE(b.length, 4);
    return Buffer.concat([h, b]);
  };
  async function start(b: Box) {
    const inner = await freePort(),
      image = JSON.parse(readFileSync(join(imagePath(b.spec.Image), '.image.json'), 'utf8')) as { cmd: string[] };
    const cmd = (b.spec.Cmd ?? image.cmd) as string[];
    const argv = (cmd[0] === 'sh' ? cmd[2]!.replace(/^exec /, '').split(' ') : cmd).map((a) =>
      a === 'node' ? process.execPath : a,
    );
    const env = Object.fromEntries(
      (b.spec.Env as string[]).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]),
    );
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: imagePath(b.spec.Image),
      env: { SYSTEMROOT: process.env.SYSTEMROOT, PATH: process.env.PATH, ...env, PORT: String(inner) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    Object.assign(b, { child, running: true, stopped: false });
    for (const [s, stream] of [
      [1, child.stdout],
      [2, child.stderr],
    ] as const)
      stream.on('data', (d: Buffer) => {
        for (const m of d.toString().split('\n').filter(Boolean)) {
          const l = { t: new Date().toISOString().replace('Z', '000000Z'), s, m };
          b.log.push(l);
          b.tails.forEach((r) => r.write(frame(l)));
        }
      });
    child.on('exit', (code) => {
      if (b.child !== child) return;
      b.running = false;
      b.exit = code ?? 137;
      b.sockets.forEach((x) => x.destroy());
      b.proxy?.close();
      if (b.spec.HostConfig.RestartPolicy?.Name !== 'no' && !b.stopped && boxes.has(b.name) && b.restarts < 50)
        setTimeout(() => {
          if (!b.stopped && boxes.has(b.name)) {
            b.restarts++;
            void start(b);
          }
        }, 400);
    });
    const binding = Object.values(b.spec.HostConfig.PortBindings ?? {})[0] as { HostPort: string }[] | undefined;
    if (binding) {
      b.proxy = createTcp((c) => {
        const up = connect(inner, '127.0.0.1');
        b.sockets.add(c);
        c.on('close', () => {
          b.sockets.delete(c);
          up.destroy();
        });
        c.on('error', () => up.destroy());
        up.on('error', () => c.destroy());
        c.pipe(up).pipe(c);
      });
      await new Promise<void>((ok, fail) =>
        b
          .proxy!.once('error', () => fail(new Error('port is already allocated')))
          .listen(Number(binding[0]!.HostPort), '127.0.0.1', ok),
      );
    }
  }
  const stop = (b: Box) =>
    new Promise<void>((ok) => {
      b.stopped = true;
      b.proxy?.close();
      if (!b.child || !b.running) return ok();
      b.child.once('exit', () => ok());
      b.child.kill();
    });
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    const url = new URL(req.url!, 'http://x'),
      path = url.pathname.replace(/^\/v[\d.]+/, ''),
      body = text ? JSON.parse(text) : null;
    const send = (s: number, v?: unknown) => {
      res
        .writeHead(s, { 'content-type': 'application/json' })
        .end(v === undefined || s === 204 || s === 304 ? undefined : JSON.stringify(v));
    };
    try {
      if (path === '/info')
        return send(200, {
          ServerVersion: 'process-engine',
          OperatingSystem: 'test',
          Architecture: 'x64',
          NCPU: 4,
          MemTotal: 8e9,
        });
      if (path === '/containers/json')
        return send(
          200,
          [...boxes.values()].map((b) => ({
            Id: b.id,
            Names: [`/${b.name}`],
            State: b.running ? 'running' : 'exited',
            Labels: b.spec.Labels,
          })),
        );
      if (path === '/containers/create') {
        const name = url.searchParams.get('name')!;
        if (boxes.has(name)) return send(409, { message: 'name in use' });
        if (!existsSync(imagePath(body.Image))) return send(404, { message: `No such image: ${body.Image}` });
        const b: Box = {
          id: randomBytes(32).toString('hex'),
          name,
          spec: body,
          sockets: new Set(),
          running: false,
          exit: 0,
          log: [],
          tails: new Set(),
          restarts: 0,
          stopped: true,
        };
        boxes.set(name, b);
        return send(201, { Id: b.id });
      }
      const image = /^\/images\/(.+?)(\/json)?$/.exec(path);
      if (image) {
        const p = imagePath(decodeURIComponent(image[1]!));
        if (!existsSync(p)) return send(404, { message: 'No such image' });
        if (req.method === 'DELETE') {
          rmSync(p, { recursive: true, force: true });
          return send(200, []);
        }
        return send(200, { Size: 1234567 });
      }
      if (path.startsWith('/networks') || path.startsWith('/volumes'))
        return send(req.method === 'DELETE' ? 204 : 200, {});
      const m = /^\/containers\/([^/]+)(?:\/(\w+))?$/.exec(path),
        b = m && find(decodeURIComponent(m[1]!));
      if (!m || !b) return send(404, { message: 'No such container' });
      if (req.method === 'DELETE') {
        boxes.delete(b.name);
        await stop(b);
        b.tails.forEach((t) => t.end());
        return send(204);
      }
      switch (m[2]) {
        case 'json':
          return send(200, {
            Id: b.id,
            Name: `/${b.name}`,
            RestartCount: b.restarts,
            State: { Running: b.running, Restarting: false, ExitCode: b.exit, OOMKilled: false },
            Config: { Env: b.spec.Env, Labels: b.spec.Labels },
            HostConfig: { PortBindings: b.spec.HostConfig.PortBindings },
            NetworkSettings: { Networks: {} },
          });
        case 'start':
          await start(b);
          return send(204);
        case 'stop':
          await stop(b);
          return send(204);
        case 'restart':
          await stop(b);
          await start(b);
          return send(204);
        case 'stats':
          return send(200, {
            cpu_stats: { cpu_usage: { total_usage: process.hrtime()[1] } },
            memory_stats: { usage: 50_000_000, stats: {} },
            networks: { eth0: { rx_bytes: 1000, tx_bytes: 2000 } },
          });
        case 'logs':
          res.writeHead(200);
          b.log.slice(-Number(url.searchParams.get('tail') ?? 1e9)).forEach((l) => res.write(frame({ ...l, m: l.m })));
          if (url.searchParams.get('follow')) {
            b.tails.add(res);
            res.on('close', () => b.tails.delete(res));
          } else res.end();
          return;
      }
      send(404, { message: 'unsupported' });
    } catch (e) {
      send(500, { message: (e as Error).message });
    }
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    env: {
      DOCKER_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      DOCKER_BIN: JSON.stringify([process.execPath, join(import.meta.dirname, 'process-docker-cli.mjs'), images]),
      ADVERTISE_ADDRESS: '127.0.0.1',
      HEALTH_VIA: 'published',
    },
    crash: (name: string) => {
      boxes.get(name)?.child?.kill();
    },
    running: () => [...boxes.values()].filter((b) => b.running).map((b) => b.name),
    stop: async () => {
      const all = [...boxes.values()];
      boxes.clear();
      await Promise.all(all.map(stop));
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
