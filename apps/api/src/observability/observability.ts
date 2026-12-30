import { AlertRuleInput, LogQuery, MetricQuery, type Out } from '@deployos/contracts';
import { Prisma } from '@deployos/database';
import { emit } from '@deployos/events';
import { Controller, Delete, Get, HttpCode, Injectable, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Can } from '../core/auth.js';
import { ZBody, ZQuery } from '../core/http.js';
import { Db } from '../core/infra.js';

@Injectable()
export class Observability {
  constructor(private db: Db) {}
  async logs(where: { serviceId: string } | { deploymentId: string }, q: Out<typeof LogQuery>) {
    const filter: Prisma.LogEntryWhereInput = {
      ...where,
      kind: q.kind,
      stream: q.stream,
      ...(q.search ? { message: { contains: q.search, mode: 'insensitive' } } : {}),
      ...(q.since || q.until ? { ts: { gte: q.since, lte: q.until } } : {}),
      ...(q.after ? { id: { gt: BigInt(q.after) } } : q.before ? { id: { lt: BigInt(q.before) } } : {}),
    };
    const forward = !!q.after;
    const rows = await this.db.logEntry.findMany({
      where: filter,
      orderBy: { id: forward ? 'asc' : 'desc' },
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    if (!forward) page.reverse();
    return { items: page.map((r) => ({ ...r, id: String(r.id) })), hasMore: rows.length > q.limit };
  }
  /** Averages samples into about 120 points, so long ranges stay fast to load and draw. */
  metrics(serviceId: string, minutes: number, environmentId?: string) {
    const bucket = Math.max(15, Math.round((minutes * 60) / 120));
    return this.db.$queryRaw<
      { ts: Date; cpuPercent: number; memoryMb: number; rxBytesPerSecond: number; txBytesPerSecond: number }[]
    >`
      WITH s AS (
        SELECT to_timestamp(floor(extract(epoch FROM m.ts) / ${bucket}::int) * ${bucket}::int) AS b, m."containerId", avg(m."cpuPercent") cpu, avg(m."memoryBytes") mem, max(m."networkRxBytes") - min(m."networkRxBytes") rx, max(m."networkTxBytes") - min(m."networkTxBytes") tx, greatest(extract(epoch FROM max(m.ts) - min(m.ts)), 1) secs
        FROM "ContainerMetric" m JOIN "Container" c ON c.id = m."containerId" JOIN "Deployment" d ON d.id = c."deploymentId"
        WHERE m."serviceId" = ${serviceId}::uuid AND m.ts > now() - make_interval(mins => ${minutes}::int) ${environmentId ? Prisma.sql`AND d."environmentId" = ${environmentId}::uuid` : Prisma.empty}
        GROUP BY 1, 2)
      SELECT b AS ts, sum(cpu)::float8 AS "cpuPercent", (sum(mem) / 1048576)::float8 AS "memoryMb", sum(rx / secs)::float8 AS "rxBytesPerSecond", sum(tx / secs)::float8 AS "txBytesPerSecond" FROM s GROUP BY b ORDER BY b`;
  }
  async evaluateAlerts() {
    for (const rule of await this.db.alertRule.findMany()) {
      const service = await this.db.service.findUnique({ where: { id: rule.serviceId } });
      if (!service) continue;
      const [r] = await this.db.$queryRaw<
        { v: number | null; span: number | null }[]
      >`SELECT ${rule.metric === 'cpu_percent' ? Prisma.sql`min("cpuPercent") / ${service.cpu}::float8` : Prisma.sql`min("memoryBytes")::float8 / 1048576 / ${service.memoryMb}::float8 * 100`} AS v, extract(epoch FROM max(ts) - min(ts))::float8 AS span FROM "ContainerMetric" WHERE "serviceId" = ${rule.serviceId}::uuid AND ts > now() - make_interval(mins => ${rule.minutes}::int)`;
      // The lowest sample in the window must be over the threshold, and samples must cover most of the window.
      const firing = r?.v != null && r.v > rule.threshold && (r.span ?? 0) > rule.minutes * 60 * 0.6;
      if (firing === !!rule.firingSince) continue;
      await this.db.$transaction(async (tx) => {
        await tx.alertRule.update({ where: { id: rule.id }, data: { firingSince: firing ? new Date() : null } });
        if (firing)
          await emit(tx, 'resource.limit.exceeded', {
            organizationId: rule.organizationId,
            serviceId: rule.serviceId,
            metric: rule.metric,
            value: Math.round(r!.v!),
            threshold: rule.threshold,
          });
      });
    }
  }
}
@ApiTags('Observability')
@Controller('api/v1')
export class ObservabilityController {
  constructor(
    private db: Db,
    private obs: Observability,
  ) {}
  @Can('service.read', 'service')
  @Get('services/:id/logs')
  serviceLogs(@Param('id') id: string, @ZQuery(LogQuery) q: Out<typeof LogQuery>) {
    return this.obs.logs({ serviceId: id }, q);
  }
  @Can('service.read', 'deployment')
  @Get('deployments/:id/logs')
  deploymentLogs(@Param('id') id: string, @ZQuery(LogQuery) q: Out<typeof LogQuery>) {
    return this.obs.logs({ deploymentId: id }, q);
  }
  @Can('service.read', 'service')
  @Get('services/:id/metrics')
  metrics(@Param('id') id: string, @ZQuery(MetricQuery) q: Out<typeof MetricQuery>) {
    return this.obs.metrics(id, q.minutes, q.environmentId);
  }
  @Can('project.read', 'organization')
  @Get('organizations/:id/overview')
  async overview(@Param('id') id: string) {
    const since = new Date(Date.now() - 7 * 86400000);
    const [projects, services, live, databases, byState, times, crashed, daily] = await Promise.all([
      this.db.project.count({ where: { organizationId: id, deletedAt: null } }),
      this.db.service.count({ where: { deletedAt: null, project: { organizationId: id, deletedAt: null } } }),
      this.db.serviceTarget.count({
        where: { activeDeploymentId: { not: null }, service: { deletedAt: null, project: { organizationId: id } } },
      }),
      this.db.databaseInstance.count({ where: { organizationId: id } }),
      this.db.deployment.groupBy({
        by: ['state'],
        where: { organizationId: id, createdAt: { gte: since } },
        _count: true,
      }),
      this.db.$queryRaw<
        { build: number | null; deploy: number | null }[]
      >`SELECT (SELECT avg(extract(epoch FROM "finishedAt" - "startedAt"))::float8 FROM "Build" WHERE "organizationId" = ${id}::uuid AND status = 'SUCCEEDED' AND "createdAt" > ${since}) AS build, (SELECT avg(extract(epoch FROM e."createdAt" - d."createdAt"))::float8 FROM "DeploymentEvent" e JOIN "Deployment" d ON d.id = e."deploymentId" WHERE e."toState" = 'ACTIVE' AND d."organizationId" = ${id}::uuid AND d."createdAt" > ${since}) AS deploy`,
      this.db.container.findMany({
        where: { status: 'CRASHED', inRotation: true, deployment: { organizationId: id } },
        select: { lastError: true, deployment: { select: { serviceId: true, service: { select: { name: true } } } } },
        take: 20,
      }),
      this.db.$queryRaw<
        { day: Date; ok: number; failed: number }[]
      >`SELECT date_trunc('day', "createdAt") AS day, count(*) FILTER (WHERE state IN ('ACTIVE','STOPPED'))::int AS ok, count(*) FILTER (WHERE state = 'FAILED')::int AS failed FROM "Deployment" WHERE "organizationId" = ${id}::uuid AND "createdAt" > ${since} GROUP BY 1 ORDER BY 1`,
    ]);
    return {
      projects,
      services,
      live,
      databases,
      deployments: Object.fromEntries(byState.map((s) => [s.state, s._count])),
      averageBuildSeconds: times[0]?.build ?? null,
      averageDeploySeconds: times[0]?.deploy ?? null,
      crashed: crashed.map((c) => ({
        serviceId: c.deployment.serviceId,
        name: c.deployment.service.name,
        error: c.lastError,
      })),
      daily,
    };
  }
  @Can('service.read', 'service')
  @Get('services/:id/alerts')
  alerts(@Param('id') id: string) {
    return this.db.alertRule.findMany({ where: { serviceId: id }, orderBy: { createdAt: 'asc' } });
  }
  @Can('alert.manage', 'service', 'body', 'serviceId')
  @Post('alerts')
  async createAlert(@ZBody(AlertRuleInput) b: Out<typeof AlertRuleInput>) {
    const s = await this.db.service.findUniqueOrThrow({ where: { id: b.serviceId }, include: { project: true } });
    return this.db.alertRule.create({ data: { ...b, organizationId: s.project.organizationId } });
  }
  @Can('alert.manage', 'alertRule')
  @HttpCode(204)
  @Delete('alerts/:id')
  async removeAlert(@Param('id') id: string) {
    await this.db.alertRule.delete({ where: { id } });
  }
}
