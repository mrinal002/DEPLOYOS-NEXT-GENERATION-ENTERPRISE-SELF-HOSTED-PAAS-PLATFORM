import { DEFAULT_GIT_HOSTS } from '@deployos/security';
import { z } from 'zod';

/** Docker Hub is always allowed. */
const DEFAULT_IMAGE_REGISTRIES = [
  'docker.io',
  'ghcr.io',
  'quay.io',
  'gcr.io',
  'mcr.microsoft.com',
  'public.ecr.aws',
  'registry.gitlab.com',
  'registry.k8s.io',
  'docker.elastic.co',
  'docker.n8n.io',
  'docker.redpanda.com',
  'cr.weaviate.io',
  'lscr.io',
];
const optional = z
  .string()
  .optional()
  .transform((v) => v?.trim() || undefined);
const list = z
  .string()
  .default('')
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
const bool = (d: boolean) =>
  z
    .enum(['true', 'false', ''])
    .optional()
    .transform((v) => (v ? v === 'true' : d));
const Env = z.object({
  NODE_ENV: z.string().default('production'),
  PORT: z.coerce.number().default(4000),
  PROCESS_ROLES: z
    .string()
    .default('api,worker')
    .transform((v) => v.split(',')),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  PUBLIC_URL: z.url().transform((v) => v.replace(/\/$/, '')),
  JWT_SECRET: z.string().min(32),
  ENCRYPTION_KEYS: z.string().min(40),
  INTERNAL_TOKEN: z.string().min(32),
  SETUP_TOKEN: optional,
  ALLOW_REGISTRATION: bool(true),
  TRUST_PROXY: z.coerce.number().default(1),
  PLATFORM_DOMAIN: z
    .string()
    .min(1)
    .transform((v) => v.toLowerCase()),
  APP_SCHEME: z.enum(['http', 'https']).default('https'),
  APP_PORT: optional,
  CERT_RESOLVER: optional,
  EDGE_TLS_ADDRESS: z.string().default('traefik:443'),
  PUBLIC_IP: optional,
  DNS_SERVERS: list,
  IMAGE_REGISTRIES: list.transform((v) => (v.length ? v : DEFAULT_IMAGE_REGISTRIES)),
  GIT_ALLOWED_HOSTS: list.transform((v) => (v.length ? v : DEFAULT_GIT_HOSTS)),
  REGISTRY_URL: optional,
  SMTP_URL: optional,
  SMTP_FROM: z.string().default('DeployOS <no-reply@localhost>'),
  GITHUB_APP_ID: optional,
  GITHUB_APP_SLUG: optional,
  GITHUB_CLIENT_ID: optional,
  GITHUB_CLIENT_SECRET: optional,
  GITHUB_WEBHOOK_SECRET: optional,
  GITHUB_PRIVATE_KEY: optional.transform((v) =>
    v?.includes('BEGIN') ? v.replace(/\\n/g, '\n') : v && Buffer.from(v, 'base64').toString('utf8'),
  ),
  GITHUB_WEB_URL: z.string().default('https://github.com'),
  GITHUB_API_URL: z.string().default('https://api.github.com'),
  S3_ENDPOINT: optional,
  S3_PUBLIC_ENDPOINT: optional,
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: optional,
  S3_ACCESS_KEY: optional,
  S3_SECRET_KEY: optional,
  BUILD_TIMEOUT_SECONDS: z.coerce.number().default(1800),
  DRAIN_SECONDS: z.coerce.number().default(10),
  LEASE_SECONDS: z.coerce.number().default(60),
  OFFLINE_AFTER_SECONDS: z.coerce.number().default(45),
  RECONCILE_MS: z.coerce.number().default(5000),
  LOG_RETENTION_DAYS: z.coerce.number().default(14),
  METRIC_RETENTION_DAYS: z.coerce.number().default(14),
  IMAGES_TO_KEEP: z.coerce.number().default(5),
});
type EnvShape = z.infer<typeof Env>;
// The class takes its fields from the schema, so each setting is declared once.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unsafe-declaration-merging
export interface Config extends EnvShape {}
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class Config {
  constructor() {
    const parsed = Env.safeParse(process.env);
    if (!parsed.success) throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
    Object.assign(this, parsed.data);
  }
  get secureCookies() {
    return this.PUBLIC_URL.startsWith('https://');
  }
  get githubReady() {
    return !!(
      this.GITHUB_APP_ID &&
      this.GITHUB_PRIVATE_KEY &&
      this.GITHUB_APP_SLUG &&
      this.GITHUB_CLIENT_ID &&
      this.GITHUB_CLIENT_SECRET &&
      this.GITHUB_WEBHOOK_SECRET
    );
  }
  appUrl(hostname: string) {
    return `${this.APP_SCHEME}://${hostname}${this.APP_PORT ? `:${this.APP_PORT}` : ''}`;
  }
}
