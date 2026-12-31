import { AnalyzeRepository, ConnectRepository, type BuildOverrides, type Out } from '@deployos/contracts';
import { emit } from '@deployos/events';
import { UnsafeUrlError, normalizeRepositoryUrl, verifyGithubSignature } from '@deployos/security';
import type { Tx } from '@deployos/database';
import {
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Injectable,
  Param,
  Post,
  Query,
  Req,
  type OnModuleInit,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { Audit, Authenticated, Can, Me, Public, RateLimit, correlationId, type Actor } from '../core/auth.js';
import { Config } from '../core/config.js';
import { AppError, ZBody, conflict, invalid, notFound, type AppRequest } from '../core/http.js';
import { Db, log } from '../core/infra.js';
import { Deployments } from '../deployments/deployments.service.js';
import { AgentTasks } from '../infrastructure/tasks.js';
import { Projects } from '../projects/projects.service.js';
import { CloneTokens } from './clone-tokens.js';
import { GithubAccounts } from './github-accounts.js';
import { GithubApi, type GithubRepo } from './github-api.js';

@Injectable()
export class Repositories implements OnModuleInit {
  constructor(
    private db: Db,
    private config: Config,
    private tokens: CloneTokens,
    private tasks: AgentTasks,
  ) {}
  onModuleInit() {
    this.tasks.register('repo.analyze', {
      hydrate: async (task, payload) => {
        const a = await this.db.repositoryAnalysis.findUniqueOrThrow({ where: { id: task.subjectId } });
        return {
          ...payload,
          git: { ...payload.git, token: await this.tokens.forUrl(a.organizationId, a.repositoryUrl) },
        };
      },
      onSuccess: async (tx, task, r) => {
        await tx.repositoryAnalysis.update({
          where: { id: task.subjectId },
          data: {
            status: 'SUCCEEDED',
            report: r.report as object,
            branches: r.branches.slice(0, 500),
            commitSha: r.commitSha,
          },
        });
      },
      onFailure: async (tx, task, error) => {
        await tx.repositoryAnalysis.update({ where: { id: task.subjectId }, data: { status: 'FAILED', error } });
      },
    });
  }
  disconnect = (id: string) => this.db.repositoryConnection.delete({ where: { id } });
  /** Accepts a URL or a connected repository and returns a validated clone URL. */
  async resolve(organizationId: string, url: string, repositoryId?: string) {
    if (repositoryId) {
      const r = await this.db.repository.findFirst({ where: { id: repositoryId, organizationId } });
      if (!r) throw notFound('Repository');
      return { cloneUrl: r.cloneUrl, fullName: r.fullName, repositoryId: r.id };
    }
    try {
      const n = normalizeRepositoryUrl(url, this.config.GIT_ALLOWED_HOSTS);
      return { cloneUrl: n.cloneUrl, fullName: n.fullName, repositoryId: undefined };
    } catch (e) {
      if (e instanceof UnsafeUrlError) throw invalid(e.message);
      throw e;
    }
  }
  async analyze(b: Out<typeof AnalyzeRepository>) {
    const repo = await this.resolve(b.organizationId, b.repositoryUrl, b.repositoryId);
    return this.db.$transaction(async (tx) => {
      const a = await tx.repositoryAnalysis.create({
        data: { organizationId: b.organizationId, repositoryUrl: repo.cloneUrl, branch: b.branch ?? '' },
      });
      await this.tasks.enqueue(
        tx,
        'repo.analyze',
        {
          git: { url: repo.cloneUrl, branch: b.branch ?? '', commitSha: null, token: null },
          rootDirectory: b.rootDirectory,
          overrides: b.build as BuildOverrides,
        },
        { subjectId: a.id, organizationId: b.organizationId, key: `analyze:${a.id}`, maxAttempts: 2 },
      );
      return { id: a.id, status: a.status };
    });
  }
}

type Push = {
  ref: string;
  after: string;
  deleted: boolean;
  repository: { full_name: string };
  head_commit: { message: string; author: { name: string } } | null;
  installation?: { id: number };
};
type Pull = {
  action: string;
  number: number;
  pull_request: {
    head: { ref: string; sha: string; repo: { full_name: string } | null };
    title: string;
    user: { login: string };
  };
  repository: { full_name: string };
  installation?: { id: number };
};
type InstallationEvent = {
  action: string;
  installation: { id: number };
  repositories_removed?: { full_name: string }[];
};
type AuthorizationEvent = { action: string; sender: { id: number } };

@Injectable()
export class Webhooks {
  constructor(
    private db: Db,
    private deployments: Deployments,
    private projects: Projects,
    private accounts: GithubAccounts,
  ) {}
  /** GitHub redelivers after errors. A delivery that finished is ignored; one that failed part-way runs again safely. */
  async handle(deliveryId: string, event: string, body: Push | Pull | InstallationEvent | AuthorizationEvent) {
    const action = 'action' in body ? body.action : null;
    const repository = 'repository' in body ? body.repository.full_name : null;
    await this.db.webhookDelivery.createMany({
      data: [{ id: deliveryId, event, action, repository }],
      skipDuplicates: true,
    });
    const delivery = await this.db.webhookDelivery.findUniqueOrThrow({ where: { id: deliveryId } });
    if (delivery.result === 'processed') return { duplicate: true, deployments: [] as string[] };
    const ids =
      event === 'push'
        ? await this.push(deliveryId, body as Push)
        : event === 'pull_request'
          ? await this.pull(deliveryId, body as Pull)
          : [];
    if (event === 'github_app_authorization' && action === 'revoked')
      await this.accounts.revoked(String((body as AuthorizationEvent).sender.id));
    if (event === 'installation_repositories') await this.withdrawn(body as InstallationEvent);
    if (event === 'installation') await this.installation(body as InstallationEvent);
    await this.db.webhookDelivery.update({ where: { id: deliveryId }, data: { result: 'processed' } });
    return { duplicate: false, deployments: ids };
  }
  /** Services in organizations that connected this repository through this installation. */
  private linked(fullName: string, installationId: number | undefined, extra: object) {
    return this.db.service.findMany({
      where: {
        deletedAt: null,
        project: { deletedAt: null },
        repository: {
          fullName,
          webhookEnabled: true,
          connection: { installationId: String(installationId ?? ''), suspendedAt: null },
        },
        ...extra,
      },
    });
  }
  private async push(deliveryId: string, p: Push) {
    if (p.deleted || !p.ref.startsWith('refs/heads/')) return [];
    const branch = p.ref.slice('refs/heads/'.length);
    await this.db.$transaction((tx) =>
      emit(
        tx,
        'repository.push.received',
        { repositoryFullName: p.repository.full_name, branch, commitSha: p.after },
        correlationId(),
      ),
    );
    const out: string[] = [];
    for (const s of await this.linked(p.repository.full_name, p.installation?.id, { branch, autoDeploy: true })) {
      const env = await this.projects.productionEnvironment(s.projectId);
      const d = await this.tryDeploy({
        serviceId: s.id,
        environmentId: env.id,
        trigger: 'PUSH',
        branch,
        commitSha: p.after,
        commitMessage: p.head_commit?.message,
        commitAuthor: p.head_commit?.author.name,
        idempotencyKey: `hook:${deliveryId}:${env.id}`,
      });
      if (d) out.push(d);
    }
    return out;
  }
  private async pull(deliveryId: string, p: Pull) {
    const services = await this.linked(p.repository.full_name, p.installation?.id, { previews: true });
    const out: string[] = [];
    for (const s of services) {
      if (p.action === 'closed') {
        await this.projects.removePreview(s.projectId, p.number);
        continue;
      }
      if (!['opened', 'reopened', 'synchronize'].includes(p.action)) continue;
      // Code from forks is untrusted and would receive this project's variables, so it is never deployed.
      if (p.pull_request.head.repo?.full_name !== p.repository.full_name) continue;
      const env = await this.projects.previewEnvironment(s.projectId, p.number);
      const d = await this.tryDeploy({
        serviceId: s.id,
        environmentId: env.id,
        trigger: 'PULL_REQUEST',
        branch: p.pull_request.head.ref,
        commitSha: p.pull_request.head.sha,
        commitMessage: p.pull_request.title,
        commitAuthor: p.pull_request.user.login,
        idempotencyKey: `hook:${deliveryId}:${env.id}`,
      });
      if (d) out.push(d);
    }
    return out;
  }
  /** One service hitting its plan limit must not stop the others from deploying. */
  private async tryDeploy(input: Parameters<Deployments['create']>[0]) {
    try {
      return (await this.deployments.create(input, null)).id;
    } catch (e) {
      if (!(e instanceof AppError) || e.getStatus() >= 500) throw e;
      log.warn({ serviceId: input.serviceId, reason: e.message }, 'webhook deployment skipped');
      return null;
    }
  }
  /** The owner took repositories away from the app, so nobody may keep using them through it. */
  private async withdrawn(p: InstallationEvent) {
    await this.db.repository.deleteMany({
      where: {
        fullName: { in: (p.repositories_removed ?? []).map((r) => r.full_name) },
        connection: { installationId: String(p.installation.id) },
      },
    });
  }
  private async installation(p: InstallationEvent) {
    const where = { installationId: String(p.installation.id) };
    if (p.action === 'deleted') await this.db.repositoryConnection.deleteMany({ where });
    if (p.action === 'suspend' || p.action === 'unsuspend')
      await this.db.repositoryConnection.updateMany({
        where,
        data: { suspendedAt: p.action === 'suspend' ? new Date() : null },
      });
  }
}

@ApiTags('Repositories')
@Controller('api/v1')
export class RepositoriesController {
  constructor(
    private db: Db,
    private repos: Repositories,
    private github: GithubApi,
    private audit: Audit,
    private webhooks: Webhooks,
    private config: Config,
    private accounts: GithubAccounts,
  ) {}
  @Can('project.read', 'organization')
  @Get('organizations/:id/repositories')
  list(@Param('id') id: string) {
    return this.db.repository.findMany({ where: { organizationId: id }, orderBy: { fullName: 'asc' } });
  }
  @Can('project.read', 'organization')
  @Get('organizations/:id/git-connections')
  connections(@Param('id') id: string) {
    return this.db.repositoryConnection
      .findMany({
        where: { organizationId: id },
        select: {
          id: true,
          accountLogin: true,
          suspendedAt: true,
          createdAt: true,
          githubAccount: {
            select: {
              login: true,
              accessToken: true,
              user: {
                select: {
                  id: true,
                  name: true,
                  memberships: { where: { organizationId: id }, select: { userId: true } },
                },
              },
            },
          },
          _count: { select: { repositories: true } },
        },
        orderBy: { createdAt: 'asc' },
      })
      .then((rows) =>
        rows.map(({ githubAccount: a, ...c }) => ({
          ...c,
          connectedBy: a?.user.memberships.length ? { id: a.user.id, name: a.user.name, login: a.login } : null,
          needsReconnect: !a?.accessToken || !a.user.memberships.length,
        })),
      );
  }
  @Authenticated()
  @Get('github/accounts')
  async githubAccounts(@Me() me: Actor) {
    return (
      await this.db.githubAccount.findMany({
        where: { userId: me.user.id },
        select: {
          id: true,
          login: true,
          createdAt: true,
          accessToken: true,
          connections: {
            select: { id: true, accountLogin: true, organization: { select: { id: true, name: true } } },
          },
        },
        orderBy: { createdAt: 'asc' },
      })
    ).map(({ accessToken, ...a }) => ({ ...a, needsReconnect: !accessToken }));
  }
  @Authenticated()
  @HttpCode(204)
  @Delete('github/accounts/:id')
  async disconnectAccount(@Me() me: Actor, @Param('id') id: string) {
    const a = await this.db.githubAccount.findFirst({ where: { id, userId: me.user.id } }).catch(() => null);
    if (!a) throw notFound('GitHub account');
    await this.accounts.disconnect(id);
    await this.audit.record(me, 'github.account_disconnected', 'githubAccount', id, { login: a.login });
  }
  @Can('repository.manage', 'connection')
  @Get('git-connections/:id/repositories')
  async available(@Param('id') id: string, @Query('page') page?: string, @Query('q') q?: string) {
    const c = await this.db.repositoryConnection.findUniqueOrThrow({ where: { id } });
    const search = String(q ?? '').toLowerCase();
    const found = await this.accounts.as(c, async (token) => {
      const read = (n: number) => this.github.userRepos(token, c.installationId, n);
      if (!search) return read(Math.max(1, Math.min(50, Number(page) || 1)));
      // GitHub cannot search within an installation, so read up to 1,000 repositories and filter them here.
      const items: GithubRepo[] = [];
      for (let n = 1; n <= 10; n++) {
        const r = await read(n);
        items.push(...r.items);
        if (r.items.length < 100) break;
      }
      const match = items.filter((x) => x.full_name.toLowerCase().includes(search));
      return { total: match.length, items: match.slice(0, 100) };
    });
    return {
      total: found.total,
      items: found.items.map((x) => ({
        fullName: x.full_name,
        defaultBranch: x.default_branch,
        isPrivate: x.private,
        description: x.description,
        pushedAt: x.pushed_at,
      })),
    };
  }
  @Can('repository.manage', 'connection')
  @HttpCode(204)
  @Delete('git-connections/:id')
  async disconnect(@Me() me: Actor, @Param('id') id: string) {
    const c = await this.repos.disconnect(id);
    await this.audit.record(me, 'github.disconnected', 'connection', id, { account: c.accountLogin });
  }
  @Can('repository.manage', 'organization', 'body', 'organizationId')
  @Post('repositories')
  async connect(@Me() me: Actor, @ZBody(ConnectRepository) b: Out<typeof ConnectRepository>) {
    const c = await this.db.repositoryConnection.findFirst({
      where: { id: b.connectionId, organizationId: b.organizationId },
    });
    if (!c) throw notFound('Connection');
    if (c.suspendedAt) throw conflict('This GitHub installation is suspended');
    // The person who connected GitHub must be able to open the repository, and the installation must include it.
    await this.accounts.as(c, (token) => this.github.userRepo(token, b.fullName));
    const g = await this.github.repo(c.installationId, b.fullName);
    const data = { connectionId: c.id, cloneUrl: g.clone_url, defaultBranch: g.default_branch, isPrivate: g.private };
    return this.db.$transaction(async (tx: Tx) => {
      const r = await tx.repository.upsert({
        where: { organizationId_fullName: { organizationId: b.organizationId, fullName: g.full_name } },
        create: { organizationId: b.organizationId, fullName: g.full_name, ...data },
        update: data,
      });
      await emit(tx, 'repository.connected', { organizationId: b.organizationId, repositoryId: r.id }, correlationId());
      await this.audit.record(me, 'repository.connected', 'repository', r.id, { fullName: r.fullName }, tx);
      return r;
    });
  }
  @Can('repository.manage', 'repository')
  @HttpCode(204)
  @Delete('repositories/:id')
  async remove(@Me() me: Actor, @Param('id') id: string) {
    const r = await this.db.repository.delete({ where: { id } });
    await this.audit.record(me, 'repository.disconnected', 'repository', id, { fullName: r.fullName });
  }
  /** Starts or stops acting on GitHub's webhooks for this repository. The GitHub App delivers them for every repository. */
  private async setWebhook(me: Actor, id: string, webhookEnabled: boolean) {
    const r = await this.db.repository.update({ where: { id }, data: { webhookEnabled } });
    await this.audit.record(me, webhookEnabled ? 'webhook.registered' : 'webhook.removed', 'repository', id, {
      fullName: r.fullName,
    });
    return { id, webhookEnabled };
  }
  @Can('repository.manage', 'repository')
  @Post('repositories/:id/webhook')
  registerWebhook(@Me() me: Actor, @Param('id') id: string) {
    return this.setWebhook(me, id, true);
  }
  @Can('repository.manage', 'repository')
  @Delete('repositories/:id/webhook')
  removeWebhook(@Me() me: Actor, @Param('id') id: string) {
    return this.setWebhook(me, id, false);
  }
  private async withConnection(id: string) {
    const r = await this.db.repository.findUniqueOrThrow({ where: { id }, include: { connection: true } });
    return [r.connection.installationId, r.fullName, r.defaultBranch] as const;
  }
  @Can('project.read', 'repository')
  @Get('repositories/:id/branches')
  async branches(@Param('id') id: string) {
    const [i, n] = await this.withConnection(id);
    return this.github.branches(i, n);
  }
  @Can('project.read', 'repository')
  @Get('repositories/:id/commits')
  async commits(@Param('id') id: string, @Query('branch') branch?: string) {
    const [i, n, d] = await this.withConnection(id);
    return this.github.commits(i, n, branch || d);
  }
  @Can('service.write', 'organization', 'body', 'organizationId')
  @RateLimit(30)
  @Post('repositories/analyze')
  analyze(@ZBody(AnalyzeRepository) b: Out<typeof AnalyzeRepository>) {
    return this.repos.analyze(b);
  }
  @Can('service.write', 'analysis')
  @Get('analyses/:id')
  analysis(@Param('id') id: string) {
    return this.db.repositoryAnalysis.findUniqueOrThrow({ where: { id } });
  }
  @Public()
  @RateLimit(600)
  @HttpCode(202)
  @Post('webhooks/github')
  async webhook(
    @Req() req: AppRequest,
    @Headers('x-hub-signature-256') signature?: string,
    @Headers('x-github-event') event?: string,
    @Headers('x-github-delivery') delivery?: string,
  ) {
    if (
      !this.config.GITHUB_WEBHOOK_SECRET ||
      !req.rawBody ||
      !verifyGithubSignature(this.config.GITHUB_WEBHOOK_SECRET, req.rawBody, signature)
    )
      throw new AppError(401, 'BAD_SIGNATURE', 'The webhook signature is not valid');
    return this.webhooks.handle((delivery ?? randomUUID()).slice(0, 100), event ?? '', req.body as never);
  }
}
