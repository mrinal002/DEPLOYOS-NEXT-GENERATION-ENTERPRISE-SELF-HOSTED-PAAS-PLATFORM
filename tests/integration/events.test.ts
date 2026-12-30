import { PrismaClient } from '@deployos/database';
import { DEAD_STREAM, EventConsumer, emit, relayOutbox, replay } from '@deployos/events';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase, sleep, until } from '../harness/stack';

const clients: Redis[] = [];
const open = () => {
  const r = new Redis(url, { maxRetriesPerRequest: null });
  r.on('error', () => {});
  clients.push(r);
  return r;
};
let url: string, db: PrismaClient, drop: () => Promise<void>;
beforeAll(async () => {
  url = `${process.env.TEST_REDIS_URL}/0`;
  const d = await createDatabase();
  drop = d.drop;
  db = new PrismaClient({ datasourceUrl: d.url });
});
afterAll(async () => {
  clients.forEach((c) => c.disconnect());
  await db?.$disconnect();
  await drop?.();
});
const consumer = (group: string, handler: ConstructorParameters<typeof EventConsumer>[0]['handler']) =>
  new EventConsumer({
    db,
    redis: open(),
    group,
    consumer: randomUUID(),
    handler,
    onError: () => {},
    retryIdleMs: 50,
    blockMs: 100,
  });

it('publishes only committed events and handles each one once', async () => {
  const redis = open(),
    seen: string[] = [],
    userId = randomUUID();
  await expect(
    db.$transaction(async (tx) => {
      await emit(tx, 'user.created', { userId: randomUUID() });
      throw new Error('rolled back');
    }),
  ).rejects.toThrow();
  await emit(db, 'user.created', { userId });
  const relayed = await Promise.all([relayOutbox(db, redis), relayOutbox(db, redis)]);
  expect(relayed.reduce((a, b) => a + b)).toBe(1);
  const c = consumer('once', async (e) => {
    seen.push((e.payload as { userId: string }).userId);
  });
  await c.start();
  await until('delivery', async () => seen.length === 1);
  await replay(db, {});
  await relayOutbox(db, redis); // the same event arrives a second time
  await sleep(500);
  await c.stop();
  expect(seen).toEqual([userId]);
});
it('retries failures, then moves the event to the dead-letter queue', async () => {
  const redis = open();
  let tries = 0;
  const c = consumer('broken', async () => {
    tries++;
    throw new Error('boom');
  });
  await emit(db, 'user.created', { userId: randomUUID() });
  await relayOutbox(db, redis);
  await c.start();
  const dead = await until('dead letter', () => db.deadLetterEvent.findFirst({ where: { consumer: 'broken' } }));
  await c.stop();
  expect(dead.error).toBe('boom');
  expect(tries).toBeGreaterThanOrEqual(5);
  expect(await redis.xlen(DEAD_STREAM)).toBeGreaterThan(0);
  expect(await db.processedEvent.count({ where: { consumer: 'broken' } })).toBe(0);
});
it('keeps events while Redis is down', async () => {
  const dead = new Redis('redis://127.0.0.1:1', { maxRetriesPerRequest: 0, retryStrategy: null, lazyConnect: true });
  dead.on('error', () => {});
  await emit(db, 'user.created', { userId: randomUUID() });
  await expect(relayOutbox(db, dead)).rejects.toThrow();
  expect(await db.outboxEvent.count({ where: { publishedAt: null } })).toBe(1);
  expect(await relayOutbox(db, open())).toBe(1);
});
