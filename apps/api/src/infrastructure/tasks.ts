import { TASKS, type TaskKind, type TaskPayload, type TaskResult } from '@deployos/contracts';
import type { AgentTask, Prisma, Server, Tx } from '@deployos/database';
import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { TaskOutcome, TaskProgress } from '@deployos/contracts';
import { Billing } from '../billing/billing.js';
import { Config } from '../core/config.js';
import { AppError, errorsTotal, notFound } from '../core/http.js';
import { Db, listening, log } from '../core/infra.js';

export type TaskHandler<K extends TaskKind> = {
  /** Adds secrets at lease time. They are returned to the agent and never written to the task row. */
  hydrate?(task: AgentTask, payload: TaskPayload<K>): Promise<TaskPayload<K>>;
  onLease?(tx: Tx, task: AgentTask, server: Server): Promise<void>;
  onProgress?(task: AgentTask, progress: z.output<typeof TaskProgress>): Promise<void>;
  onRetry?(tx: Tx, task: AgentTask, error: string): Promise<void>;
  onSuccess?(tx: Tx, task: AgentTask, result: TaskResult<K>): Promise<void>;
  onFailure?(tx: Tx, task: AgentTask, error: string, cancelled: boolean): Promise<void>;
};

/** Durable work queue for agents. PostgreSQL holds the state, so nothing is lost if Redis or this process stops. */
@Injectable()
export class AgentTasks {
  private handlers = new Map<TaskKind, TaskHandler<TaskKind>>();
  constructor(
    private db: Db,
    private config: Config,
    private billing: Billing,
  ) {}
  register<K extends TaskKind>(kind: K, handler: TaskHandler<K>) {
    this.handlers.set(kind, handler as never);
  }

  async enqueue<K extends TaskKind>(
    tx: Tx,
    kind: K,
    payload: TaskPayload<K>,
    o: {
      subjectId: string;
      key: string;
      organizationId?: string | null;
      serverId?: string | null;
      maxAttempts?: number;
      delaySeconds?: number;
    },
  ) {
    await tx.agentTask.createMany({
      skipDuplicates: true,
      data: [
        {
          kind,
          role: TASKS[kind].role,
          payload: TASKS[kind].payload.parse(payload) as Prisma.InputJsonValue,
          subjectId: o.subjectId,
          organizationId: o.organizationId,
          serverId: o.serverId,
          idempotencyKey: o.key,
          maxAttempts: o.maxAttempts ?? 3,
          availableAt: new Date(Date.now() + (o.delaySeconds ?? 0) * 1000),
        },
      ],
    });
  }
  /** A draining server finishes work aimed at it, such as stopping containers, but takes nothing new. */
  async lease(server: Server, roles: string[], slots: number) {
    const allowed = roles.filter((r) => server.roles.includes(r));
    // Builds take turns between organizations, so one that queues hundreds cannot keep the others waiting.
    const candidates = await this.db.$queryRaw<{ id: string; organizationId: string | null; kind: string }[]>`
      SELECT id, "organizationId", kind FROM (
        SELECT id, "organizationId", kind, "createdAt", CASE WHEN kind = 'image.build' THEN row_number() OVER (PARTITION BY kind, "organizationId" ORDER BY "createdAt") ELSE 0 END AS turn
        FROM "AgentTask" WHERE status = 'PENDING' AND role = ANY(${allowed}) AND "availableAt" <= now()
        AND ("serverId" = ${server.id}::uuid OR ("serverId" IS NULL AND ${!server.draining}))) t
      ORDER BY turn, "createdAt" LIMIT 200`;
    const full = new Set<string>();
    const out: { id: string; kind: string; attempt: number; payload: unknown }[] = [];
    for (const c of candidates) {
      if (out.length >= slots) break;
      const builder = c.kind === 'image.build' ? c.organizationId : null;
      if (builder && full.has(builder)) continue;
      const task = await this.db.$transaction(async (tx) => {
        if (builder && !(await this.mayBuild(tx, builder))) {
          full.add(builder);
          return null;
        }
        const { count } = await tx.agentTask.updateMany({
          where: { id: c.id, status: 'PENDING' },
          data: { status: 'LEASED', leasedBy: server.id, attempts: { increment: 1 }, leaseUntil: this.leaseEnd() },
        });
        if (!count) return null;
        const t = await tx.agentTask.findUniqueOrThrow({ where: { id: c.id } });
        await this.handlers.get(t.kind as TaskKind)?.onLease?.(tx, t, server);
        return t;
      });
      if (!task) continue;
      try {
        const h = this.handlers.get(task.kind as TaskKind);
        out.push({
          id: task.id,
          kind: task.kind,
          attempt: task.attempts,
          payload: h?.hydrate ? await h.hydrate(task, task.payload as never) : task.payload,
        });
      } catch (e) {
        log.error({ err: e, taskId: task.id }, 'could not prepare task');
        await this.finish(task.id, server.id, {
          status: 'failed',
          error: e instanceof AppError ? e.message : 'The task could not be prepared',
          retryable: true,
        });
      }
    }
    return out;
  }
  /** Holds the account while counting, so two servers cannot both start its last allowed build. */
  private async mayBuild(tx: Tx, organizationId: string) {
    const { ownerId } = await tx.organization.findUniqueOrThrow({ where: { id: organizationId } });
    await this.billing.lock(tx, ownerId ?? organizationId);
    const p = await this.billing.policy(organizationId, tx);
    const running = (ids: string[]) =>
      tx.agentTask.count({ where: { kind: 'image.build', status: 'LEASED', organizationId: { in: ids } } });
    return (
      (await running([organizationId])) < p.organization.concurrentBuilds &&
      (await running(p.organizationIds)) < p.account.concurrentBuilds
    );
  }
  private leaseEnd = () => new Date(Date.now() + this.config.LEASE_SECONDS * 1000);
  renew = (serverId: string, ids: string[]) =>
    this.db.agentTask.updateMany({
      where: { id: { in: ids }, leasedBy: serverId, status: 'LEASED' },
      data: { leaseUntil: this.leaseEnd() },
    });
  cancellations = async (serverId: string) =>
    (
      await this.db.agentTask.findMany({
        where: { leasedBy: serverId, status: 'LEASED', cancelRequested: true },
        select: { id: true },
      })
    ).map((t) => t.id);
  async progress(id: string, serverId: string, p: z.output<typeof TaskProgress>) {
    const task = await this.db.agentTask.findFirst({ where: { id, leasedBy: serverId, status: 'LEASED' } });
    if (!task) return { cancel: true };
    await this.renew(serverId, [id]);
    await this.handlers.get(task.kind as TaskKind)?.onProgress?.(task, p);
    return { cancel: task.cancelRequested };
  }
  /** Records the outcome, then runs the owner's handler. If the handler fails, the reconciler runs it again. */
  async finish(id: string, serverId: string, outcome: z.output<typeof TaskOutcome>) {
    const task = await this.db.agentTask.findFirst({ where: { id, leasedBy: serverId } });
    if (!task) throw notFound('Task');
    if (task.status !== 'LEASED') return; // a repeated report
    let data: Prisma.AgentTaskUpdateManyMutationInput;
    if (outcome.status === 'succeeded') {
      const r = TASKS[task.kind as TaskKind].result.safeParse(outcome.result);
      data = r.success
        ? { status: 'SUCCEEDED', result: r.data as Prisma.InputJsonValue }
        : { status: 'FAILED', error: 'The worker sent an invalid result' };
    } else if (outcome.status === 'cancelled' || task.cancelRequested)
      data = { status: 'CANCELLED', error: 'Cancelled' };
    else if (outcome.retryable && task.attempts < task.maxAttempts) return this.retry(task, outcome.error);
    else data = { status: 'FAILED', error: outcome.error };
    const { count } = await this.db.agentTask.updateMany({
      where: { id, status: 'LEASED', attempts: task.attempts },
      data: { ...data, leaseUntil: null, finishedAt: new Date() },
    });
    if (count) await this.handle(id);
  }
  private async retry(task: AgentTask, error: string) {
    await this.db.$transaction(async (tx) => {
      const { count } = await tx.agentTask.updateMany({
        where: { id: task.id, status: 'LEASED', attempts: task.attempts },
        data: {
          status: 'PENDING',
          error,
          leasedBy: null,
          leaseUntil: null,
          availableAt: new Date(Date.now() + 2000 * 2 ** (task.attempts - 1)),
        },
      });
      if (count) await this.handlers.get(task.kind as TaskKind)?.onRetry?.(tx, task, error);
    });
  }
  private async handle(id: string) {
    await this.db.$transaction(async (tx) => {
      const { count } = await tx.agentTask.updateMany({
        where: { id, handledAt: null, status: { in: ['SUCCEEDED', 'FAILED', 'CANCELLED'] } },
        data: { handledAt: new Date() },
      });
      if (!count) return;
      const t = await tx.agentTask.findUniqueOrThrow({ where: { id } });
      const h = this.handlers.get(t.kind as TaskKind);
      if (t.status === 'SUCCEEDED') await h?.onSuccess?.(tx, t, t.result as never);
      else await h?.onFailure?.(tx, t, t.error ?? 'Failed', t.status === 'CANCELLED');
    });
  }
  /** Pending work is cancelled at once. Leased work is flagged and the agent aborts it. */
  async cancel(tx: Tx, subjectId: string, kinds: TaskKind[]) {
    await tx.agentTask.updateMany({
      where: { subjectId, kind: { in: kinds }, status: 'PENDING' },
      data: { status: 'CANCELLED', finishedAt: new Date(), handledAt: new Date() },
    });
    await tx.agentTask.updateMany({
      where: { subjectId, kind: { in: kinds }, status: 'LEASED' },
      data: { cancelRequested: true },
    });
  }
  /** Recovers from crashed agents and from a control plane that stopped between recording and handling an outcome. */
  async reconcile() {
    // After control-plane downtime every lease looks expired. Give agents one full lease to renew first.
    const expired =
      listening.seconds() > this.config.LEASE_SECONDS
        ? await this.db.agentTask.findMany({ where: { status: 'LEASED', leaseUntil: { lt: new Date() } }, take: 100 })
        : [];
    for (const t of expired) {
      log.warn({ taskId: t.id, kind: t.kind, serverId: t.leasedBy }, 'task lease expired');
      await this.finish(t.id, t.leasedBy!, {
        status: 'failed',
        error: 'The worker stopped responding',
        retryable: true,
      });
    }
    for (const t of await this.db.agentTask.findMany({
      where: { handledAt: null, finishedAt: { lt: new Date(Date.now() - 5000) } },
      take: 100,
    })) {
      await this.handle(t.id).catch((e) => {
        errorsTotal.inc({ job: 'task-handler' });
        log.error({ err: e, taskId: t.id }, 'task handler failed');
      });
    }
  }
}
