import { Controller, Get, Headers, Module, Res } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { safeEqual } from '@deployos/security';
import { AdminPlatformController } from './admin/platform.js';
import { AdminResourcesController } from './admin/resources.js';
import { AdminUsersController } from './admin/users.js';
import { Billing, BillingController } from './billing/billing.js';
import { Access, Audit, AuthGuard, Public, RateLimit } from './core/auth.js';
import { Config } from './core/config.js';
import { AppError, ErrorFilter, metricsRegistry } from './core/http.js';
import { Db, RedisService, Secrets } from './core/infra.js';
import { Settings } from './core/settings.js';
import { Data, DataController } from './data/data.js';
import { Objects } from './data/objects.js';
import { DeploymentsController } from './deployments/deployments.controller.js';
import { Deployments } from './deployments/deployments.service.js';
import { AuthController, Identity } from './identity/identity.js';
import { AgentController, AgentGuard, Servers, ServersController } from './infrastructure/servers.js';
import { AgentTasks } from './infrastructure/tasks.js';
import { Domains, DomainsController } from './networking/domains.js';
import { Mailer } from './notifications/mailer.js';
import { Notifications, NotificationsController } from './notifications/notifications.js';
import { LiveGateway } from './observability/live.js';
import { Logs } from './observability/logs.js';
import { Observability, ObservabilityController } from './observability/observability.js';
import { OrganizationsController } from './organizations/organizations.controller.js';
import { Organizations } from './organizations/organizations.service.js';
import { ProjectsController } from './projects/projects.controller.js';
import { Projects } from './projects/projects.service.js';
import { Stacks, StacksController } from './projects/stacks.js';
import { CloneTokens } from './repositories/clone-tokens.js';
import { GithubAccounts } from './repositories/github-accounts.js';
import { GithubApi } from './repositories/github-api.js';
import { Repositories, RepositoriesController, Webhooks } from './repositories/repositories.js';
import { EventsController, Scheduler } from './scheduler/scheduler.js';
import { Variables, VariablesController } from './variables/variables.js';

@ApiExcludeController()
@Controller()
class HealthController {
  constructor(
    private db: Db,
    private redis: RedisService,
    private config: Config,
  ) {}
  @Public() @RateLimit(0) @Get('health/live') live() {
    return { status: 'ok' };
  }
  /** Redis is reported but does not fail readiness, because deployments and routing work without it. */
  @Public()
  @RateLimit(0)
  @Get('health/ready')
  async ready(@Res({ passthrough: true }) res: Response) {
    const ok = (p: Promise<unknown>) =>
      Promise.race([
        p.then(
          () => 'ok',
          () => 'down',
        ),
        new Promise<string>((r) => setTimeout(() => r('down'), 2000).unref()),
      ]);
    const [database, redis] = await Promise.all([ok(this.db.$queryRaw`SELECT 1`), ok(this.redis.client.ping())]);
    if (database !== 'ok') res.status(503);
    return { status: database !== 'ok' ? 'down' : redis === 'ok' ? 'ok' : 'degraded', database, redis };
  }
  @Public()
  @RateLimit(0)
  @Get('metrics')
  async metrics(@Res() res: Response, @Headers('authorization') auth?: string) {
    if (!auth || !safeEqual(auth, `Bearer ${this.config.INTERNAL_TOKEN}`))
      throw new AppError(401, 'UNAUTHENTICATED', 'Invalid internal token');
    res.type(metricsRegistry.contentType).send(await metricsRegistry.metrics());
  }
}

@Module({
  controllers: [
    HealthController,
    AuthController,
    OrganizationsController,
    ProjectsController,
    StacksController,
    RepositoriesController,
    VariablesController,
    DeploymentsController,
    DomainsController,
    DataController,
    ServersController,
    AgentController,
    ObservabilityController,
    NotificationsController,
    BillingController,
    EventsController,
    AdminUsersController,
    AdminResourcesController,
    AdminPlatformController,
  ],
  providers: [
    { provide: Config, useFactory: () => new Config() },
    Db,
    RedisService,
    Secrets,
    Settings,
    Access,
    Audit,
    AuthGuard,
    { provide: APP_GUARD, useExisting: AuthGuard },
    { provide: APP_FILTER, useClass: ErrorFilter },
    Billing,
    Mailer,
    GithubApi,
    GithubAccounts,
    CloneTokens,
    Organizations,
    Identity,
    AgentTasks,
    Variables,
    Domains,
    Logs,
    Deployments,
    Projects,
    Repositories,
    Webhooks,
    Objects,
    Data,
    Stacks,
    Servers,
    AgentGuard,
    Observability,
    Notifications,
    LiveGateway,
    Scheduler,
  ],
})
export class AppModule {}
