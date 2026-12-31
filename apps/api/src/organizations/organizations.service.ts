import { SYSTEM_ROLES } from '@deployos/contracts';
import type { Tx } from '@deployos/database';
import { emit } from '@deployos/events';
import { randomToken, slugify } from '@deployos/security';
import { Injectable } from '@nestjs/common';
import { Billing } from '../billing/billing.js';
import { correlationId } from '../core/auth.js';
import { conflict } from '../core/http.js';
import { Db } from '../core/infra.js';

@Injectable()
export class Organizations {
  constructor(
    private db: Db,
    private billing: Billing,
  ) {}
  /** Every account starts with its own private organization, so it can deploy straight away. */
  personal = (userId: string, name: string, tx: Tx, planId?: string) =>
    this.create(userId, `${name.slice(0, 68)}'s workspace`, tx, planId);
  async create(userId: string, name: string, outer?: Tx, planId?: string) {
    const run = async (tx: Tx) => {
      await this.billing.assertOrganizations(tx, userId);
      const base = slugify(name);
      const slug = (await tx.organization.findUnique({ where: { slug: base } }))
        ? `${base}-${randomToken(4)
            .toLowerCase()
            .replace(/[^a-z0-9]/g, '')}`
        : base;
      const org = await tx.organization.create({
        data: {
          name,
          slug,
          ownerId: userId,
          subscription: { create: { planId: planId ?? (await this.billing.defaultPlan(tx)).id } },
          roles: {
            create: Object.entries(SYSTEM_ROLES).map(([n, p]) => ({ name: n, isSystem: true, permissions: [...p] })),
          },
        },
        include: { roles: true },
      });
      await tx.organizationMember.create({
        data: { organizationId: org.id, userId, roleId: org.roles.find((r) => r.name === 'Owner')!.id },
      });
      await emit(tx, 'organization.created', { organizationId: org.id }, correlationId());
      return { id: org.id, name: org.name, slug: org.slug };
    };
    return outer ? run(outer) : this.db.$transaction(run);
  }
  /** Locks the owner list so two simultaneous removals cannot leave an organization without an owner. */
  async assertNotLastOwner(tx: Tx, organizationId: string, userId: string) {
    const owners = await tx.$queryRaw<
      { userId: string }[]
    >`SELECT m."userId" FROM "OrganizationMember" m JOIN "Role" r ON r.id = m."roleId" WHERE m."organizationId" = ${organizationId}::uuid AND r."isSystem" AND r.name = 'Owner' FOR UPDATE OF m`;
    if (owners.length === 1 && owners[0]!.userId === userId)
      throw conflict('An organization needs at least one owner', 'LAST_OWNER');
  }
  /** Limits follow the owner, so another owner takes over when that person leaves or changes role. */
  async syncOwner(tx: Tx, organizationId: string) {
    const owners = await tx.organizationMember.findMany({
      where: { organizationId, role: { isSystem: true, name: 'Owner' }, user: { deletedAt: null } },
      orderBy: { createdAt: 'asc' },
    });
    const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId } });
    if (!owners[0] || owners.some((o) => o.userId === org.ownerId)) return;
    await tx.organization.update({ where: { id: organizationId }, data: { ownerId: owners[0].userId } });
  }
  async setSuspended(id: string, reason: string | null) {
    await this.db.organization.update({
      where: { id },
      data: { suspendedAt: reason === null ? null : new Date(), suspendedReason: reason },
    });
  }
  /** Takes a deleted user out of every organization. Their own empty ones go with them; shared ones get a new owner. */
  async removeUser(tx: Tx, userId: string) {
    const memberships = await tx.organizationMember.findMany({ where: { userId } });
    for (const m of memberships) {
      await tx.organizationMember.delete({
        where: { organizationId_userId: { organizationId: m.organizationId, userId } },
      });
      await this.syncOwner(tx, m.organizationId);
    }
    await tx.organization.updateMany({ where: { ownerId: userId, deletedAt: null }, data: { deletedAt: new Date() } });
  }
}
