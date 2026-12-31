import { AdminList, Announcement, PlatformSettings, type Out } from '@deployos/contracts';
import { Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { BILLING_PROVIDER, monthStart } from '../billing/billing.js';
import { Audit, Me, PlatformAdmin, type Actor } from '../core/auth.js';
import { Config } from '../core/config.js';
import { ZBody, ZQuery, invalid } from '../core/http.js';
import { Db, RedisService } from '../core/infra.js';
import { Settings } from '../core/settings.js';
import { Notifications } from '../notifications/notifications.js';
import { has, paged, paging, type ListQuery } from './page.js';

@ApiTags('Administration')
@Controller('api/v1/admin')
export class AdminPlatformController {
  constructor(
    private db: Db,
    private redis: RedisService,
    private config: Config,
    private settings: Settings,
    private notifications: Notifications,
    private audit: Audit,
  ) {}
  private async health() {
    const [database, redis, servers, outbox, dead, queue] = await Promise.all([
      this.db.$queryRaw`SELECT 1`.then(
        () => true,
        () => false,
      ),
      this.redis.client.ping().then(
        () => true,
        () => false,
      ),
      this.db.server.findMany({
        where: { status: { not: 'REMOVED' } },
        select: { status: true, draining: true, roles: true, cpus: true, memoryMb: true, diskMb: true, usage: true },
      }),
      this.db.outboxEvent.count({ where: { publishedAt: null } }),
      this.db.deadLetterEvent.count({ where: { replayedAt: null } }),
      this.db.agentTask.groupBy({
        by: ['role', 'status'],
        where: { status: { in: ['PENDING', 'LEASED'] } },
        _count: true,
      }),
    ]);
    const can = (role: string) => servers.some((s) => s.status === 'ONLINE' && !s.draining && s.roles.includes(role));
    return {
      checks: [
        { name: 'Database', ok: database },
        { name: 'Redis', ok: redis },
        { name: 'Build workers', ok: can('build') },
        { name: 'Execution servers', ok: can('runtime') && servers.every((s) => s.status === 'ONLINE') },
        { name: 'Events', ok: outbox < 1000 && dead === 0 },
      ],
      servers,
      outbox,
      deadLetters: dead,
      queue: queue.map((q) => ({ role: q.role, status: q.status, count: q._count })),
      configured: {
        github: this.config.githubReady,
        email: !!this.config.SMTP_URL,
        backups: !!this.config.S3_ENDPOINT,
        registry: !!this.config.REGISTRY_URL,
      },
    };
  }
  @PlatformAdmin('infrastructure.read')
  @Get('health')
  healthReport() {
    return this.health();
  }
  @PlatformAdmin('deployments.read')
  @Get('overview')
  async overview() {
    const week = new Date(Date.now() - 7 * 86400000),
      day = new Date(Date.now() - 86400000);
    const [
      users,
      suspended,
      newUsers,
      organizations,
      projects,
      live,
      containers,
      databases,
      running,
      states,
      daily,
      failed,
      health,
    ] = await Promise.all([
      this.db.user.count({ where: { deletedAt: null } }),
      this.db.user.count({ where: { deletedAt: null, suspendedAt: { not: null } } }),
      this.db.user.count({ where: { deletedAt: null, createdAt: { gt: week } } }),
      this.db.organization.count({ where: { deletedAt: null } }),
      this.db.project.count({ where: { deletedAt: null } }),
      this.db.serviceTarget.count({ where: { activeDeploymentId: { not: null } } }),
      this.db.container.groupBy({ by: ['status'], where: { status: { not: 'STOPPED' } }, _count: true }),
      this.db.databaseInstance.count(),
      this.db.deployment.count({ where: { state: { notIn: ['ACTIVE', 'FAILED', 'CANCELLED', 'STOPPED'] } } }),
      this.db.deployment.groupBy({ by: ['state'], where: { createdAt: { gt: day } }, _count: true }),
      this.db.$queryRaw<{ day: Date; ok: number; failed: number }[]>`
          SELECT day, count(d.id) FILTER (WHERE state IN ('ACTIVE','STOPPED'))::int AS ok, count(d.id) FILTER (WHERE state = 'FAILED')::int AS failed
          FROM generate_series(date_trunc('day', now() AT TIME ZONE 'UTC') - interval '6 days', date_trunc('day', now() AT TIME ZONE 'UTC'), interval '1 day') AS day
          LEFT JOIN "Deployment" d ON d."createdAt" >= day AND d."createdAt" < day + interval '1 day' GROUP BY 1 ORDER BY 1`,
      this.db.deployment.findMany({
        where: { state: 'FAILED', createdAt: { gt: week } },
        orderBy: { createdAt: 'desc' },
        take: 6,
        select: {
          id: true,
          failureReason: true,
          createdAt: true,
          service: {
            select: { name: true, project: { select: { organization: { select: { id: true, name: true } } } } },
          },
        },
      }),
      this.health(),
    ]);
    const count = (rows: { _count: number }[]) => rows.reduce((n, r) => n + r._count, 0);
    return {
      users,
      suspended,
      newUsers,
      organizations,
      projects,
      live,
      databases,
      containers: count(containers),
      crashed: containers.find((c) => c.status === 'CRASHED')?._count ?? 0,
      deploying: running,
      deploymentsToday: count(states),
      failedToday: states.find((s) => s.state === 'FAILED')?._count ?? 0,
      daily,
      failed,
      health,
    };
  }
  /** What each organization used this month, largest first. */
  @PlatformAdmin('billing.read')
  @Get('usage')
  async usage() {
    const rows = await this.db.usageRecord.groupBy({
      by: ['organizationId', 'metric'],
      where: { period: { gte: monthStart() } },
      _sum: { quantity: true },
    });
    const byOrg = new Map<string, Record<string, number>>();
    for (const r of rows)
      byOrg.set(r.organizationId, { ...byOrg.get(r.organizationId), [r.metric]: r._sum.quantity ?? 0 });
    const orgs = await this.db.organization.findMany({
      where: { id: { in: [...byOrg.keys()] } },
      select: { id: true, name: true, owner: { select: { email: true } }, subscription: { select: { planId: true } } },
    });
    const items = orgs
      .map((o) => ({
        id: o.id,
        name: o.name,
        owner: o.owner?.email ?? null,
        planId: o.subscription?.planId ?? 'free',
        usage: byOrg.get(o.id)!,
      }))
      .sort((a, b) => (b.usage.cpu_seconds ?? 0) - (a.usage.cpu_seconds ?? 0));
    const totals: Record<string, number> = {};
    for (const i of items) for (const [k, v] of Object.entries(i.usage)) totals[k] = (totals[k] ?? 0) + v;
    return { since: monthStart(), totals, items: items.slice(0, 200) };
  }
  @PlatformAdmin('billing.read')
  @Get('billing')
  async billing() {
    const [subscriptions, plans, invoices] = await Promise.all([
      this.db.subscription.groupBy({
        by: ['planId', 'status'],
        where: { organization: { deletedAt: null } },
        _count: true,
      }),
      this.db.plan.findMany({ select: { id: true, name: true, priceCents: true, currency: true } }),
      this.db.invoice.findMany({
        orderBy: { issuedAt: 'desc' },
        take: 100,
        include: { organization: { select: { id: true, name: true } } },
      }),
    ]);
    return {
      paymentsEnabled: !!BILLING_PROVIDER,
      subscriptions: subscriptions.map((s) => ({ planId: s.planId, status: s.status, count: s._count })),
      plans,
      invoices,
    };
  }
  @PlatformAdmin('audit.read')
  @Get('audit')
  async auditLog(@ZQuery(AdminList) q: ListQuery) {
    return paged(
      q,
      await this.db.auditLog.findMany({
        where: {
          organizationId: q.organizationId,
          actorId: q.userId,
          ...(q.status === 'ADMIN' ? { action: { startsWith: 'admin.' } } : {}),
          ...(q.status === 'SIGN_IN' ? { action: { startsWith: 'auth.' } } : {}),
          ...(q.q ? { OR: [{ action: has(q.q) }, { actorEmail: has(q.q) }, { targetId: q.q }] } : {}),
        },
        ...paging(q),
      }),
    );
  }
  @PlatformAdmin('settings.manage')
  @Get('announcements')
  announcements() {
    return this.db.auditLog.findMany({
      where: { action: 'admin.announcement.sent' },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, actorEmail: true, metadata: true, createdAt: true },
    });
  }
  @PlatformAdmin('settings.manage')
  @HttpCode(200)
  @Post('announcements')
  async announce(@Me() me: Actor, @ZBody(Announcement) b: Out<typeof Announcement>) {
    if (b.email && !this.config.SMTP_URL) throw invalid('Email is not configured on this server');
    const recipients = await this.notifications.announce(b.title, b.body, b.email);
    await this.audit.admin(me, 'announcement.sent', 'platform', null, { ...b, recipients });
    return { recipients };
  }
  @PlatformAdmin('settings.manage')
  @Get('settings')
  getSettings() {
    return this.settings.all();
  }
  @PlatformAdmin('settings.manage')
  @Put('settings')
  async saveSettings(@Me() me: Actor, @ZBody(PlatformSettings) b: Out<typeof PlatformSettings>) {
    if (!(await this.db.plan.findUnique({ where: { id: b.defaultPlanId } }))) throw invalid('Unknown plan');
    const before = await this.settings.all();
    await this.settings.save(b, me.user.id);
    await this.audit.admin(me, 'settings.changed', 'platform', null, { before, after: b });
    return b;
  }
}
