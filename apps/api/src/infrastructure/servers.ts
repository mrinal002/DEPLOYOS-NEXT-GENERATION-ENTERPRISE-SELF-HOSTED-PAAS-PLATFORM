import {
  CreateServerToken,
  Heartbeat,
  RegisterAgent,
  RuntimeLogs,
  ServerState,
  TaskOutcome,
  TaskProgress,
  type HeartbeatReply,
  type Out,
} from '@deployos/contracts';
import type { Server } from '@deployos/database';
import { emit } from '@deployos/events';
import { randomToken, safeEqual, sha256 } from '@deployos/security';
import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Injectable,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Billing } from '../billing/billing.js';
import { Audit, Me, PlatformAdmin, Public, RateLimit, type Actor } from '../core/auth.js';
import { Config } from '../core/config.js';
import { AppError, ZBody, conflict, notFound, type AppRequest } from '../core/http.js';
import { Db, listening } from '../core/infra.js';
import { Logs } from '../observability/logs.js';
import { AgentTasks } from './tasks.js';

type AgentRequest = AppRequest & { server: Server };
@Injectable()
export class AgentGuard implements CanActivate {
  constructor(private db: Db) {}
  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<AgentRequest>();
    const [, id, secret] = /^Bearer ([0-9a-f-]{36})\.(\S+)$/.exec(req.header('authorization') ?? '') ?? [];
    const server = id ? await this.db.server.findUnique({ where: { id } }) : null;
    if (!server || server.status === 'REMOVED' || !safeEqual(sha256(secret!), server.secretHash))
      throw new AppError(401, 'UNAUTHENTICATED', 'This agent is not registered');
    req.server = server;
    return true;
  }
}
const Lease = z.object({
  roles: z.array(z.enum(['build', 'runtime'])).max(2),
  slots: z.number().int().min(1).max(20),
  waitSeconds: z.number().min(0).max(25).default(20),
});

@Injectable()
export class Servers {
  constructor(
    private db: Db,
    private config: Config,
    private billing: Billing,
  ) {}
  async register(b: Out<typeof RegisterAgent>) {
    const secret = randomToken();
    return this.db.$transaction(async (tx) => {
      const t = await tx.serverToken.findUnique({ where: { tokenHash: sha256(b.token) } });
      const { count } = t
        ? await tx.serverToken.updateMany({
            where: { id: t.id, usedAt: null, expiresAt: { gt: new Date() } },
            data: { usedAt: new Date() },
          })
        : { count: 0 };
      if (!t || !count) throw new AppError(401, 'BAD_TOKEN', 'This registration token has expired or was already used');
      const roles = b.roles.filter((r) => t.roles.includes(r));
      if (!roles.length) throw new AppError(403, 'FORBIDDEN', `This token only allows: ${t.roles.join(', ')}`);
      const s = await tx.server.create({
        data: {
          name: t.name || b.name,
          secretHash: sha256(secret),
          roles,
          advertiseAddress: b.advertiseAddress,
          version: b.version,
          cpus: b.capacity.cpus,
          memoryMb: Math.floor(b.capacity.memoryMb),
          diskMb: Math.floor(b.capacity.diskMb),
          capabilities: b.capabilities,
        },
      });
      await emit(tx, 'worker.registered', { serverId: s.id, name: s.name });
      return { serverId: s.id, secret, roles };
    });
  }
  async heartbeat(
    server: Server,
    h: Out<typeof Heartbeat>,
  ): Promise<Omit<z.infer<typeof HeartbeatReply>, 'cancelTasks'>> {
    const now = new Date();
    const rows = await this.db.container.findMany({
      where: {
        serverId: server.id,
        OR: [{ id: { in: h.containers.map((c) => c.containerId) } }, { status: { in: ['RUNNING', 'CRASHED'] } }],
      },
      include: { deployment: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const reported = new Map(h.containers.map((c) => [c.containerId, c]));
    const last = server.usage as { sampledAt?: string } | null;
    const sample = !last?.sampledAt || now.getTime() - Date.parse(last.sampledAt) >= 14000;
    const removeContainers: string[] = [];
    await this.db.$transaction(async (tx) => {
      await tx.server.update({
        where: { id: server.id },
        data: {
          status: 'ONLINE',
          lastHeartbeatAt: now,
          cpus: h.capacity.cpus,
          memoryMb: Math.floor(h.capacity.memoryMb),
          diskMb: Math.floor(h.capacity.diskMb),
          usage: { ...h.usage, sampledAt: sample ? now.toISOString() : last!.sampledAt },
        },
      });
      if (server.status === 'OFFLINE') await emit(tx, 'worker.heartbeat', { serverId: server.id, name: server.name });
      if (sample) {
        await tx.serverMetric.createMany({
          data: [
            {
              serverId: server.id,
              ts: now,
              cpuPercent: h.usage.cpuPercent,
              memoryUsedMb: h.usage.memoryUsedMb,
              diskUsedMb: h.usage.diskUsedMb,
            },
          ],
          skipDuplicates: true,
        });
        const samples = h.containers.flatMap((c) => {
          const r = byId.get(c.containerId),
            s = c.stats;
          return r && s
            ? [
                {
                  containerId: c.containerId,
                  ts: now,
                  serviceId: r.deployment.serviceId,
                  cpuPercent: s.cpuPercent,
                  memoryBytes: BigInt(Math.round(s.memoryBytes)),
                  networkRxBytes: BigInt(Math.round(s.networkRxBytes)),
                  networkTxBytes: BigInt(Math.round(s.networkTxBytes)),
                  diskReadBytes: BigInt(Math.round(s.diskReadBytes)),
                  diskWriteBytes: BigInt(Math.round(s.diskWriteBytes)),
                },
              ]
            : [];
        });
        const before = new Map(
          (
            await tx.$queryRaw<{ id: string; tx: bigint }[]>`
              SELECT DISTINCT ON ("containerId") "containerId" AS id, "networkTxBytes" AS tx FROM "ContainerMetric"
              WHERE "containerId" = ANY(${samples.map((s) => s.containerId)}::uuid[]) ORDER BY "containerId", ts DESC`
          ).map((r) => [r.id, Number(r.tx)]),
        );
        await tx.containerMetric.createMany({ data: samples, skipDuplicates: true });
        const seconds = last?.sampledAt ? Math.min(60, (now.getTime() - Date.parse(last.sampledAt)) / 1000) : 0;
        const totals = new Map<string, { cpu: number; mem: number; sent: number }>();
        for (const s of samples) {
          const org = byId.get(s.containerId)!.deployment.organizationId,
            t = totals.get(org) ?? { cpu: 0, mem: 0, sent: 0 };
          t.cpu += (s.cpuPercent / 100) * seconds;
          t.mem += (Number(s.memoryBytes) / 1048576) * (seconds / 3600);
          // Counters start again at zero when a container restarts.
          const sent = Number(s.networkTxBytes),
            last = before.get(s.containerId) ?? 0;
          t.sent += sent >= last ? sent - last : sent;
          totals.set(org, t);
        }
        for (const [org, t] of [...totals].sort()) {
          await this.billing.meter(tx, org, 'cpu_seconds', t.cpu);
          await this.billing.meter(tx, org, 'memory_mb_hours', t.mem);
          await this.billing.meter(tx, org, 'network_egress_bytes', t.sent);
        }
      }
      for (const r of rows) {
        const c = reported.get(r.id);
        if (c && r.status === 'STOPPED' && r.stoppedAt && now.getTime() - r.stoppedAt.getTime() > 600000)
          removeContainers.push(r.name);
        if (!['RUNNING', 'CRASHED'].includes(r.status)) continue;
        // A container that only just started may be missing from a report that was already on its way.
        if (!c && now.getTime() - (r.startedAt?.getTime() ?? 0) < 20000) continue;
        // A job that did its work is meant to stop, and no longer needs its memory.
        const job = (r.deployment.config as { stack?: { once?: boolean } | null }).stack?.once;
        if (job && !c?.running && !c?.exitCode) {
          await tx.container.update({
            where: { id: r.id },
            data: { status: 'STOPPED', inRotation: false, stoppedAt: now, lastError: null },
          });
          continue;
        }
        const running = !!c?.running,
          restarted = (c?.restartCount ?? 0) > r.restartCount;
        const reason = !c
          ? 'The container is missing from the server'
          : c.oomKilled
            ? 'Ran out of memory. Give it more in its settings and deploy again'
            : `Exited with code ${c.exitCode ?? 'unknown'}`;
        const crashed = r.status === 'RUNNING' && (!running || restarted);
        if (crashed || (running && r.status === 'CRASHED') || c?.restartCount !== r.restartCount)
          await tx.container.update({
            where: { id: r.id },
            data: {
              status: running ? 'RUNNING' : 'CRASHED',
              restartCount: c?.restartCount ?? r.restartCount,
              ...(crashed ? { lastError: reason } : {}),
            },
          });
        const event = {
          organizationId: r.deployment.organizationId,
          containerId: r.id,
          deploymentId: r.deploymentId,
          serviceId: r.deployment.serviceId,
        };
        if (crashed)
          await emit(tx, 'container.crashed', {
            ...event,
            reason: running ? `${reason}. It was restarted automatically.` : reason,
          });
        else if (running && r.status === 'CRASHED') await emit(tx, 'container.recovered', event);
      }
      for (const d of h.databases)
        await tx.databaseInstance.updateMany({
          where: {
            id: d.databaseId,
            serverId: server.id,
            status: d.running ? { in: ['FAILED'] } : { in: ['RUNNING'] },
          },
          data: {
            status: d.running ? 'RUNNING' : 'FAILED',
            error: d.running ? null : 'The database container is not running',
          },
        });
      const known = new Set(rows.map((r) => r.id));
      removeContainers.push(...h.containers.filter((c) => !known.has(c.containerId)).map((c) => `id:${c.containerId}`));
    });
    return { draining: server.draining, removeContainers };
  }
  async markOffline() {
    if (listening.seconds() < this.config.OFFLINE_AFTER_SECONDS) return; // heartbeats could not arrive while this process was down
    const stale = await this.db.server.findMany({
      where: {
        status: 'ONLINE',
        lastHeartbeatAt: { lt: new Date(Date.now() - this.config.OFFLINE_AFTER_SECONDS * 1000) },
      },
    });
    for (const s of stale)
      await this.db.$transaction(async (tx) => {
        const { count } = await tx.server.updateMany({
          where: { id: s.id, status: 'ONLINE', lastHeartbeatAt: s.lastHeartbeatAt },
          data: { status: 'OFFLINE' },
        });
        if (count) await emit(tx, 'worker.disconnected', { serverId: s.id, name: s.name });
      });
  }
}

@ApiTags('Agent protocol')
@Controller('agent/v1')
@RateLimit(0)
export class AgentController {
  constructor(
    private servers: Servers,
    private tasks: AgentTasks,
    private db: Db,
    private logs: Logs,
  ) {}
  @Public()
  @RateLimit(20)
  @Post('register')
  register(@ZBody(RegisterAgent) b: Out<typeof RegisterAgent>) {
    return this.servers.register(b);
  }
  @Public()
  @UseGuards(AgentGuard)
  @HttpCode(200)
  @Post('heartbeat')
  async heartbeat(@Req() req: AgentRequest, @ZBody(Heartbeat) b: Out<typeof Heartbeat>) {
    await this.tasks.renew(req.server.id, b.activeTasks);
    return {
      ...(await this.servers.heartbeat(req.server, b)),
      cancelTasks: await this.tasks.cancellations(req.server.id),
    };
  }
  /** Long poll: waits for work so tasks start quickly without the agent polling hard. */
  @Public()
  @UseGuards(AgentGuard)
  @HttpCode(200)
  @Post('tasks/lease')
  async lease(@Req() req: AgentRequest, @ZBody(Lease) b: Out<typeof Lease>) {
    const until = Date.now() + b.waitSeconds * 1000;
    for (;;) {
      if (req.destroyed && !req.complete) return { tasks: [] };
      const server = await this.db.server.findUniqueOrThrow({ where: { id: req.server.id } });
      const tasks = await this.tasks.lease(server, b.roles, b.slots);
      if (tasks.length || Date.now() >= until) return { tasks };
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  @Public()
  @UseGuards(AgentGuard)
  @HttpCode(200)
  @Post('tasks/:id/progress')
  progress(@Req() req: AgentRequest, @Param('id') id: string, @ZBody(TaskProgress) b: Out<typeof TaskProgress>) {
    return this.tasks.progress(id, req.server.id, b);
  }
  @Public()
  @UseGuards(AgentGuard)
  @HttpCode(204)
  @Post('tasks/:id/finish')
  finish(@Req() req: AgentRequest, @Param('id') id: string, @ZBody(TaskOutcome) b: Out<typeof TaskOutcome>) {
    return this.tasks.finish(id, req.server.id, b);
  }
  @Public()
  @UseGuards(AgentGuard)
  @HttpCode(204)
  @Post('logs')
  async runtimeLogs(@Req() req: AgentRequest, @ZBody(RuntimeLogs) b: Out<typeof RuntimeLogs>) {
    // Only accept logs for containers that belong to this server.
    const owned = new Map(
      (
        await this.db.container.findMany({
          where: { id: { in: [...new Set(b.entries.map((e) => e.containerId))] }, serverId: req.server.id },
          include: { deployment: { select: { serviceId: true } } },
        })
      ).map((c) => [c.id, c]),
    );
    await this.logs.write(
      b.entries.flatMap((e) => {
        const c = owned.get(e.containerId);
        return c
          ? [{ ...e, kind: 'RUNTIME' as const, serviceId: c.deployment.serviceId, deploymentId: c.deploymentId }]
          : [];
      }),
    );
  }
}

@ApiTags('Servers')
@Controller('api/v1/servers')
export class ServersController {
  constructor(
    private db: Db,
    private audit: Audit,
    private config: Config,
  ) {}
  @PlatformAdmin('infrastructure.read')
  @Get()
  async list() {
    const rows = await this.db.server.findMany({
      where: { status: { not: 'REMOVED' } },
      orderBy: { createdAt: 'asc' },
      include: {
        _count: { select: { containers: { where: { status: { in: ['RUNNING', 'STARTING'] } } }, databases: true } },
      },
    });
    const queue = await this.db.agentTask.groupBy({
      by: ['role', 'status'],
      where: { status: { in: ['PENDING', 'LEASED'] } },
      _count: true,
    });
    return {
      servers: rows.map(({ secretHash: _, _count, ...s }) => ({
        ...s,
        containers: _count.containers,
        databases: _count.databases,
      })),
      queue: queue.map((q) => ({ role: q.role, status: q.status, count: q._count })),
    };
  }
  @PlatformAdmin('infrastructure.read')
  @Get(':id/metrics')
  metrics(@Param('id') id: string) {
    return this.db.serverMetric.findMany({
      where: { serverId: id, ts: { gte: new Date(Date.now() - 3600000) } },
      orderBy: { ts: 'asc' },
      select: { ts: true, cpuPercent: true, memoryUsedMb: true, diskUsedMb: true },
    });
  }
  @PlatformAdmin('infrastructure.manage')
  @Post('tokens')
  async token(@Me() me: Actor, @ZBody(CreateServerToken) b: Out<typeof CreateServerToken>) {
    const token = randomToken();
    const t = await this.db.serverToken.create({
      data: { name: b.name, roles: b.roles, tokenHash: sha256(token), expiresAt: new Date(Date.now() + 3600000) },
    });
    await this.audit.record(me, 'server.token_created', 'serverToken', t.id, { name: b.name });
    return { token, expiresAt: t.expiresAt, controlPlaneUrl: this.config.PUBLIC_URL, roles: b.roles };
  }
  @PlatformAdmin('infrastructure.manage')
  @Patch(':id')
  async drain(@Me() me: Actor, @Param('id') id: string, @ZBody(ServerState) b: Out<typeof ServerState>) {
    const { count } = await this.db.server.updateMany({ where: { id, status: { not: 'REMOVED' } }, data: b });
    if (!count) throw notFound('Server');
    await this.audit.record(me, b.draining ? 'server.drained' : 'server.resumed', 'server', id);
    return { id, ...b };
  }
  @PlatformAdmin('infrastructure.manage')
  @HttpCode(204)
  @Delete(':id')
  async remove(@Me() me: Actor, @Param('id') id: string) {
    const s = await this.db.server.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            databases: true,
            volumes: true,
            containers: { where: { status: { in: ['RUNNING', 'STARTING', 'STOPPING'] } } },
          },
        },
      },
    });
    if (!s || s.status === 'REMOVED') throw notFound('Server');
    if (s._count.databases || s._count.volumes)
      throw conflict('Move or delete the databases and volumes on this server first');
    if (s.status === 'ONLINE' && s._count.containers)
      throw conflict('Drain this server and redeploy its services first');
    await this.db.server.update({ where: { id }, data: { status: 'REMOVED', draining: true, secretHash: '' } });
    await this.audit.record(me, 'server.removed', 'server', id, { name: s.name });
  }
}
