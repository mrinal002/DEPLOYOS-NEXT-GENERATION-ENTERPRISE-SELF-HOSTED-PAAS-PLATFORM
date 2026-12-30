import { createRedactor } from '@deployos/security';
import { readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { Client } from './client.js';
import { config } from './config.js';
import { createDemuxer, type Docker, type Summary } from './docker.js';

type Entry = { containerId: string; ts: string; stream: 'stdout' | 'stderr'; message: string };
/** Follows the output of app containers and forwards it. Positions are saved, so a restart does not repeat lines. */
export class LogShipper {
  private queue: Entry[] = [];
  private streams = new Map<string, IncomingMessage | null>();
  private positions: Record<string, string> = {};
  private file = join(config.DATA_DIR, 'log-positions.json');
  private timer: NodeJS.Timeout;
  private busy = false;
  constructor(
    private docker: Docker,
    private client: Client,
  ) {
    try {
      this.positions = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, string>;
    } catch {
      /* first start */
    }
    this.timer = setInterval(() => void this.flush(), 1000);
  }
  sync(containers: Summary[]) {
    const ids = new Set(containers.map((c) => c.Id));
    for (const id of Object.keys(this.positions)) if (!ids.has(id)) delete this.positions[id];
    for (const c of containers)
      if (c.Labels['deployos.container'] && c.State === 'running' && !this.streams.has(c.Id)) {
        this.streams.set(c.Id, null);
        void this.follow(c.Id, c.Labels['deployos.container']);
      }
  }
  private async follow(id: string, containerId: string) {
    try {
      const info = await this.docker.inspect(id);
      const secret = new Set((info?.Config.Labels['deployos.secret-keys'] ?? '').split(','));
      const redact = createRedactor(
        (info?.Config.Env ?? [])
          .filter((e) => secret.has(e.slice(0, e.indexOf('='))))
          .map((e) => e.slice(e.indexOf('=') + 1)),
      );
      const from = this.positions[id];
      const since = from ? (Date.parse(from) / 1000).toFixed(3) : '0';
      const res = await this.docker.raw(
        'GET',
        `/containers/${id}/logs?follow=1&stdout=1&stderr=1&timestamps=1&since=${since}`,
        undefined,
        0,
      );
      if (res.statusCode !== 200) {
        res.resume();
        return;
      }
      this.streams.set(id, res);
      const demux = createDemuxer((stream, text) => {
        for (const line of text.split('\n')) {
          const i = line.indexOf(' ');
          if (i < 20) continue;
          const ts = line.slice(0, i);
          if (from && ts <= from) continue;
          const at = new Date(ts);
          if (Number.isNaN(at.getTime())) continue;
          this.positions[id] = ts;
          if (this.queue.length < 20000)
            this.queue.push({
              containerId,
              ts: at.toISOString(),
              stream,
              message: redact(line.slice(i + 1)).slice(0, 16000),
            });
        }
      });
      for await (const c of res) demux(c as Buffer);
    } catch {
      /* picked up again on the next sync */
    } finally {
      this.streams.delete(id);
    }
  }
  async flush() {
    if (this.busy || !this.queue.length) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        const entries = this.queue.slice(0, 1000);
        await this.client.call('logs', { entries });
        this.queue.splice(0, entries.length);
      }
      writeFileSync(this.file, JSON.stringify(this.positions));
    } catch {
      /* kept in the queue */
    } finally {
      this.busy = false;
    }
  }
  async stop() {
    clearInterval(this.timer);
    await this.flush();
    this.streams.forEach((s) => s?.destroy());
  }
}
