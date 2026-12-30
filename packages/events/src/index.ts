import { randomUUID } from 'node:crypto';
import {
  EVENT_SCHEMAS,
  EVENT_VERSION,
  type EventEnvelope,
  type EventPayload,
  type EventType,
} from '@deployos/contracts';
import type { OutboxEvent, PrismaClient, Tx } from '@deployos/database';
import type { Redis } from 'ioredis';

export const STREAM = 'deployos:events';
export const DEAD_STREAM = 'deployos:events:dead';
const MAX_DELIVERIES = 5;

/** Records an event in the caller's transaction, so state and event commit or roll back together. */
export async function emit<T extends EventType>(
  tx: Tx,
  type: T,
  payload: EventPayload<T>,
  correlationId: string = randomUUID(),
) {
  await tx.outboxEvent.create({
    data: { type, version: EVENT_VERSION, correlationId, payload: EVENT_SCHEMAS[type].parse(payload) },
  });
}
const toEnvelope = (e: OutboxEvent) =>
  ({
    id: e.id,
    type: e.type,
    version: e.version,
    correlationId: e.correlationId,
    occurredAt: e.occurredAt.toISOString(),
    payload: e.payload,
  }) as EventEnvelope;

/**
 * Publishes pending outbox rows. SKIP LOCKED lets several relays run at once. A crash between XADD and COMMIT
 * publishes twice, which consumers absorb by deduplicating on event ID.
 */
export async function relayOutbox(db: PrismaClient, redis: Redis, batch = 200) {
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<
      OutboxEvent[]
    >`SELECT * FROM "OutboxEvent" WHERE "publishedAt" IS NULL ORDER BY seq LIMIT ${batch} FOR UPDATE SKIP LOCKED`;
    if (!rows.length) return 0;
    const pipe = redis.pipeline();
    for (const r of rows) pipe.xadd(STREAM, 'MAXLEN', '~', 100000, '*', 'event', JSON.stringify(toEnvelope(r)));
    for (const [err] of (await pipe.exec()) ?? []) if (err) throw err;
    await tx.outboxEvent.updateMany({
      where: { seq: { in: rows.map((r) => r.seq) } },
      data: { publishedAt: new Date() },
    });
    return rows.length;
  });
}
/** Queues past events for publication again. Consumers that already handled them ignore the copies. */
export const replay = (db: PrismaClient, where: { ids?: string[]; since?: Date }) =>
  db.outboxEvent.updateMany({
    where: {
      publishedAt: { not: null },
      ...(where.ids ? { id: { in: where.ids } } : {}),
      ...(where.since ? { occurredAt: { gte: where.since } } : {}),
    },
    data: { publishedAt: null },
  });

export type Handler = (event: EventEnvelope, tx: Tx) => Promise<void>;
type StreamEntry = [string, string[]];

/** A consumer group member with deduplication, retry of abandoned messages, and a dead-letter queue. */
export class EventConsumer {
  private running = false;
  private loop?: Promise<void>;
  constructor(
    private o: {
      db: PrismaClient;
      redis: Redis;
      group: string;
      consumer: string;
      handler: Handler;
      onError: (e: unknown) => void;
      retryIdleMs?: number;
      blockMs?: number;
    },
  ) {}
  async start() {
    this.running = true;
    this.loop = this.run();
  }
  async stop() {
    this.running = false;
    await this.loop;
  }
  private async run() {
    const { redis, group, consumer } = this.o;
    let ready = false;
    while (this.running) {
      try {
        if (!ready) {
          await redis.xgroup('CREATE', STREAM, group, '0', 'MKSTREAM').catch((e: Error) => {
            if (!e.message.includes('BUSYGROUP')) throw e;
          });
          ready = true;
        }
        const claimed = (await redis.xautoclaim(
          STREAM,
          group,
          consumer,
          this.o.retryIdleMs ?? 15000,
          '0-0',
          'COUNT',
          50,
        )) as [string, StreamEntry[]];
        await this.process(claimed[1]);
        const fresh = (await redis.xreadgroup(
          'GROUP',
          group,
          consumer,
          'COUNT',
          50,
          'BLOCK',
          this.o.blockMs ?? 2000,
          'STREAMS',
          STREAM,
          '>',
        )) as [string, StreamEntry[]][] | null;
        await this.process(fresh?.[0]?.[1] ?? []);
      } catch (e) {
        ready = false;
        if (!this.running) return;
        this.o.onError(e);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
  private async process(entries: StreamEntry[]) {
    const { redis, group, db } = this.o;
    for (const [entryId, fields] of entries) {
      if (!fields) continue;
      const event = JSON.parse(fields[1]!) as EventEnvelope;
      try {
        await db.$transaction(async (tx) => {
          const { count } = await tx.processedEvent.createMany({
            data: [{ consumer: group, eventId: event.id }],
            skipDuplicates: true,
          });
          if (count) await this.o.handler(event, tx);
        });
        await redis.xack(STREAM, group, entryId);
      } catch (e) {
        this.o.onError(e);
        const pending = (await redis.xpending(STREAM, group, entryId, entryId, 1)) as [
          string,
          string,
          number,
          number,
        ][];
        if ((pending[0]?.[3] ?? 1) < MAX_DELIVERIES) continue; // stays pending; claimed again after retryIdleMs
        const error = String((e as Error)?.message ?? e).slice(0, 2000);
        await db.deadLetterEvent.upsert({
          where: { consumer_eventId: { consumer: group, eventId: event.id } },
          create: { consumer: group, eventId: event.id, error },
          update: { error, replayedAt: null },
        });
        await redis.xadd(
          DEAD_STREAM,
          'MAXLEN',
          '~',
          10000,
          '*',
          'group',
          group,
          'event',
          JSON.stringify(event),
          'error',
          error,
        );
        await redis.xack(STREAM, group, entryId);
      }
    }
  }
}
