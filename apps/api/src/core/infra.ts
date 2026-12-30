import { PrismaClient } from '@deployos/database';
import { createLogger, type Logger } from '@deployos/logger';
import { SecretBox } from '@deployos/security';
import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import Redis from 'ioredis';
import { Config } from './config.js';

export const log: Logger = createLogger('api');
/** Seconds since this process could first receive agent traffic. Startup and downtime do not count. */
export const listening = { since: Infinity, seconds: () => (Date.now() - listening.since) / 1000 };

@Injectable()
export class Db extends PrismaClient implements OnApplicationShutdown {
  constructor(config: Config) {
    super({ datasourceUrl: config.DATABASE_URL, transactionOptions: { timeout: 30000, maxWait: 10000 } });
  }
  onApplicationShutdown() {
    return this.$disconnect();
  }
}

@Injectable()
export class RedisService implements OnApplicationShutdown {
  readonly client: Redis;
  private all: Redis[] = [];
  private down = false;
  constructor(private config: Config) {
    this.client = this.connect({ maxRetriesPerRequest: 1, enableOfflineQueue: false });
  }
  /** Blocking and subscriber connections cannot be shared, so each gets its own. */
  connect(options: Record<string, unknown> = {}) {
    const r = new Redis(this.config.REDIS_URL, {
      maxRetriesPerRequest: null,
      retryStrategy: (n) => Math.min(n * 200, 3000),
      ...options,
    });
    r.on('error', (e) => {
      if (!this.down) log.error({ err: e.message }, 'redis is unreachable');
      this.down = true;
    });
    r.on('ready', () => {
      if (this.down) log.info('redis is reachable again');
      this.down = false;
    });
    this.all.push(r);
    return r;
  }
  /** Live updates only. The dashboard refetches on reconnect, so losing one is harmless. */
  publish(channel: string, message: unknown) {
    this.client.publish(`live:${channel}`, JSON.stringify(message)).catch(() => {});
  }
  onApplicationShutdown() {
    this.all.forEach((r) => r.disconnect());
  }
}

@Injectable()
export class Secrets extends SecretBox {
  constructor(config: Config) {
    super(config.ENCRYPTION_KEYS);
  }
}
