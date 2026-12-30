import { CreateDeployment, DeploymentQuery, TargetQuery, type Out } from '@deployos/contracts';
import type { DeploymentState } from '@deployos/database';
import { Controller, Get, Headers, HttpCode, Param, Post } from '@nestjs/common';
import { ApiHeader, ApiTags } from '@nestjs/swagger';
import { Audit, Can, Me, RateLimit, type Actor } from '../core/auth.js';
import { ZBody, ZQuery, conflict } from '../core/http.js';
import { Db } from '../core/infra.js';
import { Projects } from '../projects/projects.service.js';
import { Deployments } from './deployments.service.js';

const summary = {
  id: true,
  number: true,
  state: true,
  trigger: true,
  strategy: true,
  branch: true,
  commitSha: true,
  commitMessage: true,
  commitAuthor: true,
  failureReason: true,
  sourceDeploymentId: true,
  createdAt: true,
  startedAt: true,
  finishedAt: true,
  service: { select: { id: true, name: true, projectId: true, project: { select: { name: true } } } },
  environment: { select: { id: true, name: true } },
  build: { select: { status: true, imageRemovedAt: true } },
} as const;
const key = (k?: string) => (k ? `api:${k.slice(0, 200)}` : undefined);

@ApiTags('Deployments')
@Controller('api/v1')
export class DeploymentsController {
  constructor(
    private db: Db,
    private deployments: Deployments,
    private projects: Projects,
    private audit: Audit,
  ) {}
  @Can('service.read', 'organization', 'query', 'organizationId')
  @Get('deployments')
  async list(@ZQuery(DeploymentQuery) q: Out<typeof DeploymentQuery>) {
    const items = await this.db.deployment.findMany({
      where: {
        organizationId: q.organizationId,
        projectId: q.projectId,
        serviceId: q.serviceId,
        environmentId: q.environmentId,
        state: q.state as DeploymentState | undefined,
        service: { deletedAt: null },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
      select: summary,
    });
    return { items: items.slice(0, q.limit), nextCursor: items.length > q.limit ? items[q.limit - 1]!.id : null };
  }
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Repeating a request with the same key returns the first deployment',
  })
  @Can('deployment.create', 'service', 'body', 'serviceId')
  @RateLimit(60)
  @Post('deployments')
  async create(
    @Me() me: Actor,
    @ZBody(CreateDeployment) b: Out<typeof CreateDeployment>,
    @Headers('idempotency-key') k?: string,
  ) {
    const s = await this.db.service.findUniqueOrThrow({ where: { id: b.serviceId } });
    const env = await this.projects.environment(s.projectId, b.environmentId);
    const d = await this.deployments.create(
      {
        serviceId: s.id,
        environmentId: env.id,
        trigger: 'MANUAL',
        branch: b.branch,
        commitSha: b.commitSha,
        idempotencyKey: key(k),
      },
      me,
    );
    return { id: d.id, number: d.number, state: d.state };
  }
  @Can('service.read', 'deployment')
  @Get('deployments/:id')
  async get(@Param('id') id: string) {
    const d = await this.db.deployment.findUniqueOrThrow({
      where: { id },
      select: {
        ...summary,
        build: true,
        events: { orderBy: { createdAt: 'asc' } },
        containers: { include: { server: { select: { name: true } } }, orderBy: { replica: 'asc' } },
        config: true,
        correlationId: true,
      },
    });
    return {
      ...d,
      build: d.build && { ...d.build, imageBytes: d.build.imageBytes === null ? null : Number(d.build.imageBytes) },
    };
  }
  @Can('deployment.create', 'deployment')
  @HttpCode(200)
  @Post('deployments/:id/cancel')
  async cancel(@Me() me: Actor, @Param('id') id: string) {
    const d = await this.deployments.cancel(id, me);
    return { id: d.id, state: d.state };
  }
  @Can('deployment.create', 'deployment')
  @Post('deployments/:id/rollback')
  async rollback(@Me() me: Actor, @Param('id') id: string, @Headers('idempotency-key') k?: string) {
    const d = await this.deployments.reuse(id, 'ROLLBACK', me, key(k));
    return { id: d.id, number: d.number, state: d.state };
  }
  @Can('deployment.create', 'deployment')
  @Post('deployments/:id/redeploy')
  async redeploy(@Me() me: Actor, @Param('id') id: string) {
    const s = await this.db.deployment.findUniqueOrThrow({ where: { id } });
    const d = await this.deployments.create(
      {
        serviceId: s.serviceId,
        environmentId: s.environmentId,
        trigger: 'REDEPLOY',
        branch: s.branch,
        commitSha: s.commitSha ?? undefined,
        commitMessage: s.commitMessage ?? undefined,
        commitAuthor: s.commitAuthor ?? undefined,
      },
      me,
    );
    return { id: d.id, number: d.number, state: d.state };
  }
  private async env(serviceId: string, environmentId?: string) {
    const s = await this.db.service.findUniqueOrThrow({ where: { id: serviceId } });
    return (await this.projects.environment(s.projectId, environmentId)).id;
  }
  @Can('service.operate', 'service')
  @HttpCode(202)
  @Post('services/:id/restart')
  async restart(@Me() me: Actor, @Param('id') id: string, @ZQuery(TargetQuery) q: Out<typeof TargetQuery>) {
    const r = await this.deployments.restart(id, await this.env(id, q.environmentId));
    await this.audit.record(me, 'service.restarted', 'service', id);
    return r;
  }
  @Can('service.operate', 'service')
  @HttpCode(202)
  @Post('services/:id/stop')
  async stop(@Me() me: Actor, @Param('id') id: string, @ZQuery(TargetQuery) q: Out<typeof TargetQuery>) {
    await this.deployments.stopTarget(id, await this.env(id, q.environmentId), `Stopped by ${me.user.name}`);
    await this.audit.record(me, 'service.stopped', 'service', id);
    return { stopping: true };
  }
  @Can('service.operate', 'service')
  @HttpCode(202)
  @Post('services/:id/start')
  async start(@Me() me: Actor, @Param('id') id: string, @ZQuery(TargetQuery) q: Out<typeof TargetQuery>) {
    const environmentId = await this.env(id, q.environmentId);
    const last = await this.db.deployment.findFirst({
      where: { serviceId: id, environmentId, state: 'STOPPED' },
      orderBy: { createdAt: 'desc' },
    });
    if (!last) throw conflict('Deploy this service first');
    const d = await this.deployments.reuse(last.id, 'REDEPLOY', me);
    return { id: d.id, number: d.number, state: d.state };
  }
}
