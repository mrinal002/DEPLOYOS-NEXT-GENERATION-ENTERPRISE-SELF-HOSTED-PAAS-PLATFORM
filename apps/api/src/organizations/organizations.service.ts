import { SYSTEM_ROLES } from '@deployos/contracts';
import type { Tx } from '@deployos/database';
import { emit } from '@deployos/events';
import { randomToken, slugify } from '@deployos/security';
import { Injectable } from '@nestjs/common';
import { correlationId } from '../core/auth.js';
import { conflict } from '../core/http.js';
import { Db } from '../core/infra.js';

@Injectable()
export class Organizations {
  constructor(private db: Db) {}
  async create(userId: string, name: string, outer?: Tx) {
    const run = async (tx: Tx) => {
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
          subscription: { create: {} },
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
}
