import { networkInterfaces, hostname } from 'node:os';
import { z } from 'zod';
const n = (d: number) => z.coerce.number().default(d);
export const config = z
  .object({
    CONTROL_PLANE_URL: z.url().transform((v) => v.replace(/\/$/, '')),
    AGENT_TOKEN: z.string().optional(),
    AGENT_NAME: z.string().default(hostname()),
    AGENT_ROLES: z
      .string()
      .default('build,runtime')
      .transform((v) => v.split(',').map((s) => s.trim()) as ('build' | 'runtime')[]),
    DATA_DIR: z.string().default('/var/lib/deployos'),
    DOCKER_API: z.string().default('/var/run/docker.sock'),
    /** A path, or a JSON array when the client needs leading arguments. */
    DOCKER_BIN: z
      .string()
      .default('docker')
      .transform((v) => (v.startsWith('[') ? (JSON.parse(v) as string[]) : [v])),
    ADVERTISE_ADDRESS: z.string().default('172.17.0.1'),
    BIND_ADDRESS: z.string().optional(),
    PORT_RANGE: z
      .string()
      .regex(/^\d+-\d+$/)
      .default('20000-29999'),
    HEALTH_VIA: z.enum(['container', 'published']).default('container'),
    HEALTH_PORT: n(4100),
    BUILD_SLOTS: n(2),
    RUNTIME_SLOTS: n(8),
    BUILD_CPUS: n(2),
    BUILD_MEMORY_MB: n(4096),
    BUILD_CACHE_GB: n(20),
    MAX_REPO_MB: n(1024),
    MAX_IMAGE_MB: n(10240),
    HEARTBEAT_MS: n(10000),
    GIT_ALLOW_HTTP: z.enum(['true', 'false']).default('false'),
    HELPER_IMAGE: z.string().default('alpine:3.22'),
  })
  .transform((c) => ({ ...c, BIND_ADDRESS: c.BIND_ADDRESS ?? c.ADVERTISE_ADDRESS }))
  .parse(process.env);
export const VERSION = '0.1.0';
export const localAddresses = () =>
  Object.values(networkInterfaces())
    .flatMap((i) => i ?? [])
    .map((i) => i.address);
