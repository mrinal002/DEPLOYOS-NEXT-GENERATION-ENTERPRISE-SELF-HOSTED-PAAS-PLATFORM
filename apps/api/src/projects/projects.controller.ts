import {
  ConfirmName,
  DeleteProject,
  CreateEnvironment,
  CreateProject,
  CreateService,
  UpdateProject,
  UpdateService,
  type Out,
} from '@deployos/contracts';
import type { Prisma } from '@deployos/database';
import { Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Billing } from '../billing/billing.js';
import { Access, Audit, Can, Me, type Actor } from '../core/auth.js';
import { Config } from '../core/config.js';
import { AppError, ZBody, conflict, invalid } from '../core/http.js';
import { Db } from '../core/infra.js';
import { Settings } from '../core/settings.js';
import { Repositories } from '../repositories/repositories.js';
import { Projects } from './projects.service.js';

const NOT_DELETED = { NOT: { slug: { startsWith: 'deleted-' } } };

@ApiTags('Projects')
@Controller('api/v1')
export class ProjectsController {
  constructor(
    private db: Db,
    private projects: Projects,
    private repos: Repositories,
    private audit: Audit,
    private billing: Billing,
    private config: Config,
    private access: Access,
    private settings: Settings,
  ) {}
  @Can('project.read', 'organization')
  @Get('organizations/:id/projects')
  async list(@Param('id') id: string) {
    const rows = await this.db.project.findMany({
      where: { organizationId: id, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      include: {
        services: {
          where: { deletedAt: null },
          select: {
            id: true,
            name: true,
            targets: { where: { environment: { isProduction: true } }, select: { activeDeploymentId: true } },
            deployments: { orderBy: { createdAt: 'desc' }, take: 1, select: { state: true, createdAt: true } },
          },
        },
        _count: { select: { databases: true } },
      },
    });
    return rows.map((p) => ({
      id: p.id,
      name: p.name,
      slug: p.slug,
      description: p.description,
      createdAt: p.createdAt,
      databases: p._count.databases,
      services: p.services.map((s) => ({
        id: s.id,
        name: s.name,
        live: !!s.targets[0]?.activeDeploymentId,
        lastDeployment: s.deployments[0] ?? null,
      })),
    }));
  }
  @Can('project.write', 'organization', 'body', 'organizationId')
  @Post('projects')
  create(@Me() me: Actor, @ZBody(CreateProject) b: Out<typeof CreateProject>) {
    return this.projects.create(me, b.organizationId, b.name, b.description);
  }
  @Can('project.read', 'project')
  @Get('projects/:id')
  async get(@Param('id') id: string) {
    const project = await this.db.project.findUniqueOrThrow({
      where: { id },
      include: {
        environments: { where: NOT_DELETED, orderBy: { createdAt: 'asc' } },
        services: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'asc' },
          include: {
            targets: true,
            domains: {
              where: { verifiedAt: { not: null } },
              select: { hostname: true, environmentId: true, isPlatform: true },
            },
            deployments: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: { id: true, state: true, number: true, createdAt: true },
            },
          },
        },
        databases: { select: { id: true, name: true, engine: true, status: true, alias: true, environmentId: true } },
        volumes: {
          select: { id: true, name: true, serviceId: true, mountPath: true, environmentId: true, sizeMb: true },
        },
      },
    });
    return { ...project, deploymentsPaused: (await this.settings.all()).deploymentsPaused };
  }
  @Can('project.write', 'project')
  @Patch('projects/:id')
  async update(@Me() me: Actor, @Param('id') id: string, @ZBody(UpdateProject) b: Out<typeof UpdateProject>) {
    await this.audit.record(me, 'project.updated', 'project', id, b);
    return this.db.project.update({ where: { id }, data: b });
  }
  @Can('project.delete', 'project')
  @HttpCode(204)
  @Post('projects/:id/delete')
  async remove(@Me() me: Actor, @Param('id') id: string, @ZBody(DeleteProject) b: Out<typeof DeleteProject>) {
    const p = await this.db.project.findUniqueOrThrow({
      where: { id },
      include: { _count: { select: { databases: true, volumes: true } } },
    });
    if (b.confirm !== p.name) throw invalid('Type the project name to confirm');
    if (b.deleteData && p._count.databases) await this.access.require(me, 'database.manage', 'project', id);
    if (b.deleteData && p._count.volumes) await this.access.require(me, 'volume.manage', 'project', id);
    await this.projects.deleteProject(id, b.deleteData);
    await this.audit.record(me, 'project.deleted', 'project', id, { name: p.name, ...p._count });
  }
  @Can('project.write', 'project')
  @Post('projects/:id/environments')
  async createEnvironment(@Param('id') id: string, @ZBody(CreateEnvironment) b: Out<typeof CreateEnvironment>) {
    const slug = await this.projects.freeSlug(b.name, (s) =>
      this.db.environment.findUnique({ where: { projectId_slug: { projectId: id, slug: s } } }),
    );
    return this.db.environment.create({ data: { projectId: id, name: b.name, slug } });
  }
  @Can('project.delete', 'environment')
  @HttpCode(204)
  @Delete('environments/:id')
  async removeEnvironment(@Me() me: Actor, @Param('id') id: string) {
    if ((await this.db.environment.findUniqueOrThrow({ where: { id } })).isProduction)
      throw conflict('The production environment cannot be deleted');
    await this.projects.removeEnvironment(id);
    await this.audit.record(me, 'environment.deleted', 'environment', id);
  }

  @Can('service.write', 'project', 'body', 'projectId')
  @Post('services')
  async createService(@Me() me: Actor, @ZBody(CreateService) b: Out<typeof CreateService>) {
    const organizationId = me.organizationId!;
    await this.billing.assertResources(organizationId, b.cpu, b.memoryMb);
    const repo = await this.repos.resolve(organizationId, b.repositoryUrl, b.repositoryId);
    const slug = await this.projects.freeSlug(b.name, (s) =>
      this.db.service.findUnique({ where: { projectId_slug: { projectId: b.projectId, slug: s } } }),
    );
    const { repositoryUrl: _u, repositoryId: _r, ...rest } = b;
    const s = await this.db.$transaction(async (tx) => {
      const { organization: limits } = await this.billing.reserve(tx, organizationId, { services: 1 });
      if ((await tx.service.count({ where: { projectId: b.projectId, deletedAt: null } })) >= limits.servicesPerProject)
        throw new AppError(402, 'PLAN_LIMIT', `Your plan allows ${limits.servicesPerProject} services per project`);
      return tx.service.create({
        data: {
          ...rest,
          slug,
          createdById: me.user.id,
          repositoryUrl: repo.cloneUrl,
          repositoryName: repo.fullName,
          repositoryId: repo.repositoryId ?? null,
        },
      });
    });
    await this.audit.record(me, 'service.created', 'service', s.id, { name: s.name, repository: repo.fullName });
    return s;
  }
  @Can('service.read', 'service')
  @Get('services/:id')
  async getService(@Param('id') id: string) {
    const s = await this.db.service.findUniqueOrThrow({
      where: { id },
      include: {
        project: { select: { id: true, name: true, organizationId: true } },
        targets: true,
        domains: { include: { certificate: true } },
        volumes: true,
        repository: { select: { id: true, fullName: true, isPrivate: true } },
      },
    });
    const active = await this.db.deployment.findMany({
      where: { id: { in: s.targets.map((t) => t.activeDeploymentId).filter((x): x is string => !!x) } },
      select: {
        id: true,
        number: true,
        environmentId: true,
        commitSha: true,
        commitMessage: true,
        branch: true,
        finishedAt: true,
        config: true,
        containers: {
          select: {
            id: true,
            name: true,
            replica: true,
            status: true,
            inRotation: true,
            restartCount: true,
            startedAt: true,
            lastError: true,
            server: { select: { name: true } },
          },
        },
      },
    });
    return {
      ...s,
      active,
      urls: s.domains
        .filter((d) => d.verifiedAt)
        .map((d) => ({
          environmentId: d.environmentId,
          url: d.isPlatform ? this.config.appUrl(d.hostname) : `${this.config.APP_SCHEME}://${d.hostname}`,
        })),
      pushDeploys: !!s.repositoryId,
    };
  }
  @Can('service.write', 'service')
  @Patch('services/:id')
  async updateService(@Me() me: Actor, @Param('id') id: string, @ZBody(UpdateService) b: Out<typeof UpdateService>) {
    const current = await this.db.service.findUniqueOrThrow({ where: { id } });
    // Two copies writing to one volume would corrupt it.
    if ((b.replicas ?? 1) > 1 && (await this.db.volume.count({ where: { serviceId: id } })))
      throw conflict('A service with a volume can only run one copy');
    await this.billing.assertResources(me.organizationId!, b.cpu ?? current.cpu, b.memoryMb ?? current.memoryMb);
    await this.audit.record(me, 'service.updated', 'service', id, { fields: Object.keys(b) });
    return this.db.service.update({ where: { id }, data: b as Prisma.ServiceUpdateInput });
  }
  @Can('service.delete', 'service')
  @HttpCode(204)
  @Post('services/:id/delete')
  async removeService(@Me() me: Actor, @Param('id') id: string, @ZBody(ConfirmName) b: Out<typeof ConfirmName>) {
    const s = await this.db.service.findUniqueOrThrow({ where: { id } });
    if (b.confirm !== s.name) throw invalid('Type the service name to confirm');
    await this.projects.deleteService(id);
    await this.audit.record(me, 'service.deleted', 'service', id, { name: s.name });
  }
}
