import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
type Dynamic = {
  http?: {
    routers: Record<string, { rule: string; service: string }>;
    services: Record<string, { loadBalancer: { servers: { url: string }[] } }>;
  };
};
/** Routes by Host using the same configuration Traefik polls. It checks the routing data, not Traefik itself. */
export async function startEdge(api: string, token: string) {
  let table = new Map<string, string[]>(),
    turn = 0;
  const refresh = async () => {
    try {
      const c = (await (
        await fetch(`${api}/internal/traefik`, { headers: { 'x-internal-token': token } })
      ).json()) as Dynamic;
      table = new Map(
        Object.values(c.http?.routers ?? {}).map((r) => [
          /`(.+)`/.exec(r.rule)![1]!,
          c.http!.services[r.service]!.loadBalancer.servers.map((s) => s.url),
        ]),
      );
    } catch {
      /* keep the last table, as Traefik does */
    }
  };
  const timer = setInterval(refresh, 100);
  const server = createServer((q, s) => {
    const t = table.get((q.headers.host ?? '').split(':')[0]!);
    if (!t?.length) return void s.writeHead(404).end('no route');
    const r = request(
      new URL(q.url!, t[turn++ % t.length]),
      { method: q.method, headers: q.headers, agent: false },
      (u) => {
        s.writeHead(u.statusCode!, u.headers);
        u.pipe(s);
      },
    );
    r.on('error', (e) => {
      if (!s.headersSent) s.writeHead(502);
      s.end(e.message);
    });
    q.pipe(r);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as AddressInfo).port;
  const get = (host: string, path = '/') =>
    new Promise<{ status: number; body: string }>((ok, fail) =>
      request({ host: '127.0.0.1', port, path, headers: { host }, agent: false }, (r) => {
        let b = '';
        r.on('data', (d) => (b += d))
          .on('end', () => ok({ status: r.statusCode!, body: b }))
          .on('close', () => fail(new Error('The response was cut off')));
      })
        .setTimeout(10000, () => fail(new Error(`No answer from ${host} in 10 seconds`)))
        .on('error', fail)
        .end(),
    );
  return {
    get,
    stop: () => {
      clearInterval(timer);
      server.closeAllConnections();
      return new Promise((r) => server.close(r));
    },
  };
}
