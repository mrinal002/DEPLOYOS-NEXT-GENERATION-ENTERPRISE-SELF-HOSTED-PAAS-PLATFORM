import { z } from 'zod';

/** What a Compose service needs beyond the settings every DeployOS service has. */
export const ServiceStack = z.object({
  /** The Compose name, and a second network name, so other services find it exactly as the repository expects. */
  name: z.string(),
  /** A published image to run instead of building the repository. */
  image: z.string().nullable().default(null),
  target: z.string().nullable().default(null),
  buildArgs: z.record(z.string(), z.string()).default({}),
  entrypoint: z.array(z.string()).nullable().default(null),
  command: z.array(z.string()).nullable().default(null),
  /** Docker's own form: ["CMD", …] or ["CMD-SHELL", …]. */
  healthCommand: z.array(z.string()).nullable().default(null),
  /** Files or folders of the repository placed in the image, because servers do not keep a checkout to mount. */
  files: z.array(z.object({ source: z.string(), target: z.string() })).default([]),
  /** Slugs of services that must be live before this one starts for the first time. */
  dependsOn: z.array(z.string()).default([]),
  /** A background worker. It only has to keep running, since nothing connects to it. */
  portless: z.boolean().default(false),
  /** Runs once and stops, such as a database migration. Services that need it start when it has succeeded. */
  once: z.boolean().default(false),
  /** Volumes of other services in this project that this one also uses. */
  shared: z.array(z.object({ name: z.string(), path: z.string() })).default([]),
});
export type ServiceStack = z.infer<typeof ServiceStack>;

export const StackVariable = z.object({
  key: z.string(),
  value: z.string(),
  /** Creates a random value when the project is created. The value never passes through the browser. */
  generate: z.object({ format: z.enum(['hex', 'base64']), bytes: z.number().int().min(16).max(64) }).nullable(),
  required: z.boolean(),
  secret: z.boolean(),
});
export type StackVariable = z.infer<typeof StackVariable>;

/** Strings in `environment`, `buildArgs`, `image`, commands and `healthCommand` still contain ${VARIABLES}. */
export const StackService = ServiceStack.extend({
  rootDirectory: z.string(),
  dockerfilePath: z.string().nullable(),
  port: z.number().int().nullable(),
  isPublic: z.boolean(),
  cpu: z.number(),
  memoryMb: z.number().int(),
  environment: z.record(z.string(), z.string()),
  volumes: z.array(z.object({ name: z.string(), path: z.string() })),
  /** The image the repository's authors publish for a service that is otherwise built. Nothing has to be built then. */
  published: z.string().nullable().default(null),
  workspace: z.string().nullable().default(null),
});
export type StackService = z.infer<typeof StackService>;

export const StackReport = z.object({
  files: z.array(z.string()),
  services: z.array(StackService),
  variables: z.array(StackVariable),
  /** Example addresses in the repository's settings, such as "admin.example.com". Each becomes a real one of `service`. */
  hosts: z.array(z.object({ example: z.string(), service: z.string() })),
  warnings: z.array(z.string()),
  /** What the user has to agree to first, because the project would run in a less protected way than its authors meant. */
  confirm: z.array(z.string()).default([]),
});
export type StackReport = z.infer<typeof StackReport>;

const SECRET = /(SECRET|PASSWORD|PASSWD|PASSPHRASE|TOKEN|PRIVATE|CREDENTIAL|(^|_)(PASS|KEY|SALT)(_|$))/i;
const NOT_SECRET = /(_ID|_PATH|_FILE|_MINUTES|_SECONDS|_HOURS|_DAYS|_TTL|_LENGTH|_ALGORITHM|_URL)$|PUBLIC/i;
export const looksSecret = (key: string) => SECRET.test(key) && !NOT_SECRET.test(key);

/** Stands for a variable of the service. Keeps secrets in commands and build arguments out of the stored settings. */
export const variableRef = (key: string) => `\${{var.${key}}}`;
export const fillRefs = (text: string, values: Record<string, string>) =>
  text.replace(/\$\{\{var\.([A-Za-z0-9_]+)\}\}/g, (_m, k: string) => values[k] ?? '');
export const fillStack = (s: ServiceStack, values: Record<string, string>): ServiceStack => {
  const all = (v: string[] | null) => v && v.map((x) => fillRefs(x, values));
  return {
    ...s,
    entrypoint: all(s.entrypoint),
    command: all(s.command),
    healthCommand: all(s.healthCommand),
    buildArgs: Object.fromEntries(Object.entries(s.buildArgs).map(([k, v]) => [k, fillRefs(v, values)])),
  };
};

/** Replaced on the server with the project network's address range, which is only known there. */
export const NETWORK_SUBNET = '${{network.SUBNET}}';

/**
 * Compose's variable syntax: $NAME, ${NAME}, ${NAME:-default}, ${NAME-default}, ${NAME:?message}, ${NAME:+other}, and $$
 * for a dollar sign. `lookup` receives how the variable is used, so the same walk also lists variables.
 */
export function interpolate(
  text: string,
  lookup: (name: string, use: { fallback: boolean; required: boolean }) => string | undefined,
): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '$') {
      out += text[i];
      continue;
    }
    if (text[i + 1] === '$') {
      out += '$';
      i++;
      continue;
    }
    const plain = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i + 1));
    if (plain) {
      out += lookup(plain[0], { fallback: false, required: false }) ?? '';
      i += plain[0].length;
      continue;
    }
    const open = /^\{([A-Za-z_][A-Za-z0-9_]*)(:?[-?+])?/.exec(text.slice(i + 1));
    if (!open) {
      out += '$';
      continue;
    }
    const from = i + 1 + open[0].length;
    let depth = 1,
      end = from;
    for (; end < text.length; end++) {
      if (text.startsWith('${', end)) depth++;
      else if (text[end] === '}' && --depth === 0) break;
    }
    if (end >= text.length) {
      out += '$';
      continue;
    }
    const op = open[2] ?? '',
      rest = text.slice(from, end),
      kind = op.at(-1);
    const value = lookup(open[1]!, { fallback: kind === '-' || kind === '+', required: kind === '?' });
    const set = op.startsWith(':') ? !!value : value !== undefined;
    if (kind === '-') out += set ? value : interpolate(rest, lookup);
    else if (kind === '+') out += set ? interpolate(rest, lookup) : '';
    else out += value ?? '';
    i = end;
  }
  return out;
}
