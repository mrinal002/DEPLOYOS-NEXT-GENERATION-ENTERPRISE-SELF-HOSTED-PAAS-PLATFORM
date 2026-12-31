import { expect, it } from 'vitest';
import { ago, bytes, device, duration, label, many } from './format';
it('formats values for people', () => {
  const now = Date.parse('2026-01-02T00:00:00Z');
  expect(ago('2026-01-01T23:59:50Z', now)).toBe('just now');
  expect(ago('2026-01-01T23:59:00Z', now)).toBe('1 minute ago');
  expect(ago('2026-01-01T00:00:00Z', now)).toBe('1 day ago');
  expect(duration(65000)).toBe('1m 5s');
  expect(duration(null)).toBe('–');
  expect(bytes(1536)).toBe('1.5 KB');
  expect(label('HEALTH_CHECKING')).toBe('Health checking');
  expect(device('Mozilla/5.0 (Windows NT 10.0) Chrome/156.0 Safari/537.36')).toBe('Chrome on Windows');
  expect(many(1, 'project')).toBe('1 project');
  expect(many(0, 'repository', 'repositories')).toBe('0 repositories');
  expect(device('curl/8.0')).toBe('curl/8.0');
});
