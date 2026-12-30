import type { LogKind } from '@deployos/database';
import { createRedactor } from '@deployos/security';
import { Injectable } from '@nestjs/common';
import { Db, RedisService } from '../core/infra.js';

export type LogLine = {
  kind: LogKind;
  serviceId: string;
  deploymentId: string;
  containerId?: string;
  stream: string;
  message: string;
  ts: string;
};
const redactTokens = createRedactor([]);
/** Stores and broadcasts log lines. Agents already mask known secret values; this masks token formats as a second layer. */
@Injectable()
export class Logs {
  constructor(
    private db: Db,
    private redis: RedisService,
  ) {}
  async write(lines: LogLine[]) {
    if (!lines.length) return;
    const rows = await this.db.logEntry.createManyAndReturn({
      data: lines.map((l) => ({ ...l, ts: new Date(l.ts), message: redactTokens(l.message.replaceAll('\0', '')) })),
    });
    const groups = new Map<string, object[]>();
    for (const r of rows) {
      const entry = {
        id: String(r.id),
        kind: r.kind,
        deploymentId: r.deploymentId,
        containerId: r.containerId,
        stream: r.stream,
        message: r.message,
        ts: r.ts,
      };
      for (const ch of [`deployment:${r.deploymentId}`, `service:${r.serviceId}`])
        groups.set(ch, [...(groups.get(ch) ?? []), entry]);
    }
    for (const [ch, entries] of groups) this.redis.publish(ch, { type: 'logs', entries });
  }
}
