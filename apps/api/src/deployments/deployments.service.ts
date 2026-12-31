import {
  assertTransition,
  canTransition,
  fillStack,
  isInProgress,
  type BuildOverrides,
  type BuildPlan,
  type DeploymentState,
  type HealthCheck,
  type ServiceStack,
  type TaskPayload,
} from '@deployos/contracts';
import type { AgentTask, Container, Deployment, Prisma, Strategy, Trigger, Tx } from '@deployos/database';
import { emit } from '@deployos/events';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Billing } from '../billing/billing.js';
import { Access, Audit, correlationId, type Actor } from '../core/auth.js';
import { Config } from '../core/config.js';
import { AppError, conflict, notFound } from '../core/http.js';
import { Db, RedisService, Secrets, log } from '../core/infra.js';
import { Settings } from '../core/settings.js';
import { Domains } from '../networking/domains.js';
import { Logs } from '../observability/logs.js';
import { Variables, type Resolved } from '../variables/variables.js';
import { AgentTasks } from '../infrastructure/tasks.js';
import { CloneTokens } from '../repositories/clone-tokens.js';
import { chooseServer } from './placement.js';

/** Settings frozen when a deployment is created, so later edits to the service cannot change it or a rollback to it. */
type Snapshot = {
  repositoryUrl: string;
  rootDirectory: string;
  build: BuildOverrides;
  healthCheck: HealthCheck;
  replicas: number;
  cpu: number;
  memoryMb: number;
  isPublic: boolean;
  slug: string;
  stack?: ServiceStack | null;
};
export type CreateInput = {
  serviceId: string;
  environmentId: string;
  trigger: Trigger;
  branch?: string;
  commitSha?: string;
  commitMessage?: string;
  commitAuthor?: string;
  idempotencyKey?: string;
  reuse?: Deployment;
};
/** A version that crashes this soon after going live is replaced by the one before it, when the service asks for that. */
const ROLLBACK_WINDOW_MS = 600000;
const LIVE = ['PENDING', 'STARTING', 'RUNNING', 'CRASHED', 'STOPPING'] as const;
/** Zero for a Compose service that says nothing about a port, so it is not checked on one that was only assumed. */
const containerPort = (cfg: Snapshot, plan: BuildPlan) =>
  cfg.stack && !cfg.isPublic && (cfg.stack.portless || cfg.stack.once || plan.portSource === 'default') ? 0 : plan.port;
export const networkName = (environmentId: string) => `deployos-env-${environmentId}`;

@Injectable()
export class Deployments implements OnModuleInit {
  constructor(
    private db: Db,
    private config: Config,
    private billing: Billing,
    private tasks: AgentTasks,
    private variables: Variables,
    private secrets: Secrets,
    private domains: Domains,
    private redis: RedisService,
    private logs: Logs,
    private audit: Audit,
    private tokens: CloneTokens,
    private access: Access,
    private settings: Settings,
  ) {}

  onModuleInit() {
    this.tasks.register('image.build', {
      hydrate: async (task, p) => {
        const d = await this.db.deployment.findUniqueOrThrow({ where: { id: task.subjectId } });
        const env = await this.env(d);
        return {
          ...p,
          git: { ...p.git, token: await this.tokens.forUrl(d.organizationId, p.git.url) },
          env,
          stack: p.stack && fillStack(p.stack, Object.fromEntries(env.map((v) => [v.key, v.value]))),
        };
      },
      onLease: async (tx, task, server) => {
        const d = await this.lock(tx, task.subjectId);
        if (d.state !== 'QUEUED') return;
        await tx.build.update({
          where: { id: d.buildId! },
          data: { status: 'RUNNING', serverId: server.id, startedAt: new Date(), attempts: task.attempts },
        });
        await this.move(tx, d, 'PREPARING', `Building on ${server.name}`);
        await emit(tx, 'build.started', this.buildEvent(d), d.correlationId);
        await emit(tx, 'deployment.started', this.event({ ...d, state: 'PREPARING' }), d.correlationId);
      },
      onProgress: async (task, p) => {
        const d = await this.db.deployment.findUniqueOrThrow({ where: { id: task.subjectId } });
        if (p.commit)
          await this.db.deployment.update({
            where: { id: d.id },
            data: { commitSha: p.commit.sha, commitMessage: p.commit.message, commitAuthor: p.commit.author },
          });
        if (p.logs.length)
          await this.logs.write(
            p.logs.map((l) => ({ ...l, kind: 'BUILD' as const, serviceId: d.serviceId, deploymentId: d.id })),
          );
        await this.phase(d.id, p.phase);
      },
      onRetry: async (tx, task, error) => {
        const d = await this.lock(tx, task.subjectId);
        if (canTransition(d.state, 'QUEUED')) await this.move(tx, d, 'QUEUED', `Retrying: ${error}`);
      },
      onSuccess: async (tx, task, r) => {
        const d = await this.lock(tx, task.subjectId);
        const build = await tx.build.update({
          where: { id: d.buildId! },
          data: {
            status: 'SUCCEEDED',
            finishedAt: new Date(),
            imageBytes: BigInt(Math.round(r.imageBytes)),
            plan: r.plan as Prisma.InputJsonValue,
            report: r.report as unknown as Prisma.InputJsonValue,
          },
        });
        if (build.startedAt)
          await this.billing.meter(
            tx,
            d.organizationId,
            'build_seconds',
            (Date.now() - build.startedAt.getTime()) / 1000,
          );
        await emit(tx, 'build.completed', this.buildEvent(d), d.correlationId);
        if (!isInProgress(d.state)) return;
        const next = await tx.deployment.update({
          where: { id: d.id },
          data: {
            commitSha: r.commitSha,
            commitMessage: r.commitMessage.slice(0, 500),
            commitAuthor: r.commitAuthor.slice(0, 200),
          },
        });
        await this.schedule(tx, await this.catchUp(tx, next, 'SCHEDULING'));
      },
      onFailure: async (tx, task, error, cancelled) => {
        const d = await this.lock(tx, task.subjectId);
        const b = await tx.build.update({
          where: { id: d.buildId! },
          data: { status: cancelled ? 'CANCELLED' : 'FAILED', error, finishedAt: new Date() },
        });
        if (b.startedAt)
          await this.billing.meter(tx, d.organizationId, 'build_seconds', (Date.now() - b.startedAt.getTime()) / 1000);
        if (!cancelled) await emit(tx, 'build.failed', this.buildEvent(d), d.correlationId);
        await this.end(tx, d, cancelled ? 'CANCELLED' : 'FAILED', error);
      },
    });
    this.tasks.register('container.start', {
      hydrate: async (task, p) => {
        const d = await this.deploymentOf(task);
        const url = (
          await this.db.domain.findFirst({
            where: { serviceId: d.serviceId, environmentId: d.environmentId, verifiedAt: { not: null } },
            orderBy: { isPlatform: 'asc' },
          })
        )?.hostname;
        const env = await this.db.environment.findUniqueOrThrow({ where: { id: d.environmentId } });
        const vars = await this.env(d);
        const own = Object.fromEntries(vars.map((v) => [v.key, v.value]));
        return {
          ...p,
          stack: p.stack && fillStack(p.stack, own),
          secretKeys: vars.filter((v) => v.secret).map((v) => v.key),
          env: {
            PORT: String(p.port),
            DEPLOYOS_ENVIRONMENT: env.slug,
            DEPLOYOS_DEPLOYMENT_ID: d.id,
            DEPLOYOS_GIT_COMMIT_SHA: d.commitSha ?? '',
            ...(url ? { DEPLOYOS_PUBLIC_URL: this.config.appUrl(url) } : {}),
            ...own,
          },
        };
      },
      onLease: async (tx, task) => {
        await tx.container.updateMany({
          where: { id: task.subjectId, status: 'PENDING' },
          data: { status: 'STARTING' },
        });
      },
      onProgress: async (task, p) => {
        const d = await this.deploymentOf(task);
        if (p.logs.length)
          await this.logs.write(
            p.logs.map((l) => ({
              ...l,
              kind: 'DEPLOY' as const,
              serviceId: d.serviceId,
              deploymentId: d.id,
              containerId: task.subjectId,
            })),
          );
        await this.phase(d.id, p.phase);
      },
      onSuccess: async (tx, task, r) => {
        const d = await this.lock(
          tx,
          (await tx.container.findUniqueOrThrow({ where: { id: task.subjectId } })).deploymentId,
        );
        const c = await tx.container.update({
          where: { id: task.subjectId },
          data: { status: 'RUNNING', dockerId: r.dockerId, hostPort: r.hostPort, startedAt: new Date() },
        });
        await emit(tx, 'container.started', this.containerEvent(d, c), d.correlationId);
        if (!isInProgress(d.state)) return this.stopContainer(tx, d, c, 0, true); // cancelled while it was starting
        await this.advance(tx, d);
      },
      onFailure: async (tx, task, error, cancelled) => {
        const c = await tx.container.update({
          where: { id: task.subjectId },
          data: { status: 'CRASHED', lastError: error },
        });
        const d = await this.lock(tx, c.deploymentId);
        if (!cancelled)
          await emit(tx, 'health.check.failed', { ...this.containerEvent(d, c), reason: error }, d.correlationId);
        await this.end(tx, d, cancelled ? 'CANCELLED' : 'FAILED', error);
      },
    });
    this.tasks.register('container.stop', {
      onSuccess: async (tx, task) => {
        const c = await tx.container.findUnique({ where: { id: task.subjectId } });
        if (!c) return;
        const d = await this.lock(tx, c.deploymentId);
        const { count } = await tx.container.updateMany({
          where: { id: c.id, status: 'STOPPING' },
          data: { status: 'STOPPED', inRotation: false, stoppedAt: new Date() },
        });
        if (count) await emit(tx, 'container.stopped', this.containerEvent(d, c), d.correlationId);
        // A recreate deployment waits for the old container to stop before it starts the new one.
        const waiting = await tx.deployment.findFirst({
          where: { serviceId: d.serviceId, environmentId: d.environmentId, strategy: 'RECREATE', state: 'STARTING' },
        });
        if (waiting) await this.advance(tx, await this.lock(tx, waiting.id));
      },
    });
    this.tasks.register('container.restart', {
      onSuccess: async (tx, task, r) => {
        await tx.container.updateMany({
          where: { id: task.subjectId, status: { in: ['STARTING', 'CRASHED', 'RUNNING'] } },
          data: { status: 'RUNNING', inRotation: true, hostPort: r.hostPort, startedAt: new Date(), lastError: null },
        });
      },
      onFailure: async (tx, task, error) => {
        const c = await tx.container.update({
          where: { id: task.subjectId },
          data: { status: 'CRASHED', lastError: error },
        });
        const d = await tx.deployment.findUniqueOrThrow({ where: { id: c.deploymentId } });
        await emit(tx, 'container.crashed', { ...this.containerEvent(d, c), reason: error }, d.correlationId);
      },
    });
    this.tasks.register('image.remove', {
      onSuccess: async (tx, task) => {
        await tx.build.updateMany({ where: { id: task.subjectId }, data: { imageRemovedAt: new Date() } });
      },
    });
  }

  private deploymentOf = async (t: AgentTask) =>
    (await this.db.container.findUniqueOrThrow({ where: { id: t.subjectId }, include: { deployment: true } }))
      .deployment;
  private event = (d: Deployment, reason?: string | null) => ({
    organizationId: d.organizationId,
    deploymentId: d.id,
    serviceId: d.serviceId,
    environmentId: d.environmentId,
    state: d.state,
    reason,
  });
  private buildEvent = (d: Deployment) => ({
    organizationId: d.organizationId,
    buildId: d.buildId!,
    deploymentId: d.id,
    serviceId: d.serviceId,
  });
  private containerEvent = (d: Deployment, c: Container) => ({
    organizationId: d.organizationId,
    containerId: c.id,
    deploymentId: d.id,
    serviceId: d.serviceId,
  });
  private async lock(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT id FROM "Deployment" WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.deployment.findUniqueOrThrow({ where: { id } });
  }
  /** Serialises work on one service and environment. Always taken before deployment row locks. */
  private lockTarget = (tx: Tx, serviceId: string) =>
    tx.$queryRaw`SELECT id FROM "Service" WHERE id = ${serviceId}::uuid FOR UPDATE`;
  private async env(d: Deployment): Promise<Resolved[]> {
    return d.envSnapshot ? (JSON.parse(this.secrets.decrypt(d.envSnapshot, `deployment:${d.id}`)) as Resolved[]) : [];
  }

  /** The only place that changes a deployment's state. */
  private async move(tx: Tx, d: Deployment, to: DeploymentState, message?: string): Promise<Deployment> {
    assertTransition(d.state, to);
    const finished = !isInProgress(to);
    const next = await tx.deployment.update({
      where: { id: d.id },
      data: {
        state: to,
        ...(to === 'PREPARING' || to === 'ROLLING_BACK' ? { startedAt: d.startedAt ?? new Date() } : {}),
        ...(finished && !d.finishedAt ? { finishedAt: new Date() } : {}),
        ...(to === 'FAILED' ? { failureReason: message } : {}),
      },
    });
    await tx.deploymentEvent.create({
      data: { deploymentId: d.id, fromState: d.state, toState: to, message: message?.slice(0, 2000) },
    });
    this.redis.publish(`org:${d.organizationId}`, { type: 'deployment', id: d.id, serviceId: d.serviceId, state: to });
    return next;
  }
  private async phase(id: string, to?: DeploymentState) {
    if (!to) return;
    await this.db.$transaction(async (tx) => {
      const d = await this.catchUp(tx, await this.lock(tx, id), to);
      if (canTransition(d.state, to)) await this.move(tx, d, to);
    });
  }
  /** Progress reports can be lost on the network. Later evidence proves the earlier build steps happened, so record them. */
  private async catchUp(tx: Tx, d: Deployment, to: DeploymentState) {
    const steps: DeploymentState[] = ['QUEUED', 'PREPARING', 'CLONING', 'DETECTING', 'BUILDING'],
      target = steps.indexOf(to);
    for (
      let i = steps.indexOf(d.state);
      i >= 0 && i + 1 < steps.length && (target < 0 ? ['PUSHING', 'SCHEDULING'].includes(to) : i + 1 < target);
      i++
    )
      d = await this.move(tx, d, steps[i + 1]!);
    return d;
  }

  async create(input: CreateInput, actor: Actor | null) {
    if (input.idempotencyKey) {
      const existing = await this.db.deployment.findUnique({
        where: { serviceId_idempotencyKey: { serviceId: input.serviceId, idempotencyKey: input.idempotencyKey } },
      });
      if (existing) return existing;
    }
    const service = await this.db.service.findUniqueOrThrow({
      where: { id: input.serviceId },
      include: { project: true },
    });
    const organizationId = service.project.organizationId;
    await this.access.requireActive(organizationId);
    if ((await this.settings.all()).deploymentsPaused)
      throw new AppError(503, 'DEPLOYMENTS_PAUSED', 'Deployments are paused for maintenance. Try again later.');
    const src = input.reuse;
    const vars = src
      ? await this.env(src)
      : await this.variables.resolve(service.projectId, service.id, input.environmentId);
    const config: Snapshot = src
      ? (src.config as Snapshot)
      : {
          repositoryUrl: service.repositoryUrl,
          rootDirectory: service.rootDirectory,
          build: service.build as BuildOverrides,
          healthCheck: service.healthCheck as HealthCheck,
          replicas: service.replicas,
          cpu: service.cpu,
          memoryMb: service.memoryMb,
          isPublic: service.isPublic,
          slug: service.slug,
          stack: service.stack as ServiceStack | null,
        };
    const id = randomUUID();
    const seconds =
      (src ? 0 : this.config.BUILD_TIMEOUT_SECONDS * 2) +
      config.healthCheck.timeoutSeconds * config.replicas +
      900 +
      (config.stack?.dependsOn.length ? this.config.BUILD_TIMEOUT_SECONDS * 2 : 0);
    return this.db.$transaction(async (tx) => {
      const { organization: limits } = await this.billing.reserve(
        tx,
        organizationId,
        {
          deploymentsPerMonth: 1,
          containers: config.replicas,
          totalCpu: config.cpu * config.replicas,
          totalMemoryMb: config.memoryMb * config.replicas,
          bandwidthMbPerMonth: 0,
          ...(src ? {} : { buildMinutesPerMonth: 0 }),
        },
        { serviceId: service.id, environmentId: input.environmentId },
      );
      // Checked again now that the account is locked. See `halt`.
      await this.access.requireActive(organizationId, tx);
      await this.lockTarget(tx, service.id);
      if (input.idempotencyKey) {
        const again = await tx.deployment.findUnique({
          where: { serviceId_idempotencyKey: { serviceId: service.id, idempotencyKey: input.idempotencyKey } },
        });
        if (again) return again;
      }
      const last = await tx.deployment.aggregate({ where: { serviceId: service.id }, _max: { number: true } });
      const hasVolume = await tx.volume.count({ where: { serviceId: service.id, environmentId: input.environmentId } });
      const buildId = src?.buildId ?? randomUUID();
      const imageTag = `${this.config.REGISTRY_URL ? `${this.config.REGISTRY_URL}/` : ''}deployos/${service.id}:${buildId.slice(0, 12)}`;
      if (!src) await tx.build.create({ data: { id: buildId, organizationId, serviceId: service.id, imageTag } });
      const d = await tx.deployment.create({
        data: {
          id,
          organizationId,
          projectId: service.projectId,
          serviceId: service.id,
          environmentId: input.environmentId,
          buildId,
          number: (last._max.number ?? 0) + 1,
          trigger: input.trigger,
          // Two containers must never write to the same volume at once.
          strategy: hasVolume ? 'RECREATE' : (service.strategy as Strategy),
          branch: input.branch ?? src?.branch ?? service.branch,
          commitSha: input.commitSha ?? src?.commitSha,
          commitMessage: input.commitMessage?.slice(0, 500) ?? src?.commitMessage,
          commitAuthor: input.commitAuthor?.slice(0, 200) ?? src?.commitAuthor,
          config: config as unknown as Prisma.InputJsonValue,
          envSnapshot: this.secrets.encrypt(JSON.stringify(vars), `deployment:${id}`),
          sourceDeploymentId: src?.id,
          createdById: actor?.user.id,
          idempotencyKey: input.idempotencyKey,
          correlationId: correlationId(),
          deadlineAt: new Date(Date.now() + Math.min(seconds, limits.deploySeconds) * 1000),
          events: { create: { toState: 'QUEUED' } },
        },
      });
      await tx.serviceTarget.upsert({
        where: { serviceId_environmentId: { serviceId: service.id, environmentId: input.environmentId } },
        create: { serviceId: service.id, environmentId: input.environmentId },
        update: {},
      });
      // The newest request wins, so an older build can never go live after it.
      for (const old of await tx.deployment.findMany({
        where: {
          serviceId: service.id,
          environmentId: input.environmentId,
          id: { not: id },
          state: { notIn: ['ACTIVE', 'FAILED', 'CANCELLED', 'STOPPED'] },
        },
      }))
        await this.end(tx, await this.lock(tx, old.id), 'CANCELLED', `Replaced by deployment #${d.number}`);
      await emit(tx, 'deployment.requested', this.event(d), d.correlationId);
      await this.billing.meter(tx, organizationId, 'deployments', 1);
      if (config.isPublic) await this.domains.ensurePlatformDomain(tx, service, service.project, input.environmentId);
      if (actor)
        await this.audit.record(
          actor,
          src ? `deployment.${input.trigger.toLowerCase()}` : 'deployment.created',
          'deployment',
          id,
          { number: d.number, service: service.name },
          tx,
          organizationId,
        );
      this.redis.publish(`org:${organizationId}`, { type: 'deployment', id, serviceId: service.id, state: 'QUEUED' });
      if (src)
        return this.schedule(
          tx,
          await this.move(tx, d, 'ROLLING_BACK', `Reusing the image from deployment #${src.number}`),
        );
      await emit(tx, 'build.requested', this.buildEvent(d), d.correlationId);
      await this.tasks.enqueue(
        tx,
        'image.build',
        {
          git: { url: config.repositoryUrl, branch: d.branch, commitSha: d.commitSha, token: null },
          rootDirectory: config.rootDirectory,
          overrides: config.build,
          imageTag,
          push: !!this.config.REGISTRY_URL,
          timeoutSeconds: Math.max(60, Math.min(this.config.BUILD_TIMEOUT_SECONDS, limits.buildSeconds)),
          env: [],
          stack: config.stack ?? null,
        },
        { subjectId: id, organizationId, key: `build:${buildId}`, maxAttempts: 2 },
      );
      return d;
    });
  }

  /** Reuses a finished image: rollback to an older version, or starting a stopped service. */
  async reuse(deploymentId: string, trigger: 'ROLLBACK' | 'REDEPLOY', actor: Actor | null, idempotencyKey?: string) {
    const src = await this.db.deployment.findUniqueOrThrow({ where: { id: deploymentId }, include: { build: true } });
    if (!src.build || src.build.status !== 'SUCCEEDED')
      throw conflict('This deployment has no finished image to go back to');
    if (src.build.imageRemovedAt)
      throw conflict('The image for this deployment was cleaned up. Deploy the commit again instead.');
    if (!(await this.db.service.findFirst({ where: { id: src.serviceId, deletedAt: null } })))
      throw notFound('Service');
    return this.create(
      { serviceId: src.serviceId, environmentId: src.environmentId, trigger, idempotencyKey, reuse: src },
      actor,
    );
  }

  private async schedule(tx: Tx, d: Deployment): Promise<Deployment> {
    const cfg = d.config as Snapshot;
    d = await this.move(tx, d, 'SCHEDULING');
    const build = await tx.build.findUniqueOrThrow({ where: { id: d.buildId! } });
    const volume = await tx.volume.findFirst({ where: { serviceId: d.serviceId, environmentId: d.environmentId } });
    // Without a registry the image exists only on the server that built it.
    const pinned =
      volume?.serverId ??
      (this.config.REGISTRY_URL ? (await this.sharedVolumes(tx, d)).serverId : null) ??
      (this.config.REGISTRY_URL ? null : build.serverId);
    const servers = await tx.server.findMany({
      where: { status: 'ONLINE', draining: false, roles: { has: 'runtime' }, ...(pinned ? { id: pinned } : {}) },
      include: {
        containers: { where: { status: { in: [...LIVE] } }, include: { deployment: { select: { config: true } } } },
        databases: { select: { memoryMb: true } },
      },
    });
    if (volume && !this.config.REGISTRY_URL && volume.serverId !== build.serverId)
      return this.end(
        tx,
        d,
        'FAILED',
        'The volume and the image are on different servers. Configure an image registry to deploy across servers.',
      );
    const load = servers.map((s) => ({
      id: s.id,
      memoryMb: s.memoryMb,
      reservedMb:
        s.containers.reduce((n, c) => n + (c.deployment.config as Snapshot).memoryMb, 0) +
        s.databases.reduce((n, x) => n + x.memoryMb, 0),
    }));
    for (let replica = 0; replica < cfg.replicas; replica++) {
      const s = chooseServer(load, cfg.memoryMb);
      if (!s)
        return this.end(
          tx,
          d,
          'FAILED',
          servers.length
            ? `No runtime server has ${cfg.memoryMb} MB of memory free`
            : 'No runtime server is available. Check that an execution server is online.',
        );
      s.reservedMb += cfg.memoryMb;
      const id = randomUUID();
      await tx.container.create({
        data: {
          id,
          deploymentId: d.id,
          serverId: s.id,
          replica,
          name: `dos-${cfg.slug.slice(0, 30)}-${d.number}-${id.slice(0, 8)}`,
        },
      });
    }
    return this.advance(tx, await this.move(tx, d, 'STARTING'));
  }

  /** Moves a rollout forward from what is in the database. Safe to call at any time and any number of times. */
  private async advance(tx: Tx, d: Deployment): Promise<Deployment> {
    if (!isInProgress(d.state)) return d;
    const mine = await tx.container.findMany({ where: { deploymentId: d.id }, orderBy: { replica: 'asc' } });
    const old = await this.previous(tx, d);
    if (mine.every((c) => c.status === 'PENDING')) {
      const wait = await this.waitsFor(tx, d);
      if (wait?.failed) return this.end(tx, d, 'FAILED', `Not started, because ${wait.name} is not running`);
      if (wait) return d; // tried again by the reconciler
    }
    if (d.strategy === 'RECREATE') {
      for (const c of old.filter((x) => ['RUNNING', 'CRASHED', 'STARTING'].includes(x.status)))
        await this.stopContainer(tx, d, c, 0, false);
      if (await tx.container.count({ where: { id: { in: old.map((c) => c.id) }, status: 'STOPPING' } })) return d;
    }
    const healthy = mine.filter((c) => c.status === 'RUNNING');
    if (healthy.length === mine.length) return this.activate(tx, d, mine, old);
    let waiting = mine.filter((c) => c.status === 'PENDING');
    if (d.strategy === 'ROLLING') {
      // Shift traffic one replica at a time. Old replicas stay warm until the end so a failure can be undone at once.
      for (const [i, c] of healthy.entries()) {
        await tx.container.update({ where: { id: c.id }, data: { inRotation: true } });
        if (old[i]) await tx.container.update({ where: { id: old[i].id }, data: { inRotation: false } });
      }
      waiting = mine.some((c) => c.status === 'STARTING') ? [] : waiting.slice(0, 1);
    }
    for (const c of waiting) await this.startContainer(tx, d, c);
    return d;
  }
  /** A service this one needs that has never been live here. Later updates do not wait, because the old version runs. */
  private async waitsFor(tx: Tx, d: Deployment) {
    const needs = (d.config as Snapshot).stack?.dependsOn ?? [];
    if (!needs.length) return null;
    const where = { environmentId: d.environmentId };
    const services = await tx.service.findMany({
      where: { projectId: d.projectId, slug: { in: needs }, deletedAt: null },
      include: { targets: { where }, deployments: { where, orderBy: { number: 'desc' }, take: 1 } },
    });
    // A job such as a migration runs again with every update, and the new version may need what it does.
    const again = (s: (typeof services)[number]) => {
      const last = s.deployments[0]!;
      return (
        !!(s.stack as ServiceStack | null)?.once &&
        (isInProgress(last.state) || (last.state === 'FAILED' && !!last.finishedAt && last.finishedAt > d.createdAt))
      );
    };
    const missing = services
      .filter(
        (s) =>
          s.deployments[0] && s.deployments[0].state !== 'STOPPED' && (!s.targets[0]?.activeDeploymentId || again(s)),
      )
      .map((s) => ({ name: s.name, failed: !isInProgress(s.deployments[0]!.state) }));
    return missing.find((m) => m.failed) ?? missing[0] ?? null;
  }
  private async startWaiting() {
    const waiting = await this.db.deployment.findMany({
      where: { state: 'STARTING', containers: { every: { status: 'PENDING' } } },
      select: { id: true },
      take: 100,
    });
    for (const w of waiting)
      await this.db
        .$transaction(async (tx) => this.advance(tx, await this.lock(tx, w.id)))
        .catch((e) => log.error({ err: e, deploymentId: w.id }, 'could not continue a waiting deployment'));
  }
  private async previous(tx: Tx, d: Deployment) {
    const t = await tx.serviceTarget.findUnique({
      where: { serviceId_environmentId: { serviceId: d.serviceId, environmentId: d.environmentId } },
    });
    return t?.activeDeploymentId
      ? tx.container.findMany({ where: { deploymentId: t.activeDeploymentId }, orderBy: { replica: 'asc' } })
      : [];
  }
  private async sharedVolumes(tx: Tx, d: Deployment) {
    const wanted = (d.config as Snapshot).stack?.shared ?? [];
    const volumes = wanted.length
      ? await tx.volume.findMany({
          where: {
            projectId: d.projectId,
            environmentId: d.environmentId,
            name: { in: wanted.map((w) => w.name) },
          },
        })
      : [];
    return {
      serverId: volumes[0]?.serverId ?? null,
      mounts: wanted.flatMap((w) => {
        const v = volumes.find((x) => x.name === w.name);
        return v ? [{ volumeName: v.dockerName, path: w.path }] : [];
      }),
    };
  }
  private async startContainer(tx: Tx, d: Deployment, c: Container) {
    const cfg = d.config as Snapshot;
    const build = await tx.build.findUniqueOrThrow({ where: { id: d.buildId! } });
    const plan = build.plan as BuildPlan;
    const volumes = await tx.volume.findMany({
      where: { serviceId: d.serviceId, environmentId: d.environmentId, mountPath: { not: null } },
    });
    const shared = await this.sharedVolumes(tx, d);
    const payload: TaskPayload<'container.start'> = {
      containerId: c.id,
      name: c.name,
      imageTag: build.imageTag,
      pull: !!this.config.REGISTRY_URL,
      networkName: networkName(d.environmentId),
      alias: cfg.slug,
      stack: cfg.stack ?? null,
      port: containerPort(cfg, plan),
      publish: cfg.isPublic,
      cpu: cfg.cpu,
      memoryMb: cfg.memoryMb,
      startCommand: plan.dockerfilePath ? (cfg.build.startCommand ?? null) : null,
      mounts: [...volumes.map((v) => ({ volumeName: v.dockerName, path: v.mountPath! })), ...shared.mounts],
      healthCheck: { ...cfg.healthCheck, path: cfg.healthCheck.path ?? plan.healthCheckPath },
      labels: {
        'deployos.managed': 'true',
        'deployos.container': c.id,
        'deployos.service': d.serviceId,
        'deployos.organization': d.organizationId,
      },
      env: {},
      secretKeys: [],
    };
    await this.tasks.enqueue(tx, 'container.start', payload, {
      subjectId: c.id,
      organizationId: d.organizationId,
      serverId: c.serverId,
      key: `start:${c.id}`,
      maxAttempts: 2,
    });
  }
  /** One transaction moves all traffic: Traefik reads `inRotation`, so users never see a gap. */
  private async activate(tx: Tx, d: Deployment, mine: Container[], old: Container[]) {
    if (d.state === 'STARTING') d = await this.move(tx, d, 'HEALTH_CHECKING');
    const where = { serviceId_environmentId: { serviceId: d.serviceId, environmentId: d.environmentId } };
    const target = await tx.serviceTarget.findUniqueOrThrow({ where });
    await tx.container.updateMany({ where: { id: { in: mine.map((c) => c.id) } }, data: { inRotation: true } });
    await tx.container.updateMany({ where: { id: { in: old.map((c) => c.id) } }, data: { inRotation: false } });
    await tx.serviceTarget.update({ where, data: { activeDeploymentId: d.id } });
    if (target.activeDeploymentId) {
      const prev = await this.lock(tx, target.activeDeploymentId);
      if (prev.state === 'ACTIVE') await this.move(tx, prev, 'STOPPED', `Replaced by deployment #${d.number}`);
    }
    d = await this.move(tx, d, 'ACTIVE');
    for (const c of old) await this.stopContainer(tx, d, c, this.config.DRAIN_SECONDS, true);
    await emit(
      tx,
      d.trigger === 'ROLLBACK' ? 'deployment.rolled_back' : 'deployment.completed',
      this.event(d),
      d.correlationId,
    );
    return d;
  }
  private async stopContainer(tx: Tx, d: Deployment, c: Container, delaySeconds: number, remove: boolean) {
    if (c.status !== 'STOPPED')
      await tx.container.update({ where: { id: c.id }, data: { status: 'STOPPING', inRotation: false } });
    await this.tasks.enqueue(
      tx,
      'container.stop',
      { name: c.name, graceSeconds: 15, remove },
      {
        delaySeconds,
        subjectId: c.id,
        organizationId: d.organizationId,
        serverId: c.serverId,
        key: `stop:${c.id}:${remove ? 'remove' : d.id}`,
        maxAttempts: 10,
      },
    );
  }
  /** Ends an unfinished deployment, removes its containers, and puts the previous version back in service. */
  private async end(tx: Tx, d: Deployment, to: 'FAILED' | 'CANCELLED', reason: string): Promise<Deployment> {
    if (!isInProgress(d.state)) return d;
    d = await this.move(tx, d, to, reason);
    await this.tasks.cancel(tx, d.id, ['image.build']);
    await tx.build.updateMany({
      where: { id: d.buildId!, status: 'QUEUED' },
      data: { status: 'CANCELLED', finishedAt: new Date() },
    });
    for (const c of await tx.container.findMany({ where: { deploymentId: d.id } })) {
      await this.tasks.cancel(tx, c.id, ['container.start']);
      await this.stopContainer(tx, d, c, 0, true);
    }
    for (const c of await this.previous(tx, d)) {
      if (c.status === 'RUNNING') await tx.container.update({ where: { id: c.id }, data: { inRotation: true } });
      if (['STOPPED', 'STOPPING'].includes(c.status)) {
        await tx.container.update({ where: { id: c.id }, data: { status: 'STARTING' } });
        await this.restartContainer(tx, d, c, `restore:${d.id}:${c.id}`);
      }
    }
    await emit(
      tx,
      to === 'FAILED' ? 'deployment.failed' : 'deployment.cancelled',
      this.event(d, reason),
      d.correlationId,
    );
    return d;
  }
  private async restartContainer(tx: Tx, d: Deployment, c: Container, key: string) {
    const owner = await tx.deployment.findUniqueOrThrow({ where: { id: c.deploymentId }, include: { build: true } });
    const cfg = owner.config as Snapshot,
      plan = owner.build!.plan as BuildPlan;
    await this.tasks.enqueue(
      tx,
      'container.restart',
      {
        name: c.name,
        port: containerPort(cfg, plan),
        healthCheck: { ...cfg.healthCheck, path: cfg.healthCheck.path ?? plan.healthCheckPath },
        ownHealth: !!cfg.stack?.healthCommand,
      },
      { subjectId: c.id, organizationId: d.organizationId, serverId: c.serverId, key, maxAttempts: 2 },
    );
  }

  async cancel(id: string, actor: Actor, asAdmin = false) {
    return this.db.$transaction(async (tx) => {
      const d = await this.lock(tx, id);
      if (!isInProgress(d.state)) throw conflict(`This deployment already finished (${d.state.toLowerCase()})`);
      if (asAdmin) await this.audit.admin(actor, 'deployment.cancelled', 'deployment', id, {}, d.organizationId, tx);
      else await this.audit.record(actor, 'deployment.cancelled', 'deployment', id, {}, tx);
      return this.end(tx, d, 'CANCELLED', `Cancelled by ${asAdmin ? 'a platform administrator' : actor.user.name}`);
    });
  }
  /** Ends everything unfinished in these organizations. Running apps stay up unless `stopApps` is set. */
  async halt(organizationIds: string[], stopApps: boolean, message: string) {
    // Deployments being created hold their account's lock. Waiting for it means they are all visible below, and any that
    // take the lock later see the suspension.
    const owners = await this.db.organization.findMany({
      where: { id: { in: organizationIds } },
      select: { id: true, ownerId: true },
    });
    for (const account of new Set(owners.map((o) => o.ownerId ?? o.id)))
      await this.db.$transaction((tx) => this.billing.lock(tx, account), { timeout: 30000 });
    if (stopApps) {
      const targets = await this.db.serviceTarget.findMany({
        where: { service: { project: { organizationId: { in: organizationIds } } } },
      });
      for (const t of targets) await this.stopTarget(t.serviceId, t.environmentId, message);
      return;
    }
    const open = await this.db.deployment.findMany({
      where: {
        organizationId: { in: organizationIds },
        state: { notIn: ['ACTIVE', 'FAILED', 'CANCELLED', 'STOPPED'] },
      },
      select: { id: true },
    });
    for (const d of open)
      await this.db.$transaction(async (tx) => this.end(tx, await this.lock(tx, d.id), 'CANCELLED', message));
  }
  /** Goes back one version when a new one crashes soon after going live and the service has this policy. */
  private async rollBackCrashed() {
    const crashed = await this.db.deployment.findMany({
      where: {
        state: 'ACTIVE',
        trigger: { not: 'ROLLBACK' },
        finishedAt: { gt: new Date(Date.now() - ROLLBACK_WINDOW_MS) },
        service: { autoRollback: true, deletedAt: null },
        containers: { some: { OR: [{ status: 'CRASHED' }, { restartCount: { gt: 0 } }] } },
      },
      take: 50,
    });
    for (const d of crashed) {
      const previous = await this.db.deployment.findFirst({
        where: {
          serviceId: d.serviceId,
          environmentId: d.environmentId,
          state: 'STOPPED',
          number: { lt: d.number },
          build: { status: 'SUCCEEDED', imageRemovedAt: null },
        },
        orderBy: { number: 'desc' },
      });
      if (!previous) continue;
      const newer = { serviceId: d.serviceId, environmentId: d.environmentId, number: { gt: d.number } };
      if (await this.db.deployment.count({ where: newer })) continue; // someone is already fixing it
      await this.reuse(previous.id, 'ROLLBACK', null, `auto-rollback:${d.id}`).then(
        (r) => log.info({ deploymentId: d.id, rollbackId: r.id }, 'rolled back a crashing version'),
        (e: Error) => log.warn({ err: e.message, deploymentId: d.id }, 'automatic rollback was not possible'),
      );
    }
  }
  async restart(serviceId: string, environmentId: string) {
    const t = await this.db.serviceTarget.findUnique({
      where: { serviceId_environmentId: { serviceId, environmentId } },
    });
    if (!t?.activeDeploymentId) throw conflict('This service is not running');
    const d = await this.db.deployment.findUniqueOrThrow({
      where: { id: t.activeDeploymentId },
      include: { containers: true },
    });
    const run = randomUUID();
    await this.db.$transaction(async (tx) => {
      for (const c of d.containers) await this.restartContainer(tx, d, c, `restart:${run}:${c.id}`);
    });
    return { restarting: d.containers.length };
  }
  async stopTarget(serviceId: string, environmentId: string, message = 'Stopped') {
    await this.db.$transaction(async (tx) => {
      await this.lockTarget(tx, serviceId);
      for (const p of await tx.deployment.findMany({
        where: { serviceId, environmentId, state: { notIn: ['ACTIVE', 'FAILED', 'CANCELLED', 'STOPPED'] } },
      }))
        await this.end(tx, await this.lock(tx, p.id), 'CANCELLED', message);
      const where = { serviceId_environmentId: { serviceId, environmentId } };
      const t = await tx.serviceTarget.findUnique({ where });
      if (!t?.activeDeploymentId) return;
      const d = await this.move(tx, await this.lock(tx, t.activeDeploymentId), 'STOPPED', message);
      await tx.serviceTarget.update({ where, data: { activeDeploymentId: null } });
      for (const c of await tx.container.findMany({ where: { deploymentId: d.id } }))
        await this.stopContainer(tx, d, c, 0, true);
    });
  }
  /** Enforces deadlines, for example when no build worker is online. */
  async reconcile() {
    const late = await this.db.deployment.findMany({
      where: { state: { notIn: ['ACTIVE', 'FAILED', 'CANCELLED', 'STOPPED'] }, deadlineAt: { lt: new Date() } },
      take: 50,
    });
    for (const x of late)
      await this.db
        .$transaction(async (tx) => {
          const d = await this.lock(tx, x.id);
          await this.end(
            tx,
            d,
            'FAILED',
            d.state === 'QUEUED'
              ? 'No build worker picked this up in time'
              : `Timed out while ${d.state.toLowerCase().replace('_', ' ')}`,
          );
        })
        .catch((e) => log.error({ err: e, deploymentId: x.id }, 'deadline handling failed'));
    await this.startWaiting();
    await this.rollBackCrashed();
  }
  /** Keeps the newest images of each service plus any that are running, and removes the rest. */
  async cleanImages() {
    const services = await this.db.build.groupBy({
      by: ['serviceId'],
      where: { status: 'SUCCEEDED', imageRemovedAt: null },
      _count: true,
    });
    for (const s of services.filter((x) => x._count > this.config.IMAGES_TO_KEEP)) {
      const used = await this.db.serviceTarget.findMany({
        where: { serviceId: s.serviceId, activeDeploymentId: { not: null } },
      });
      const busy = await this.db.deployment.findMany({
        where: {
          serviceId: s.serviceId,
          OR: [
            { id: { in: used.map((u) => u.activeDeploymentId!) } },
            { state: { notIn: ['ACTIVE', 'FAILED', 'CANCELLED', 'STOPPED'] } },
          ],
        },
        select: { buildId: true },
      });
      const stale = await this.db.build.findMany({
        where: {
          serviceId: s.serviceId,
          status: 'SUCCEEDED',
          imageRemovedAt: null,
          serverId: { not: null },
          id: { notIn: busy.map((b) => b.buildId!) },
        },
        orderBy: { createdAt: 'desc' },
        skip: this.config.IMAGES_TO_KEEP,
      });
      await this.db.$transaction(async (tx) => {
        for (const b of stale)
          await this.tasks.enqueue(
            tx,
            'image.remove',
            { imageTags: [b.imageTag] },
            { subjectId: b.id, organizationId: b.organizationId, serverId: b.serverId, key: `image-remove:${b.id}` },
          );
      });
    }
  }
}
