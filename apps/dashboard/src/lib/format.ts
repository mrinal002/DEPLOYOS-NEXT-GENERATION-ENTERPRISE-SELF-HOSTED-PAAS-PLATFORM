export function ago(d: string | Date | null | undefined, now = Date.now()) {
  if (!d) return 'never';
  const s = Math.max(0, Math.round((now - new Date(d).getTime()) / 1000));
  if (s < 45) return 'just now';
  for (const [unit, n] of [
    ['minute', 60],
    ['hour', 3600],
    ['day', 86400],
    ['month', 2592000],
    ['year', 31536000],
  ] as const) {
    const next = { minute: 3600, hour: 86400, day: 2592000, month: 31536000, year: Infinity }[unit];
    if (s < next) {
      const v = Math.max(1, Math.round(s / n));
      return `${v} ${unit}${v === 1 ? '' : 's'} ago`;
    }
  }
  return '';
}
export function duration(ms: number | null | undefined) {
  if (ms == null || !Number.isFinite(ms)) return '–';
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60
    ? `${s}s`
    : s < 3600
      ? `${Math.floor(s / 60)}m ${s % 60}s`
      : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
export function bytes(n: number | null | undefined) {
  if (n == null) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < 4) {
    n /= 1024;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}
/** "1 project", "2 projects". Words with another plural pass it. */
export const many = (n: number, one: string, more = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : more}`;
export const mb = (n: number) => bytes(n * 1048576);
export const sha = (s: string | null | undefined) => s?.slice(0, 7) ?? '';
export const date = (d: string | Date) =>
  new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const label = (s: string) => {
  const t = s.toLowerCase().replace(/_/g, ' ');
  return t[0]!.toUpperCase() + t.slice(1);
};
export const engine = (e: string) => ({ postgres: 'PostgreSQL', mysql: 'MySQL', redis: 'Redis' })[e] ?? e;
/** "Chrome on Windows" from a User-Agent header. */
export function device(ua: string | null | undefined) {
  if (!ua) return 'Unknown device';
  const find = (list: [RegExp, string][]) => list.find(([r]) => r.test(ua))?.[1];
  const browser = find([
    [/Edg/, 'Edge'],
    [/OPR/, 'Opera'],
    [/Firefox/, 'Firefox'],
    [/Chrome/, 'Chrome'],
    [/Safari/, 'Safari'],
  ]);
  const os = find([
    [/Windows/, 'Windows'],
    [/Android/, 'Android'],
    [/iPhone|iPad/, 'iOS'],
    [/Mac OS/, 'macOS'],
    [/Linux/, 'Linux'],
  ]);
  return browser ? (os ? `${browser} on ${os}` : browser) : ua.slice(0, 40);
}
