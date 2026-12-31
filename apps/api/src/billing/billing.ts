import {
  AssignPlan,
  CreatePlan,
  DEFAULT_PLANS,
  LIMITS,
  PlanInput,
  type LimitKey,
  type Out,
  type PlanLimits,
  type UsageMetric,
} from '@deployos/contracts';
import type { Prisma, Tx } from '@deployos/database';
import { emit } from '@deployos/events';
import { Controller, Delete, Get, HttpCode, Injectable, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Audit, Can, Me, PlatformAdmin, correlationId, type Actor } from '../core/auth.js';
import { AppError, ZBody, conflict, invalid, notFound } from '../core/http.js';
import { Db, log } from '../core/infra.js';
import { Settings } from '../core/settings.js';

/** Implement this to connect a payment provider. Until then no charge or paid subscription can be created. */
export interface BillingProvider {
  readonly name: string;
  createCheckout(organizationId: string, planId: string): Promise<{ url: string }>;
}
export const BILLING_PROVIDER: BillingProvider | null = null as BillingProvider | null;
export const hourStart = (d = new Date()) => new Date(Math.floor(d.getTime() / 3600000) * 3600000);
export const monthStart = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));

/** Limits that are counted. The rest cap a single container, build or deployment. */
export type Counted = Extract<
  LimitKey,
  | 'projects'
  | 'services'
  | 'databases'
  | 'containers'
  | 'deploymentsPerMonth'
  | 'buildMinutesPerMonth'
  | 'totalCpu'
  | 'totalMemoryMb'
  | 'storageMb'
  | 'bandwidthMbPerMonth'
>;
/** These are used up by running, so the request that reaches the limit is still allowed. */
const METERED = new Set<Counted>(['buildMinutesPerMonth', 'bandwidthMbPerMonth']);
type Overrides = Partial<PlanLimits>;
type Target = { serviceId: string; environmentId: string };

@Injectable()
export class Billing {
  constructor(
    private db: Db,
    private settings: Settings,
  ) {}
  /**
   * Two sets of limits apply. `organization` is its plan with administrator changes. `account` covers everything the
   * same owner has, so creating more organizations never gives anyone more than their best plan.
   */
  async policy(organizationId: string, tx: Tx = this.db) {
    const include = { subscription: { include: { plan: true } }, quota: true } as const;
    const org = await tx.organization.findUniqueOrThrow({
      where: { id: organizationId },
      include: { ...include, owner: { include: { quota: true } } },
    });
    const all = org.ownerId
      ? await tx.organization.findMany({ where: { ownerId: org.ownerId, deletedAt: null }, include })
      : [org];
    const user = (org.owner?.quota?.limits ?? {}) as Overrides;
    const of = (o: (typeof all)[number]): PlanLimits => ({
      ...DEFAULT_PLANS.free.limits,
      ...(o.subscription?.plan.limits as Overrides | undefined),
      ...user,
      ...(o.quota?.limits as Overrides | undefined),
    });
    const each = all.map(of);
    const account = Object.fromEntries(
      (Object.keys(LIMITS) as LimitKey[]).map((k) => [k, user[k] ?? Math.max(...each.map((l) => l[k]))]),
    ) as PlanLimits;
    return { organization: of(org), account, organizationIds: all.map((o) => o.id), ownerId: org.ownerId };
  }
  limits = async (organizationId: string) => (await this.policy(organizationId)).organization;

  /** What a set of organizations uses now. `except` leaves out one service that is about to be replaced. */
  async counted(ids: string[], tx: Tx = this.db, except?: Target): Promise<Record<Counted, number>> {
    const organizationId = { in: ids };
    const none = '00000000-0000-0000-0000-000000000000';
    const [projects, services, databases, storage, month, [apps]] = await Promise.all([
      tx.project.count({ where: { organizationId, deletedAt: null } }),
      tx.service.count({ where: { deletedAt: null, project: { organizationId, deletedAt: null } } }),
      tx.databaseInstance.aggregate({ where: { organizationId }, _count: true, _sum: { cpu: true, memoryMb: true } }),
      tx.volume.aggregate({ where: { organizationId }, _sum: { sizeMb: true } }),
      tx.usageRecord.groupBy({
        by: ['metric'],
        where: { organizationId, period: { gte: monthStart() } },
        _sum: { quantity: true },
      }),
      // One row for each running or starting service. A rollout briefly runs two versions, which is not held against it.
      tx.$queryRaw<{ n: number; cpu: number; mem: number }[]>`
        SELECT coalesce(sum(r), 0)::int AS n, coalesce(sum(r * cpu), 0)::float8 AS cpu, coalesce(sum(r * mem), 0)::float8 AS mem FROM (
          SELECT DISTINCT ON ("serviceId", "environmentId") (config->>'replicas')::int AS r, (config->>'cpu')::float8 AS cpu, (config->>'memoryMb')::float8 AS mem
          FROM "Deployment" WHERE "organizationId" = ANY(${ids}::uuid[]) AND state NOT IN ('FAILED', 'CANCELLED', 'STOPPED')
          AND NOT ("serviceId" = ${except?.serviceId ?? none}::uuid AND "environmentId" = ${except?.environmentId ?? none}::uuid)
          ORDER BY "serviceId", "environmentId", number DESC) x`,
    ]);
    const of = (m: UsageMetric) => month.find((r) => r.metric === m)?._sum.quantity ?? 0;
    return {
      projects,
      services,
      databases: databases._count,
      containers: apps!.n + databases._count,
      totalCpu: apps!.cpu + (databases._sum.cpu ?? 0),
      totalMemoryMb: apps!.mem + (databases._sum.memoryMb ?? 0),
      storageMb: storage._sum.sizeMb ?? 0,
      deploymentsPerMonth: of('deployments'),
      buildMinutesPerMonth: of('build_seconds') / 60,
      bandwidthMbPerMonth: of('network_egress_bytes') / 1048576,
    };
  }
  /** Members and invitations are counted for each organization, never for the whole account. */
  members = async (organizationId: string, tx: Tx = this.db) =>
    (await tx.organizationMember.count({ where: { organizationId } })) +
    (await tx.invitation.count({ where: { organizationId, acceptedAt: null, expiresAt: { gt: new Date() } } }));
  async assertMembers(organizationId: string) {
    const { members } = await this.limits(organizationId);
    if ((await this.members(organizationId)) >= members)
      throw this.refuse('Your plan', 'members', members, organizationId);
  }
  /**
   * Checks limits and holds the account until the transaction ends, so two requests at once cannot both take the last
   * place. Call it in the transaction that creates the resource, before taking any other lock.
   */
  async reserve(tx: Tx, organizationId: string, need: Partial<Record<Counted, number>>, except?: Target) {
    const { ownerId } = await tx.organization.findUniqueOrThrow({ where: { id: organizationId } });
    await this.lock(tx, ownerId ?? organizationId);
    const p = await this.policy(organizationId, tx);
    for (const [limits, ids, who] of [
      [p.organization, [organizationId], 'Your plan'],
      ...(p.organizationIds.length > 1 ? [[p.account, p.organizationIds, 'Your account'] as const] : []),
    ] as const) {
      const used = await this.counted([...ids], tx, except);
      for (const [k, add] of Object.entries(need) as [Counted, number][])
        if (METERED.has(k) ? used[k] >= limits[k] : used[k] + add > limits[k] + 1e-9)
          throw this.refuse(who, k, limits[k], organizationId, used[k]);
    }
    return p;
  }
  lock = (tx: Tx, account: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(4203, hashtext(${account}))`;
  private refuse(who: string, key: LimitKey, allowed: number, organizationId: string, used = allowed) {
    // Recorded outside the caller's transaction, which is about to be undone.
    void emit(this.db, 'quota.exceeded', { organizationId, limit: key, used, allowed }, correlationId()).catch((e) =>
      log.warn({ err: (e as Error).message }, 'could not record a reached limit'),
    );
    const name = LIMITS[key];
    return new AppError(
      402,
      'PLAN_LIMIT',
      `${who} allows ${allowed} ${name[0]!.toLowerCase()}${name.slice(1)}${who === 'Your account' ? ' across all your organizations' : ''}`,
      { limit: key, allowed, used },
    );
  }
  async assertResources(organizationId: string, cpu: number, memoryMb: number) {
    const l = await this.limits(organizationId);
    if (cpu > l.maxCpu || memoryMb > l.maxMemoryMb)
      throw new AppError(
        402,
        'PLAN_LIMIT',
        `Your plan allows up to ${l.maxCpu} CPU and ${l.maxMemoryMb} MB per container`,
      );
  }
  /** How many organizations a user may own. New users have none yet, so the default plan counts for them. */
  async assertOrganizations(tx: Tx, userId: string) {
    await this.lock(tx, userId);
    const [user, owned, plan] = await Promise.all([
      tx.user.findUniqueOrThrow({ where: { id: userId }, include: { quota: true } }),
      tx.organization.findMany({ where: { ownerId: userId, deletedAt: null }, select: { id: true } }),
      this.defaultPlan(tx),
    ]);
    const set = (user.quota?.limits as Overrides | undefined)?.organizations;
    const allowed =
      set ??
      Math.max(
        (plan.limits as Overrides).organizations ?? DEFAULT_PLANS.free.limits.organizations,
        owned[0] ? (await this.policy(owned[0].id, tx)).account.organizations : 0,
      );
    if (owned.length >= allowed) throw new AppError(402, 'PLAN_LIMIT', `Your account allows ${allowed} organizations`);
  }
  async defaultPlan(tx: Tx = this.db) {
    const { defaultPlanId } = await this.settings.all();
    return (
      (await tx.plan.findUnique({ where: { id: defaultPlanId } })) ??
      (await tx.plan.findUniqueOrThrow({ where: { id: 'free' } }))
    );
  }
  async meter(tx: Tx, organizationId: string, metric: UsageMetric, quantity: number) {
    const period = hourStart();
    await tx.usageRecord.upsert({
      where: { organizationId_metric_period: { organizationId, metric, period } },
      create: { organizationId, metric, period, quantity },
      update: { quantity: { increment: quantity } },
    });
  }
  async assign(organizationId: string, planId: string) {
    const plan = await this.db.plan.findUnique({ where: { id: planId } });
    if (!plan) throw invalid('Unknown plan');
    return this.db.$transaction(async (tx) => {
      const s = await tx.subscription.upsert({
        where: { organizationId },
        create: { organizationId, planId },
        update: { planId },
      });
      await emit(tx, 'plan.changed', { organizationId, planId, planName: plan.name }, correlationId());
      return s;
    });
  }
  /** Replaces the overrides of one user or organization. An empty object goes back to the plan. */
  async setQuota(target: { userId: string } | { organizationId: string }, limits: Overrides, actor: Actor) {
    const data = { limits: limits as Prisma.InputJsonValue, updatedById: actor.user.id };
    const where = target as { userId: string };
    return this.db.resourceQuota.upsert({ where, create: { ...target, ...data }, update: data });
  }
}
@ApiTags('Billing')
@Controller('api/v1')
export class BillingController {
  constructor(
    private db: Db,
    private billing: Billing,
    private audit: Audit,
  ) {}
  @Can('billing.read', 'organization')
  @Get('organizations/:id/billing')
  async get(@Param('id') id: string) {
    const [subscription, policy, usage, members, month, invoices, plans] = await Promise.all([
      this.db.subscription.findUnique({ where: { organizationId: id }, include: { plan: true } }),
      this.billing.policy(id),
      this.billing.counted([id]),
      this.billing.members(id),
      this.db.usageRecord.groupBy({
        by: ['metric'],
        where: { organizationId: id, period: { gte: monthStart() } },
        _sum: { quantity: true },
      }),
      this.db.invoice.findMany({ where: { organizationId: id }, orderBy: { issuedAt: 'desc' }, take: 50 }),
      this.db.plan.findMany({ where: { isPublic: true }, orderBy: { createdAt: 'asc' } }),
    ]);
    return {
      subscription,
      limits: policy.organization,
      usage: {
        ...usage,
        members,
        metered: Object.fromEntries(month.map((r) => [r.metric, r._sum.quantity ?? 0])),
      },
      invoices,
      plans,
      paymentsEnabled: !!BILLING_PROVIDER,
    };
  }
  @Can('billing.read', 'organization')
  @Get('organizations/:id/usage')
  history(@Param('id') id: string) {
    return this.db.usageRecord.findMany({
      where: { organizationId: id, period: { gte: new Date(Date.now() - 30 * 86400000) } },
      orderBy: { period: 'asc' },
      select: { metric: true, period: true, quantity: true },
    });
  }
  @Can('billing.manage', 'organization')
  @Post('organizations/:id/billing/checkout')
  async checkout(@Param('id') id: string, @ZBody(AssignPlan) b: Out<typeof AssignPlan>) {
    if (!(await this.db.plan.findFirst({ where: { id: b.planId, isPublic: true } }))) throw invalid('Unknown plan');
    if (!BILLING_PROVIDER)
      throw new AppError(
        501,
        'BILLING_NOT_CONFIGURED',
        'No payment provider is connected. A platform administrator can assign plans.',
      );
    return BILLING_PROVIDER.createCheckout(id, b.planId);
  }

  @PlatformAdmin('billing.manage')
  @Put('admin/organizations/:id/plan')
  async setPlan(@Me() me: Actor, @Param('id') id: string, @ZBody(AssignPlan) b: Out<typeof AssignPlan>) {
    if (!(await this.db.organization.findFirst({ where: { id, deletedAt: null } }))) throw notFound('Organization');
    const s = await this.billing.assign(id, b.planId);
    await this.audit.admin(me, 'plan.assigned', 'organization', id, b, id);
    return s;
  }
  @PlatformAdmin('billing.read')
  @Get('admin/plans')
  plans() {
    return this.db.plan.findMany({
      orderBy: { createdAt: 'asc' },
      include: { _count: { select: { subscriptions: { where: { organization: { deletedAt: null } } } } } },
    });
  }
  @PlatformAdmin('billing.manage')
  @Post('admin/plans')
  async createPlan(@Me() me: Actor, @ZBody(CreatePlan) b: Out<typeof CreatePlan>) {
    if (await this.db.plan.findUnique({ where: { id: b.id } })) throw conflict('A plan with this ID already exists');
    const p = await this.db.plan.create({ data: b });
    await this.audit.admin(me, 'plan.created', 'plan', p.id, b);
    return p;
  }
  @PlatformAdmin('billing.manage')
  @Put('admin/plans/:id')
  async updatePlan(@Me() me: Actor, @Param('id') id: string, @ZBody(PlanInput) b: Out<typeof PlanInput>) {
    if (!(await this.db.plan.findUnique({ where: { id } }))) throw notFound('Plan');
    const p = await this.db.plan.update({ where: { id }, data: b });
    await this.audit.admin(me, 'plan.updated', 'plan', id, b);
    return p;
  }
  @PlatformAdmin('billing.manage')
  @HttpCode(204)
  @Delete('admin/plans/:id')
  async deletePlan(@Me() me: Actor, @Param('id') id: string) {
    if (!(await this.db.plan.findUnique({ where: { id } }))) throw notFound('Plan');
    if (id === 'free' || (await this.billing.defaultPlan()).id === id)
      throw conflict('The free plan and the default plan cannot be deleted');
    if (await this.db.subscription.count({ where: { planId: id } }))
      throw conflict('Move the organizations on this plan to another one first');
    await this.db.plan.delete({ where: { id } });
    await this.audit.admin(me, 'plan.deleted', 'plan', id);
  }
}
