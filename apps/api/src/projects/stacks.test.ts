import { expect, it } from 'vitest';
import { checkImage, inStartOrder, useAddresses } from './stacks.js';

it('only takes images from allowed registries', () => {
  const ok = (i: string) => checkImage(i, ['ghcr.io']) === null;
  const digest = `@sha256:${'a'.repeat(64)}`;
  for (const i of ['redis', 'redis:7.4', `postgres:17-alpine${digest}`, 'a/b_c/d-e:1', 'ghcr.io/a/b:1'])
    expect(ok(i), i).toBe(true);
  for (const i of [
    '',
    '-v',
    'localhost/x',
    'localhost:5000/x',
    '127.0.0.1:5000/deployos/x',
    '10.0.0.1/x',
    'evil.example/x',
    'registry:5000/x',
    'a b',
    'redis --privileged',
    'Redis',
  ])
    expect(ok(i), i).toBe(false);
});
it('puts real addresses in place of examples', () => {
  const at = [
    { example: 'site.com', hostname: 'shop.apps.test' },
    { example: 'admin.site.com', hostname: 'admin-shop.apps.test' },
    { example: 'localhost:8080', hostname: 'shop.apps.test' },
  ];
  const use = (v: string) => useAddresses(v, at, 'http');
  expect(use('https://admin.site.com/x')).toBe('http://admin-shop.apps.test/x');
  expect(use('site.com;admin.site.com;api')).toBe('shop.apps.test;admin-shop.apps.test;api');
  expect(use('http://localhost:8080')).toBe('http://shop.apps.test');
  for (const same of ['me@site.com', 'http://localhost:80801', 'mysite.com', 'site.com.au'])
    expect(use(same)).toBe(same);
});
it('orders services by what they need and survives a cycle', () => {
  const s = (name: string, ...dependsOn: string[]) => ({ name, dependsOn });
  expect(inStartOrder([s('web', 'api'), s('api', 'db'), s('db')]).map((x) => x.name)).toEqual(['db', 'api', 'web']);
  expect(inStartOrder([s('a', 'b'), s('b', 'a')])).toHaveLength(2);
});
