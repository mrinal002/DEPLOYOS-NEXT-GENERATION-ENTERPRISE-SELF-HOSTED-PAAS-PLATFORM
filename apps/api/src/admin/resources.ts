import {
  AdminLimits,
  AdminList,
  AdminLogs,
  AdminSuspend,
  ConfirmName,
  DeleteProject,
  type Out,
} from '@deployos/contracts';
import type { BuildStatus, ContainerStatus, DeploymentState, Prisma, ResourceStatus } from '@deployos/database';
import { Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Billing } from '../billing/billing.js';
import { Audit, Me, PlatformAdmin, type Actor } from '../core/auth.js';
import { ZBody, ZQuery, conflict, invalid } from '../core/http.js';
import { Db } from '../core/infra.js';
import { Data } from '../data/data.js';
import { Deployments } from '../deployments/deployments.service.js';
import { Organizations } from '../organizations/organizations.service.js';
import { Projects } from '../projects/projects.service.js';
import { Repositories } from '../repositories/repositories.js';
import { found, has, paged, paging, uuid, type ListQuery } from './page.js';

const orgRef = { select: { id: true, name: true } } as const;
const owner = { select: { id: true, name: true, email: true } } as const;
const serviceRef = {
  select: { id: true, name: true, project: { select: { id: true, name: true, organization: orgRef } } },
} as const;
/** Query values for enum columns come from a fixed list in the dashboard. Anything else simply matches nothing. */
const oneOf = <T extends string>(value: string | undefined, all: readonly T[]) =>
  value === undefined ? undefined : { in: all.filter((v) => v === value) };

/** Reads across every tenant. Nothing here returns variables, credentials, tokens or connection secrets. */
@ApiTags('Administration')
@Controller('api/v1/admin')
export class AdminResourcesController {
  constructor(
    private db: Db,
    private billing: Billing,
    private orgs: Organizations,
    private projects: Projects,
    private repositories: Repositories,
    private deployments: Deployments,
    private data: Data,
    private audit: Audit,
  ) {}
  private org = async (id: string) =>
    found(
      await this.db.organization.findFirst({ where: { id: uuid(id, 'Organization'), deletedAt: null } }),
      'Organization',
    );

  @PlatformAdmin('tenants.read')
  @Get('organizations')
  async organizations(@ZQuery(AdminList) q: ListQuery) {
    const page = paged(
      q,
      await this.db.organization.findMany({
        where: {
          deletedAt: null,
          ...(q.q ? { OR: [{ name: has(q.q) }, { slug: has(q.q) }, { owner: { email: has(q.q) } }] } : {}),
          ...(q.userId ? { members: { some: { userId: q.userId } } } : {}),
          ...(q.status === 'SUSPENDED' ? { suspendedAt: { not: null } } : {}),
        },
        ...paging(q),
        include: {
          owner,
          subscription: { select: { planId: true } },
          _count: { select: { members: true, projects: { where: { deletedAt: null } } } },
        },
      }),
    );
    return {
      ...page,
      items: page.items.map(({ _count, subscription, ...o }) => ({
        ...o,
        planId: subscription?.planId ?? 'free',
        members: _count.members,
        projects: _count.projects,
      })),
    };
  }
  @PlatformAdmin('tenants.read')
  @Get('organizations/:id')
  async organization(@Param('id') id: string) {
    await this.org(id);
    const [o, policy, usage] = await Promise.all([
      this.db.organization.findUniqueOrThrow({
        where: { id },
        include: {
          owner,
          quota: true,
          subscription: { include: { plan: { select: { id: true, name: true } } } },
          members: {
            include: { user: owner, role: { select: { name: true } } },
            orderBy: { createdAt: 'asc' },
          },
          projects: { where: { deletedAt: null }, select: { id: true, name: true, createdAt: true } },
        },
      }),
      this.billing.policy(id),
      this.billing.counted([id]),
    ]);
    const { quota, members, ...rest } = o;
    return {
      ...rest,
      members: members.map((m) => ({ ...m.user, role: m.role.name })),
      overrides: quota?.limits ?? {},
      limits: policy.organization,
      usage,
    };
  }
  @PlatformAdmin('tenants.manage')
  @HttpCode(204)
  @Post('organizations/:id/suspend')
  async suspend(@Me() me: Actor, @Param('id') id: string, @ZBody(AdminSuspend) b: Out<typeof AdminSuspend>) {
    if ((await this.org(id)).suspendedAt) throw conflict('This organization is already suspended');
    await this.orgs.setSuspended(id, b.reason);
    await this.audit.admin(me, 'organization.suspended', 'organization', id, b, id);
    await this.deployments.halt([id], b.stopApps, 'The organization was suspended');
  }
  @PlatformAdmin('tenants.manage')
  @HttpCode(204)
  @Post('organizations/:id/activate')
  async activate(@Me() me: Actor, @Param('id') id: string) {
    await this.org(id);
    await this.orgs.setSuspended(id, null);
    await this.audit.admin(me, 'organization.activated', 'organization', id, {}, id);
  }
  @PlatformAdmin('tenants.manage')
  @Put('organizations/:id/limits')
  async limits(@Me() me: Actor, @Param('id') id: string, @ZBody(AdminLimits) b: Out<typeof AdminLimits>) {
    await this.org(id);
    await this.billing.setQuota({ organizationId: id }, b.limits, me);
    await this.audit.admin(me, 'organization.limits_changed', 'organization', id, { after: b.limits }, id);
    return { overrides: b.limits };
  }

  @PlatformAdmin('tenants.read')
  @Get('projects')
  async projectList(@ZQuery(AdminList) q: ListQuery) {
    const page = paged(
      q,
      await this.db.project.findMany({
        where: {
          deletedAt: null,
          organizationId: q.organizationId,
          ...(q.userId ? { organization: { ownerId: q.userId } } : {}),
          ...(q.q ? { OR: [{ name: has(q.q) }, { organization: { name: has(q.q) } }] } : {}),
        },
        ...paging(q),
        include: {
          organization: { select: { id: true, name: true, owner } },
          services: {
            where: { deletedAt: null },
            select: { targets: { where: { activeDeploymentId: { not: null } }, select: { serviceId: true } } },
          },
          _count: { select: { databases: true, volumes: true } },
        },
      }),
    );
    return {
      ...page,
      items: page.items.map(({ services, _count, ...p }) => ({
        ...p,
        services: services.length,
        live: services.filter((s) => s.targets.length).length,
        databases: _count.databases,
        volumes: _count.volumes,
      })),
    };
  }
  @PlatformAdmin('tenants.manage')
  @HttpCode(204)
  @Post('projects/:id/delete')
  async deleteProject(@Me() me: Actor, @Param('id') id: string, @ZBody(DeleteProject) b: Out<typeof DeleteProject>) {
    const p = found(
      await this.db.project.findFirst({ where: { id: uuid(id, 'Project'), deletedAt: null } }),
      'Project',
    );
    if (b.confirm !== p.name) throw invalid('Type the project name to confirm');
    await this.projects.deleteProject(id, b.deleteData);
    await this.audit.admin(me, 'project.deleted', 'project', id, { name: p.name }, p.organizationId);
  }

  @PlatformAdmin('tenants.read')
  @Get('github-connections')
  async connections(@ZQuery(AdminList) q: ListQuery) {
    const page = paged(
      q,
      await this.db.repositoryConnection.findMany({
        where: {
          organizationId: q.organizationId,
          ...(q.q ? { OR: [{ accountLogin: has(q.q) }, { organization: { name: has(q.q) } }] } : {}),
        },
        ...paging(q),
        include: {
          organization: orgRef,
          githubAccount: { select: { login: true, accessToken: true, user: owner } },
          _count: { select: { repositories: true } },
        },
      }),
    );
    return {
      ...page,
      items: page.items.map(({ githubAccount: a, _count, ...c }) => ({
        ...c,
        repositories: _count.repositories,
        connectedBy: a && { ...a.user, login: a.login },
        status: c.suspendedAt ? 'SUSPENDED' : a?.accessToken ? 'CONNECTED' : 'NEEDS_RECONNECT',
      })),
    };
  }
  @PlatformAdmin('tenants.manage')
  @HttpCode(204)
  @Delete('github-connections/:id')
  async disconnect(@Me() me: Actor, @Param('id') id: string) {
    const c = found(
      await this.db.repositoryConnection.findUnique({ where: { id: uuid(id, 'Connection') } }),
      'Connection',
    );
    await this.repositories.disconnect(id);
    await this.audit.admin(me, 'github.disconnected', 'connection', id, { account: c.accountLogin }, c.organizationId);
  }
  @PlatformAdmin('tenants.read')
  @Get('repositories')
  async repositoryList(@ZQuery(AdminList) q: ListQuery) {
    return paged(
      q,
      await this.db.repository.findMany({
        where: {
          organizationId: q.organizationId,
          ...(q.q ? { OR: [{ fullName: has(q.q) }, { organization: { name: has(q.q) } }] } : {}),
        },
        ...paging(q),
        select: {
          id: true,
          fullName: true,
          defaultBranch: true,
          isPrivate: true,
          webhookEnabled: true,
          createdAt: true,
          organization: orgRef,
          services: { where: { deletedAt: null }, select: { id: true, name: true } },
        },
      }),
    );
  }

  @PlatformAdmin('deployments.read')
  @Get('deployments')
  async deploymentList(@ZQuery(AdminList) q: ListQuery) {
    const states = ['QUEUED', 'BUILDING', 'ACTIVE', 'FAILED', 'CANCELLED', 'STOPPED'] as const;
    return paged(
      q,
      await this.db.deployment.findMany({
        where: {
          organizationId: q.organizationId,
          ...(q.userId ? { service: { project: { organization: { ownerId: q.userId } } } } : {}),
          state:
            q.status === 'RUNNING'
              ? { notIn: ['ACTIVE', 'FAILED', 'CANCELLED', 'STOPPED'] }
              : (oneOf<DeploymentState>(q.status, states) as Prisma.EnumDeploymentStateFilter | undefined),
          ...(q.q
            ? {
                OR: [
                  { service: { name: has(q.q) } },
                  { service: { repositoryName: has(q.q) } },
                  { commitSha: { startsWith: q.q } },
                ],
              }
            : {}),
        },
        ...paging(q),
        select: {
          id: true,
          number: true,
          state: true,
          trigger: true,
          branch: true,
          commitSha: true,
          commitMessage: true,
          failureReason: true,
          createdAt: true,
          finishedAt: true,
          environment: { select: { name: true } },
          service: serviceRef,
        },
      }),
    );
  }
  @PlatformAdmin('deployments.manage')
  @HttpCode(200)
  @Post('deployments/:id/cancel')
  async cancel(@Me() me: Actor, @Param('id') id: string) {
    found(await this.db.deployment.findUnique({ where: { id: uuid(id, 'Deployment') } }), 'Deployment');
    const d = await this.deployments.cancel(id, me, true);
    return { id: d.id, state: d.state };
  }
  @PlatformAdmin('deployments.manage')
  @HttpCode(202)
  @Post('services/:id/stop')
  async stop(@Me() me: Actor, @Param('id') id: string) {
    const s = found(
      await this.db.service.findFirst({
        where: { id: uuid(id, 'Service'), deletedAt: null },
        include: { project: true, targets: true },
      }),
      'Service',
    );
    for (const t of s.targets)
      await this.deployments.stopTarget(id, t.environmentId, 'Stopped by a platform administrator');
    await this.audit.admin(me, 'service.stopped', 'service', id, { name: s.name }, s.project.organizationId);
    return { stopping: true };
  }
  @PlatformAdmin('deployments.read')
  @Get('builds')
  async builds(@ZQuery(AdminList) q: ListQuery) {
    const page = paged(
      q,
      await this.db.build.findMany({
        where: {
          organizationId: q.organizationId,
          status: oneOf<BuildStatus>(q.status, ['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED']),
        },
        ...paging(q),
        select: {
          id: true,
          status: true,
          serverId: true,
          error: true,
          attempts: true,
          createdAt: true,
          startedAt: true,
          finishedAt: true,
          deployments: {
            take: 1,
            orderBy: { createdAt: 'asc' },
            select: { id: true, number: true, service: serviceRef },
          },
        },
      }),
    );
    const servers = new Map(
      (await this.db.server.findMany({ select: { id: true, name: true } })).map((s) => [s.id, s]),
    );
    return {
      ...page,
      items: page.items.map(({ deployments: [d], serverId, ...b }) => ({
        ...b,
        deployment: d ?? null,
        server: serverId ? (servers.get(serverId) ?? null) : null,
      })),
    };
  }
  @PlatformAdmin('deployments.read')
  @Get('containers')
  async containers(@ZQuery(AdminList) q: ListQuery) {
    const all: ContainerStatus[] = ['PENDING', 'STARTING', 'RUNNING', 'CRASHED', 'STOPPING', 'STOPPED'];
    return paged(
      q,
      await this.db.container
        .findMany({
          where: {
            status: q.status ? oneOf(q.status, all) : { not: 'STOPPED' },
            ...(q.organizationId ? { deployment: { organizationId: q.organizationId } } : {}),
            ...(q.q ? { OR: [{ name: has(q.q) }, { deployment: { service: { name: has(q.q) } } }] } : {}),
          },
          ...paging(q),
          select: {
            id: true,
            name: true,
            status: true,
            inRotation: true,
            restartCount: true,
            lastError: true,
            createdAt: true,
            startedAt: true,
            server: { select: { id: true, name: true } },
            deployment: { select: { id: true, number: true, service: serviceRef } },
            metrics: { orderBy: { ts: 'desc' }, take: 1, select: { cpuPercent: true, memoryBytes: true } },
          },
        })
        .then((rows) =>
          rows.map(({ metrics: [m], ...c }) => ({
            ...c,
            cpuPercent: m?.cpuPercent ?? null,
            memoryMb: m ? Number(m.memoryBytes) / 1048576 : null,
          })),
        ),
    );
  }

  @PlatformAdmin('tenants.read')
  @Get('domains')
  async domains(@ZQuery(AdminList) q: ListQuery) {
    return paged(
      q,
      await this.db.domain.findMany({
        where: {
          organizationId: q.organizationId,
          hostname: has(q.q),
          service: { deletedAt: null },
          ...(q.status === 'UNVERIFIED' ? { verifiedAt: null } : {}),
          ...(q.status === 'CUSTOM' ? { isPlatform: false } : {}),
        },
        ...paging(q),
        select: {
          id: true,
          hostname: true,
          isPlatform: true,
          verifiedAt: true,
          lastError: true,
          createdAt: true,
          certificate: { select: { status: true, notAfter: true, lastError: true } },
          service: serviceRef,
        },
      }),
    );
  }
  @PlatformAdmin('tenants.read')
  @Get('databases')
  async databases(@ZQuery(AdminList) q: ListQuery) {
    return paged(
      q,
      await this.db.databaseInstance.findMany({
        where: {
          organizationId: q.organizationId,
          name: has(q.q),
          status: oneOf<ResourceStatus>(q.status, ['CREATING', 'RUNNING', 'STOPPED', 'FAILED', 'DELETING']),
        },
        ...paging(q),
        select: {
          id: true,
          name: true,
          engine: true,
          version: true,
          status: true,
          cpu: true,
          memoryMb: true,
          error: true,
          createdAt: true,
          server: { select: { name: true } },
          project: { select: { id: true, name: true, organization: orgRef } },
          _count: { select: { backups: true } },
        },
      }),
    );
  }
  @PlatformAdmin('tenants.manage')
  @HttpCode(202)
  @Post('databases/:id/delete')
  async deleteDatabase(@Me() me: Actor, @Param('id') id: string, @ZBody(ConfirmName) b: Out<typeof ConfirmName>) {
    const d = found(await this.db.databaseInstance.findUnique({ where: { id: uuid(id, 'Database') } }), 'Database');
    if (b.confirm !== d.name) throw invalid('Type the database name to confirm');
    await this.data.databaseAction(id, 'delete');
    await this.audit.admin(me, 'database.deleted', 'database', id, { name: d.name }, d.organizationId);
  }
  @PlatformAdmin('tenants.read')
  @Get('storage')
  async storage(@ZQuery(AdminList) q: ListQuery) {
    const [rows, volumes, backups] = await Promise.all([
      this.db.volume.findMany({
        where: { organizationId: q.organizationId, name: has(q.q) },
        ...paging(q),
        select: {
          id: true,
          name: true,
          sizeMb: true,
          mountPath: true,
          createdAt: true,
          server: { select: { name: true } },
          service: { select: { id: true, name: true } },
          project: { select: { id: true, name: true, organization: orgRef } },
          _count: { select: { backups: true } },
        },
      }),
      this.db.volume.aggregate({ _count: true, _sum: { sizeMb: true } }),
      this.db.backup.aggregate({ where: { status: 'SUCCEEDED' }, _count: true, _sum: { sizeBytes: true } }),
    ]);
    return {
      ...paged(q, rows),
      totals: {
        volumes: volumes._count,
        volumeMb: volumes._sum.sizeMb ?? 0,
        backups: backups._count,
        backupBytes: Number(backups._sum.sizeBytes ?? 0),
      },
    };
  }
  @PlatformAdmin('tenants.manage')
  @HttpCode(202)
  @Post('volumes/:id/delete')
  async deleteVolume(@Me() me: Actor, @Param('id') id: string, @ZBody(ConfirmName) b: Out<typeof ConfirmName>) {
    const v = found(await this.db.volume.findUnique({ where: { id: uuid(id, 'Volume') } }), 'Volume');
    if (v.serviceId) throw conflict('Stop the service and detach this volume first');
    if (b.confirm !== v.name) throw invalid('Type the volume name to confirm');
    await this.data.removeVolume(v);
    await this.audit.admin(me, 'volume.deleted', 'volume', id, { name: v.name }, v.organizationId);
  }

  /** Tenants' logs are private, so every new search is recorded, also in the organization's own audit log. */
  @PlatformAdmin('logs.read')
  @Get('logs')
  async logs(@Me() me: Actor, @ZQuery(AdminLogs) q: Out<typeof AdminLogs>) {
    if (!q.organizationId && !q.serviceId && !q.deploymentId)
      throw invalid('Choose an organization, service or deployment');
    const services = await this.db.service.findMany({
      where: {
        id: q.serviceId,
        ...(q.organizationId ? { project: { organizationId: q.organizationId } } : {}),
        ...(q.deploymentId ? { deployments: { some: { id: q.deploymentId } } } : {}),
      },
      select: { id: true, name: true, project: { select: { organizationId: true } } },
    });
    if (!q.before)
      for (const organizationId of new Set(services.map((s) => s.project.organizationId)))
        await this.audit.admin(me, 'logs.viewed', 'organization', organizationId, q, organizationId);
    const names = new Map(services.map((s) => [s.id, s.name]));
    const rows = await this.db.logEntry.findMany({
      where: {
        serviceId: { in: [...names.keys()] },
        deploymentId: q.deploymentId,
        kind: q.kind,
        message: has(q.q),
        ...(q.before ? { id: { lt: BigInt(q.before) } } : {}),
      },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
    });
    return {
      items: rows.slice(0, q.limit).map((r) => ({ ...r, id: String(r.id), service: names.get(r.serviceId) })),
      hasMore: rows.length > q.limit,
    };
  }
}
