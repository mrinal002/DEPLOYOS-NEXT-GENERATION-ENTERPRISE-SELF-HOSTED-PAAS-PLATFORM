import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

export const sha256 = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export function safeEqual(a: string, b: string) {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}

const SCRYPT = { N: 32768, r: 8, p: 3, maxmem: 128 * 1024 * 1024 };
const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((ok, fail) =>
    scrypt(password.normalize('NFKC'), salt, 32, SCRYPT, (e, k) => (e ? fail(e) : ok(k))),
  );
export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await derive(password, salt)).toString('base64')}`;
}
const DUMMY = `scrypt$${Buffer.alloc(16).toString('base64')}$${Buffer.alloc(32).toString('base64')}`;
/** Does the same work when no hash exists, so response time does not reveal which accounts exist. */
export async function verifyPassword(password: string, stored: string | null | undefined) {
  const [, salt, hash] = (stored ?? DUMMY).split('$');
  const key = await derive(password, Buffer.from(salt!, 'base64'));
  return timingSafeEqual(key, Buffer.from(hash!, 'base64')) && !!stored;
}

/**
 * Envelope encryption: each value gets its own data key, wrapped by a versioned master key.
 * `context` is authenticated, so a ciphertext copied to another row fails to decrypt.
 * Keys: "v1:<base64 32 bytes>,v2:<...>"; the last one encrypts, all of them decrypt.
 */
export class SecretBox {
  private keys = new Map<string, Buffer>();
  private current = '';
  constructor(spec: string) {
    for (const part of spec
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)) {
      const i = part.indexOf(':');
      const key = Buffer.from(part.slice(i + 1), 'base64');
      if (i < 1 || key.length !== 32) throw new Error('ENCRYPTION_KEYS must look like v1:<base64 of 32 bytes>');
      this.current = part.slice(0, i);
      this.keys.set(this.current, key);
    }
    if (!this.current) throw new Error('ENCRYPTION_KEYS is required');
  }
  get currentVersion() {
    return this.current;
  }
  encrypt(plain: string, context: string) {
    const dek = randomBytes(32);
    return [
      this.current,
      seal(this.keys.get(this.current)!, dek, context),
      seal(dek, Buffer.from(plain, 'utf8'), context),
    ].join('.');
  }
  decrypt(boxed: string, context: string) {
    const [version, wrapped, body] = boxed.split('.');
    const key = this.keys.get(version ?? '');
    if (!key || !wrapped || !body) throw new Error('Unknown encryption key version');
    return open(open(key, wrapped, context), body, context).toString('utf8');
  }
}
function seal(key: Buffer, data: Buffer, aad: string) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(aad));
  const out = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), out]).toString('base64url');
}
function open(key: Buffer, boxed: string, aad: string) {
  const b = Buffer.from(boxed, 'base64url');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12)).setAAD(Buffer.from(aad));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}

export function verifyGithubSignature(secret: string, body: Buffer, header: string | undefined) {
  if (!header?.startsWith('sha256=')) return false;
  return safeEqual(header, `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`);
}

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 127],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  blocked.addSubnet(net, bits, 'ipv6');
export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (mapped) return isPrivateAddress(mapped);
  const family = isIP(ip);
  return family === 0 || blocked.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

export class UnsafeUrlError extends Error {}
/** Resolves a user-supplied HTTPS URL and refuses anything that points at a private address. */
export async function assertPublicHttps(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError('Enter a valid URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new UnsafeUrlError('Use an https:// URL without credentials');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host)
    ? [{ address: host }]
    : await lookup(host, { all: true }).catch(() => {
        throw new UnsafeUrlError('This host could not be resolved');
      });
  if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address)))
    throw new UnsafeUrlError('This address is not allowed');
  return { url, addresses: addresses.map((a) => a.address) };
}

export const DEFAULT_GIT_HOSTS = ['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org'];
/** Only allow-listed git hosts are accepted, which rules out internal services and DNS rebinding. */
export function normalizeRepositoryUrl(raw: string, allowedHosts: string[] = DEFAULT_GIT_HOSTS) {
  let value = raw.trim();
  if (/^[\w-][\w.-]*\/[\w.-]+$/.test(value)) value = `https://github.com/${value}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UnsafeUrlError('Enter a repository URL such as https://github.com/owner/repo');
  }
  const insecureAllowed = allowedHosts.includes(`http://${url.host}`);
  if (url.protocol !== 'https:' && !insecureAllowed) throw new UnsafeUrlError('Repository URLs must use https://');
  if (url.username || url.password) throw new UnsafeUrlError('Remove the credentials from the repository URL');
  if (!insecureAllowed && !allowedHosts.includes(url.host))
    throw new UnsafeUrlError(`${url.host} is not an allowed git host`);
  const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/, '');
  if (!/^(\/[\w.-]+){2,6}$/.test(path) || path.split('/').some((s) => s === '..' || s === '.'))
    throw new UnsafeUrlError('The URL must point to a repository');
  return { cloneUrl: `${url.origin}${path}.git`, fullName: path.slice(1), host: url.host };
}

/** Replaces known secret values in log output. Short values are skipped because masking them would destroy the log. */
export function createRedactor(values: string[]) {
  const secrets = [
    ...new Set(values.flatMap((v) => [v, ...v.split(/\r?\n/)]).filter((v) => v.trim().length >= 6)),
  ].sort((a, b) => b.length - a.length);
  return (text: string) => {
    for (const s of secrets) if (text.includes(s)) text = text.split(s).join('••••••');
    return text
      .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})\b/g, '••••••')
      .replace(/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, '$1••••••@');
  };
}

export function parseDotenv(text: string) {
  const out: { key: string; value: string }[] = [];
  const re =
    /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\r\n]*))/gm;
  for (const m of text.replace(/\r\n/g, '\n').matchAll(re)) {
    const value =
      m[2] !== undefined
        ? m[2].replace(/\\([nrt"\\$])/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c)
        : (m[3] ?? m[4]!.replace(/(^|\s+)#.*$/, '').trim());
    out.push({ key: m[1]!, value });
  }
  return out;
}
export const toDotenv = (vars: { key: string; value: string }[]) =>
  vars
    .map(
      ({ key, value }) =>
        `${key}="${value
          .replace(/[\\"$]/g, '\\$&')
          .replace(/\n/g, '\\n')
          .replace(/\r/g, '\\r')}"`,
    )
    .join('\n') + '\n';
export const slugify = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '') || 'app';
