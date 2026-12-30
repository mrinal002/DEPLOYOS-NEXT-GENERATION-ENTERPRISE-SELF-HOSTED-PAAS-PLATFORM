export type RouteInput = {
  hostname: string;
  targetId: string;
  isPlatform: boolean;
  healthPath: string | null;
  servers: string[];
};
/** Pure translation of live containers into Traefik dynamic configuration. */
export function buildTraefikConfig(routes: RouteInput[], o: { https: boolean; certResolver?: string }) {
  const routers: Record<string, object> = {},
    services: Record<string, object> = {};
  for (const r of routes) {
    if (!r.servers.length || !/^[a-z0-9.-]+$/.test(r.hostname)) continue;
    const name = r.hostname.replace(/\./g, '-'),
      service = `target-${r.targetId}`;
    services[service] = {
      loadBalancer: {
        servers: r.servers.map((url) => ({ url })),
        passHostHeader: true,
        ...(r.healthPath && r.servers.length > 1
          ? { healthCheck: { path: r.healthPath, interval: '10s', timeout: '3s' } }
          : {}),
      },
    };
    routers[name] = {
      rule: `Host(\`${r.hostname}\`)`,
      service,
      entryPoints: [o.https ? 'websecure' : 'web'],
      ...(o.https ? { tls: o.certResolver ? { certResolver: o.certResolver } : {} } : {}),
    };
  }
  return Object.keys(routers).length ? { http: { routers, services } } : {};
}
