import { createServer, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { PASSWORD, User, startStack, until, type Stack } from '../harness/stack';

let s: Stack;
const mails: { to: string; text: string }[] = [];
/** Enough of an SMTP server to receive messages. */
const smtp = createServer((c) => {
  let data = '',
    body = false,
    to = '',
    buffer = '';
  c.write('220 test\r\n');
  c.on('error', () => {});
  c.on('data', (d) => {
    buffer += d.toString();
    for (let i; (i = buffer.indexOf('\r\n')) >= 0;) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 2);
      if (body) {
        if (line === '.') {
          body = false;
          mails.push({ to, text: data.replace(/=\r\n/g, '').replace(/=3D/g, '=') });
          data = '';
          c.write('250 ok\r\n');
        } else data += `${line}\r\n`;
        continue;
      }
      if (/^RCPT/i.test(line)) to = /<(.+)>/.exec(line)![1]!;
      if (/^DATA/i.test(line)) {
        body = true;
        c.write('354 go\r\n');
      } else if (/^QUIT/i.test(line)) c.end('221 bye\r\n');
      else c.write('250 ok\r\n');
    }
  });
});
beforeAll(async () => {
  await new Promise<void>((ok) => smtp.listen(0, '127.0.0.1', ok));
  s = await startStack({ SMTP_URL: `smtp://127.0.0.1:${(smtp.address() as AddressInfo).port}?ignoreTLS=true` });
});
afterAll(async () => {
  await s?.stop();
  smtp.close();
});
const token = async (to: string, page: string) =>
  until(`the ${page} email`, async () => {
    const m = mails.find((x) => x.to === to && x.text.includes(page));
    return m && new RegExp(`${page}\\?token=(\\S+)`).exec(m.text)?.[1];
  });

it('verifies an address before sign-in, and resets a forgotten password once', async () => {
  const u = new User(s.base);
  await u.ok('POST', '/auth/register', { email: u.email, password: PASSWORD, name: 'Mail' });
  expect(await u.status('POST', '/auth/login', { email: u.email, password: PASSWORD })).toBe(403);
  await u.ok('POST', '/auth/verify-email', { token: await token(u.email, '/verify-email') });
  await u.ok('POST', '/auth/login', { email: u.email, password: PASSWORD });

  const other = new User(s.base, u.email);
  await other.ok('POST', '/auth/forgot-password', { email: u.email });
  const reset = await token(u.email, '/reset-password'),
    next = 'a different long password';
  await other.ok('POST', '/auth/reset-password', { token: reset, password: next });
  expect(await other.status('POST', '/auth/reset-password', { token: reset, password: next })).toBeGreaterThanOrEqual(
    400,
  );
  expect(await u.status('GET', '/auth/me')).toBe(401); // a reset signs out every session
  expect(await other.status('POST', '/auth/login', { email: u.email, password: PASSWORD })).toBe(401);
  await other.ok('POST', '/auth/login', { email: u.email, password: next });
});
