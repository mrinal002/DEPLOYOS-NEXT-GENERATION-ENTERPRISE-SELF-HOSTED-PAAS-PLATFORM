import { EventConsumer, relayOutbox, replay } from '@deployos/events';
import {
  Controller,
  Get,
  HttpCode,
  Injectable,
  Post,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Queue, Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { Gauge } from 'prom-client';
import { Billing } from '../billing/billing.js';
import { PlatformAdmin } from '../core/auth.js';
import { Config } from '../core/config.js';
import { errorsTotal } from '../core/http.js';
import { Db, RedisService, log } from '../core/infra.js';
import { Deployments } from '../deployments/deployments.service.js';
import { Servers } from '../infrastructure/servers.js';
import { AgentTasks } from '../infrastructure/tasks.js';
import { Domains } from '../networking/domains.js';
import { Notifications } from '../notifications/notifications.js';
import { Observability } from '../observability/observability.js';

const queueGauge = new Gauge({
  name: 'deployos_agent_tasks',
  help: 'Agent tasks waiting or running',
  labelNames: ['role', 'status'],
});
const serverGauge = new Gauge({ name: 'deployos_servers', help: 'Execution servers', labelNames: ['status'] });
const outboxGauge = new Gauge({ name: 'deployos_outbox_pending', help: 'Events waiting to be published' });

@Injectable()
export class Scheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private stopped = false;
  private timers: NodeJS.Timeout[] = [];
  private active = new Set<Promise<unknown>>();
  private consumers: EventConsumer[] = [];
  private queue?: Queue;
  private worker?: Worker;
  constructor(
    private db: Db,
    private redis: RedisService,
    private config: Config,
    private tasks: AgentTasks,
    private deployments: Deployments,
    private servers: Servers,
    private domains: Domains,
    private obs: Observability,
    private notifications: Notifications,
    private billing: Billing,
  ) {}

  async onApplicationBootstrap() {
    if (!this.config.PROCESS_ROLES.includes('worker')) return;
    // Recovery depends only on PostgreSQL, so deployments keep moving while Redis is down.
    this.every('reconcile', this.config.RECONCILE_MS, () =>
      this.locked(4202, async () => {
        await this.servers.markOffline();
        await this.tasks.reconcile();
        await this.deployments.reconcile();
        await this.gauges();
      }),
    );
    const relayRedis = this.redis.connect({ maxRetriesPerRequest: 1, enableOfflineQueue: false });
    this.every('outbox', 500, async () => {
      while ((await relayOutbox(this.db, relayRedis)) === 200);
    });
    for (const [group, handler] of [
      ['notifications', this.notifications.handle],
      ['github-status', this.notifications.githubStatus],
    ] as const) {
      const c = new EventConsumer({
        db: this.db,
        redis: this.redis.connect(),
        group,
        consumer: randomUUID(),
        handler,
        onError: (e) => {
          errorsTotal.inc({ job: `consumer:${group}` });
          log.error({ err: e, group }, 'event consumer error');
        },
      });
      this.consumers.push(c);
      await c.start();
    }
    void this.periodicJobs().catch((e) => log.error({ err: e }, 'could not schedule periodic jobs'));
  }
  private async periodicJobs() {
    const jobs: Record<string, [number, () => Promise<unknown>]> = {
      certificates: [300000, () => this.domains.checkCertificates()],
      alerts: [60000, () => this.obs.evaluateAlerts()],
      images: [3600000, () => this.deployments.cleanImages()],
      retention: [3600000, () => this.retention()],
      storage: [3600000, () => this.meterStorage()],
    };
    this.worker = new Worker('periodic', async (job) => jobs[job.name]?.[1](), { connection: this.redis.connect() });
    this.worker.on('failed', (job, e) => {
      errorsTotal.inc({ job: job?.name ?? 'periodic' });
      log.error({ err: e, job: job?.name }, 'periodic job failed');
    });
    this.queue = new Queue('periodic', { connection: this.redis.connect() });
    for (const [name, [every]] of Object.entries(jobs))
      await this.queue.upsertJobScheduler(name, { every }, { name, opts: { removeOnComplete: 10, removeOnFail: 50 } });
  }
  private every(job: string, ms: number, fn: () => Promise<unknown>) {
    let failing = false;
    const tick = async () => {
      const run = fn().then(
        () => {
          failing = false;
        },
        (e: Error) => {
          errorsTotal.inc({ job });
          if (!failing) log.error({ err: e.message, job }, 'background job failed');
          failing = true;
        },
      );
      this.active.add(run);
      await run;
      this.active.delete(run);
      if (!this.stopped) this.timers.push(setTimeout(tick, ms));
      this.timers.splice(0, Math.max(0, this.timers.length - 10));
    };
    void tick();
  }
  /** Lets only one control-plane instance run the reconciler at a time. */
  private async locked(key: number, fn: () => Promise<void>) {
    await this.db.$transaction(
      async (tx) => {
        const [r] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(${key}) AS ok`;
        if (r?.ok) await fn();
      },
      { timeout: 60000 },
    );
  }
  private async gauges() {
    const [tasks, servers, outbox] = await Promise.all([
      this.db.agentTask.groupBy({
        by: ['role', 'status'],
        where: { status: { in: ['PENDING', 'LEASED'] } },
        _count: true,
      }),
      this.db.server.groupBy({ by: ['status'], _count: true }),
      this.db.outboxEvent.count({ where: { publishedAt: null } }),
    ]);
    queueGauge.reset();
    serverGauge.reset();
    outboxGauge.set(outbox);
    for (const t of tasks) queueGauge.set({ role: t.role, status: t.status }, t._count);
    for (const s of servers) serverGauge.set({ status: s.status }, s._count);
  }
  private async retention() {
    const ago = (days: number) => new Date(Date.now() - days * 86400000);
    const logs = ago(this.config.LOG_RETENTION_DAYS),
      metrics = ago(this.config.METRIC_RETENTION_DAYS);
    while (
      await this.db
        .$executeRaw`DELETE FROM "LogEntry" WHERE id IN (SELECT id FROM "LogEntry" WHERE ts < ${logs} LIMIT 10000)`
    );
    await this.db.containerMetric.deleteMany({ where: { ts: { lt: metrics } } });
    await this.db.serverMetric.deleteMany({ where: { ts: { lt: metrics } } });
    await this.db.outboxEvent.deleteMany({ where: { publishedAt: { lt: ago(7) } } });
    await this.db.processedEvent.deleteMany({ where: { processedAt: { lt: ago(14) } } });
    await this.db.webhookDelivery.deleteMany({ where: { receivedAt: { lt: ago(30) } } });
    await this.db.agentTask.deleteMany({ where: { finishedAt: { lt: ago(14) }, handledAt: { not: null } } });
    await this.db.repositoryAnalysis.deleteMany({ where: { createdAt: { lt: ago(7) } } });
    await this.db.session.deleteMany({ where: { OR: [{ expiresAt: { lt: ago(1) } }, { revokedAt: { lt: ago(7) } }] } });
    await this.db.authToken.deleteMany({ where: { expiresAt: { lt: ago(1) } } });
    await this.db.environment.deleteMany({
      where: {
        slug: { startsWith: 'deleted-' },
        deployments: { none: { containers: { some: { status: { not: 'STOPPED' } } } } },
      },
    });
  }
  private async meterStorage() {
    for (const v of await this.db.volume.groupBy({ by: ['organizationId'], _sum: { sizeMb: true } }))
      await this.billing.meter(this.db, v.organizationId, 'storage_mb_hours', v._sum.sizeMb ?? 0);
  }
  async onApplicationShutdown() {
    this.stopped = true;
    this.timers.forEach(clearTimeout);
    await Promise.all([
      ...this.active,
      ...this.consumers.map((c) => c.stop()),
      this.worker?.close(),
      this.queue?.close(),
    ]);
  }
}
@ApiTags('Administration')
@Controller('api/v1/admin/events')
export class EventsController {
  constructor(private db: Db) {}
  @PlatformAdmin('infrastructure.read') @Get('dead-letters') list() {
    return this.db.deadLetterEvent.findMany({ where: { replayedAt: null }, orderBy: { createdAt: 'desc' }, take: 100 });
  }
  @PlatformAdmin('infrastructure.manage')
  @HttpCode(200)
  @Post('dead-letters/replay')
  async replay() {
    const rows = await this.db.deadLetterEvent.findMany({ where: { replayedAt: null } });
    await replay(this.db, { ids: rows.map((r) => r.eventId) });
    await this.db.deadLetterEvent.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { replayedAt: new Date() },
    });
    return { replayed: rows.length };
  }
}
