import { AdminList, type Out } from '@deployos/contracts';
import { notFound } from '../core/http.js';

export type ListQuery = Out<typeof AdminList>;
/** Newest first, with the ID as cursor. */
export const paging = (q: ListQuery) => ({
  orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
  take: q.limit + 1,
  ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
});
export const paged = <T extends { id: string }>(q: ListQuery, rows: T[]) => ({
  items: rows.slice(0, q.limit),
  nextCursor: rows.length > q.limit ? rows[q.limit - 1]!.id : null,
});
export const has = (q: string | undefined) => (q ? { contains: q, mode: 'insensitive' as const } : undefined);
export const found = <T>(row: T | null, what: string): T => {
  if (!row) throw notFound(what);
  return row;
};
/** Path IDs that are not UUIDs would make PostgreSQL fail, so they are treated as unknown. */
export const uuid = (id: string, what: string) => {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound(what);
  return id;
};
