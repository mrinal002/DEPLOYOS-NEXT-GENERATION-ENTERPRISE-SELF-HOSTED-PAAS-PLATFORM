import { PLANS, type PlanId, type PlanLimits, type UsageMetric } from '@deployos/contracts';
import type { Tx } from '@deployos/database';
import { Body, Controller, Get, Injectable, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Audit, Can, Me, PlatformAdmin, type Actor } from '../core/auth.js';
import { AppError, invalid, notFound } from '../core/http.js';
import { Db } from '../core/infra.js';

/** Implement this to connect a payment provider. Until then no charge or paid subscription can be created. */
export interface BillingProvider {
  readonly name: string;
  createCheckout(organizationId: string, planId: PlanId): Promise<{ url: string }>;
}
export const BILLING_PROVIDER: BillingProvider | null = null as BillingProvider | null;
export const hourStart = (d = new Date()) => new Date(Math.floor(d.getTime() / 3600000) * 3600000);
export const monthStart = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));

@Injectable()
export class Billing {
  constructor(private db: Db) {}
  async limits(organizationId: string): Promise<PlanLimits> {
    const s = await this.db.subscription.findUnique({ where: { organizationId } });
    return PLANS[(s?.planId ?? 'free') as PlanId].limits;
  }
  async usage(organizationId: string) {
    const [members, pending, projects, databases, month] = await Promise.all([
      this.db.organizationMember.count({ where: { organizationId } }),
      this.db.invitation.count({ where: { organizationId, acceptedAt: null, expiresAt: { gt: new Date() } } }),
      this.db.project.count({ where: { organizationId, deletedAt: null } }),
      this.db.databaseInstance.count({ where: { organizationId } }),
      this.db.usageRecord.groupBy({
        by: ['metric'],
        where: { organizationId, period: { gte: monthStart() } },
        _sum: { quantity: true },
      }),
    ]);
    const of = (m: UsageMetric) => month.find((r) => r.metric === m)?._sum.quantity ?? 0;
    return {
      members: members + pending,
      projects,
      databases,
      deploymentsPerMonth: of('deployments'),
      buildMinutesPerMonth: of('build_seconds') / 60,
      metered: Object.fromEntries(month.map((r) => [r.metric, r._sum.quantity ?? 0])),
    };
  }
  async assertWithin(
    organizationId: string,
    key: 'members' | 'projects' | 'databases' | 'deploymentsPerMonth' | 'buildMinutesPerMonth',
  ) {
    const [limits, usage] = await Promise.all([this.limits(organizationId), this.usage(organizationId)]);
    if (usage[key] >= limits[key])
      throw new AppError(
        402,
        'PLAN_LIMIT',
        `Your plan allows ${limits[key]} ${key.replace(/([A-Z])/g, ' $1').toLowerCase()}`,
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
  async meter(tx: Tx, organizationId: string, metric: UsageMetric, quantity: number) {
    const period = hourStart();
    await tx.usageRecord.upsert({
      where: { organizationId_metric_period: { organizationId, metric, period } },
      create: { organizationId, metric, period, quantity },
      update: { quantity: { increment: quantity } },
    });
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
    const [subscription, limits, usage, invoices] = await Promise.all([
      this.db.subscription.findUnique({ where: { organizationId: id } }),
      this.billing.limits(id),
      this.billing.usage(id),
      this.db.invoice.findMany({ where: { organizationId: id }, orderBy: { issuedAt: 'desc' }, take: 50 }),
    ]);
    return { subscription, limits, usage, invoices, plans: PLANS, paymentsEnabled: !!BILLING_PROVIDER };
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
  checkout(@Param('id') id: string, @Body('planId') planId: string) {
    if (!(planId in PLANS)) throw invalid('Unknown plan');
    if (!BILLING_PROVIDER)
      throw new AppError(
        501,
        'BILLING_NOT_CONFIGURED',
        'No payment provider is connected. A platform administrator can assign plans.',
      );
    return BILLING_PROVIDER.createCheckout(id, planId as PlanId);
  }
  @PlatformAdmin()
  @Put('admin/organizations/:id/plan')
  async setPlan(@Me() me: Actor, @Param('id') id: string, @Body('planId') planId: string) {
    if (!(planId in PLANS)) throw invalid('Unknown plan');
    if (!(await this.db.organization.findUnique({ where: { id } }))) throw notFound('Organization');
    await this.audit.record(me, 'plan.assigned', 'organization', id, { planId }, this.db, id);
    return this.db.subscription.upsert({
      where: { organizationId: id },
      create: { organizationId: id, planId },
      update: { planId },
    });
  }
}
