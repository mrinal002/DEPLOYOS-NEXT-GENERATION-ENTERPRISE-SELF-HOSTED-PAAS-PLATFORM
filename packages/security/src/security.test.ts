import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  SecretBox,
  assertPublicHttps,
  createRedactor,
  hashPassword,
  isPrivateAddress,
  normalizeRepositoryUrl,
  parseDotenv,
  slugify,
  toDotenv,
  verifyGithubSignature,
  verifyPassword,
} from './index';

const key = (v: string) => `${v}:${randomBytes(32).toString('base64')}`;
describe('SecretBox', () => {
  it('round-trips, binds context, detects tampering and supports key rotation', () => {
    const k1 = key('v1');
    const boxed = new SecretBox(k1).encrypt('s3cret ✓', 'var:1');
    const rotated = new SecretBox(`${k1},${key('v2')}`);
    expect(rotated.decrypt(boxed, 'var:1')).toBe('s3cret ✓');
    expect(rotated.encrypt('x', 'a').startsWith('v2.')).toBe(true);
    expect(() => rotated.decrypt(boxed, 'var:2')).toThrow();
    expect(() => rotated.decrypt(boxed.slice(0, -3) + 'AAA', 'var:1')).toThrow();
    expect(() => new SecretBox('v1:short')).toThrow();
  });
});
it('hashes passwords', async () => {
  const h = await hashPassword('correct horse battery');
  expect(await verifyPassword('correct horse battery', h)).toBe(true);
  expect(await verifyPassword('wrong', h)).toBe(false);
  expect(await verifyPassword('wrong', null)).toBe(false);
});
it('verifies webhook signatures', () => {
  const body = Buffer.from('{"a":1}');
  const good = `sha256=${createHmac('sha256', 'k').update(body).digest('hex')}`;
  expect(verifyGithubSignature('k', body, good)).toBe(true);
  expect(verifyGithubSignature('k', Buffer.from('{"a":2}'), good)).toBe(false);
  expect(verifyGithubSignature('k', body, undefined)).toBe(false);
});
describe('SSRF protection', () => {
  it.each([
    '127.0.0.1',
    '10.1.1.1',
    '169.254.169.254',
    '192.168.0.1',
    '172.17.0.1',
    '::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '100.64.0.1',
    'nonsense',
  ])('blocks %s', (ip) => expect(isPrivateAddress(ip)).toBe(true));
  it.each(['8.8.8.8', '140.82.112.3', '2606:4700::1111'])('allows %s', (ip) =>
    expect(isPrivateAddress(ip)).toBe(false),
  );
  it.each([
    'http://github.com/a/b',
    'https://u:p@github.com/a/b',
    'https://169.254.169.254/a/b',
    'https://github.com.evil.io/a/b',
    'file:///etc/passwd',
    'https://github.com/a',
    'git@github.com:a/b',
    'https://github.com:8443/a/b',
    'ext::sh -c id',
  ])('rejects repository %s', (u) => expect(() => normalizeRepositoryUrl(u)).toThrow());
  it.each(['a/b', 'https://github.com/a/b', 'https://github.com/a/b.git', 'https://github.com/a/b/'])(
    'normalises %s',
    (u) => expect(normalizeRepositoryUrl(u).cloneUrl).toBe('https://github.com/a/b.git'),
  );
  it('refuses private webhook targets', async () => {
    await expect(assertPublicHttps('https://127.0.0.1/x')).rejects.toThrow('not allowed');
    await expect(assertPublicHttps('https://[::1]/x')).rejects.toThrow('not allowed');
    await expect(assertPublicHttps('http://example.com')).rejects.toThrow('https');
  });
});
it('redacts secrets, tokens and URL passwords', () => {
  const r = createRedactor(['hunter2222', 'abc', 'line-one\nline-two']);
  expect(r('pw=hunter2222 abc line-two')).toBe('pw=•••••• abc ••••••');
  expect(r('postgres://u:pass@h/db ghp_' + 'a'.repeat(36))).toBe('postgres://u:••••••@h/db ••••••');
});
it('round-trips dotenv', () => {
  const vars = [
    { key: 'A', value: 'x "q" $y\nz\\' },
    { key: 'B', value: '' },
  ];
  expect(parseDotenv(toDotenv(vars))).toEqual(vars);
  expect(parseDotenv("# c\nexport X=1 # note\nY='a#b'\nZ=a#b\nE=\nF=2")).toEqual([
    { key: 'X', value: '1' },
    { key: 'Y', value: 'a#b' },
    { key: 'Z', value: 'a#b' },
    { key: 'E', value: '' },
    { key: 'F', value: '2' },
  ]);
});
it('slugifies', () => {
  expect(slugify('Héllo  World!')).toBe('hello-world');
  expect(slugify('!!!')).toBe('app');
});
