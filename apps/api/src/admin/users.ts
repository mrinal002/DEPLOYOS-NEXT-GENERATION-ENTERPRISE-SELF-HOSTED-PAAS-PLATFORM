import {
  ADMIN_PERMISSIONS,
  AdminCreateUser,
  AdminDeleteUser,
  AdminGrant,
  AdminLimits,
  AdminList,
  AdminSuspend,
  AdminTransfer,
  AdminUpdateUser,
  type AdminPermission,
  type Out,
} from '@deployos/contracts';
import type { Prisma, User } from '@deployos/database';
import { Controller, Delete, Get, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Billing } from '../billing/billing.js';
import { Audit, Me, PlatformAdmin, type Actor } from '../core/auth.js';
import { AppError, ZBody, ZQuery, conflict, invalid } from '../core/http.js';
import { Db } from '../core/infra.js';
import { Deployments } from '../deployments/deployments.service.js';
import { Identity } from '../identity/identity.js';
import { Projects } from '../projects/projects.service.js';
import { found, has, paged, paging, uuid, type ListQuery } from './page.js';

const status = (u: User) =>
  u.suspendedAt ? 'SUSPENDED' : !u.emailVerifiedAt && u.passwordHash === null && !u.githubId ? 'INVITED' : 'ENABLED';
/** Never includes the password hash. */
const view = (u: User) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  status: status(u),
  emailVerified: !!u.emailVerifiedAt,
  isPlatformAdmin: u.isPlatformAdmin,
  isSuperAdmin: u.isSuperAdmin,
  adminPermissions: u.adminPermissions,
  githubLogin: u.githubLogin,
  suspendedAt: u.suspendedAt,
  suspendedReason: u.suspendedReason,
  lastLoginAt: u.lastLoginAt,
  createdAt: u.createdAt,
});

@ApiTags('Administration')
@Controller('api/v1/admin')
export class AdminUsersController {
  constructor(
    private db: Db,
    private identity: Identity,
    private billing: Billing,
    private deployments: Deployments,
    private projects: Projects,
    private audit: Audit,
  ) {}
  private user = async (id: string) =>
    found(await this.db.user.findFirst({ where: { id: uuid(id, 'User'), deletedAt: null } }), 'User');
  /** Administrators can only be changed by the super administrator, and nobody can lock themselves out here. */
  private async target(me: Actor, id: string) {
    const u = await this.user(id);
    if (u.id === me.user.id) throw conflict('Use your own account page for this account');
    if (u.isSuperAdmin) throw new AppError(403, 'FORBIDDEN', 'The super administrator cannot be changed here');
    if (u.isPlatformAdmin && !me.user.isSuperAdmin)
      throw new AppError(403, 'FORBIDDEN', 'Only the super administrator can change administrators');
    return u;
  }

  @PlatformAdmin('users.read')
  @Get('users')
  async list(@ZQuery(AdminList) q: ListQuery) {
    const where: Prisma.UserWhereInput = {
      deletedAt: null,
      ...(q.q ? { OR: [{ email: has(q.q) }, { name: has(q.q) }, { githubLogin: has(q.q) }] } : {}),
      ...(q.status === 'SUSPENDED' ? { suspendedAt: { not: null } } : {}),
      ...(q.status === 'ENABLED' ? { suspendedAt: null } : {}),
      ...(q.status === 'UNVERIFIED' ? { emailVerifiedAt: null } : {}),
      ...(q.status === 'ADMIN' ? { isPlatformAdmin: true } : {}),
    };
    const page = paged(
      q,
      await this.db.user.findMany({
        where,
        ...paging(q),
        include: { _count: { select: { memberships: true, githubAccounts: true } } },
      }),
    );
    return {
      ...page,
      total: await this.db.user.count({ where }),
      items: page.items.map((u) => ({
        ...view(u),
        organizations: u._count.memberships,
        githubAccounts: u._count.githubAccounts,
      })),
    };
  }
  @PlatformAdmin('users.manage')
  @Post('users')
  async create(@Me() me: Actor, @ZBody(AdminCreateUser) b: Out<typeof AdminCreateUser>) {
    if (b.planId && !(await this.db.plan.findUnique({ where: { id: b.planId } }))) throw invalid('Unknown plan');
    const r = await this.identity.createUser(b);
    await this.audit.admin(me, 'user.created', 'user', r.user.id, { email: b.email });
    return { ...r, user: view(r.user) };
  }
  @PlatformAdmin('users.read')
  @Get('users/:id')
  async get(@Param('id') id: string) {
    const u = await this.user(id);
    const [memberships, owned, github, sessions, quota] = await Promise.all([
      this.db.organizationMember.findMany({
        where: { userId: id, organization: { deletedAt: null } },
        include: {
          role: { select: { name: true } },
          organization: {
            include: {
              subscription: { select: { planId: true } },
              projects: {
                where: { deletedAt: null },
                select: { id: true, name: true, createdAt: true, _count: { select: { services: true } } },
              },
            },
          },
        },
      }),
      this.db.organization.findMany({ where: { ownerId: id, deletedAt: null }, select: { id: true } }),
      this.db.githubAccount.findMany({ where: { userId: id }, select: { id: true, login: true, createdAt: true } }),
      this.db.session.count({ where: { userId: id, revokedAt: null, expiresAt: { gt: new Date() } } }),
      this.db.resourceQuota.findUnique({ where: { userId: id } }),
    ]);
    const ids = owned.map((o) => o.id);
    const recent = await this.db.deployment.findMany({
      where: { organizationId: { in: ids } },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        id: true,
        number: true,
        state: true,
        trigger: true,
        createdAt: true,
        failureReason: true,
        service: { select: { name: true, project: { select: { name: true } } } },
      },
    });
    return {
      ...view(u),
      sessions,
      github,
      organizations: memberships.map((m) => ({
        id: m.organization.id,
        name: m.organization.name,
        role: m.role.name,
        owned: m.organization.ownerId === id,
        planId: m.organization.subscription?.planId ?? 'free',
        projects: m.organization.projects,
      })),
      overrides: quota?.limits ?? {},
      limits: ids[0] ? (await this.billing.policy(ids[0])).account : null,
      usage: await this.billing.counted(ids),
      deployments: recent,
    };
  }
  @PlatformAdmin('users.manage')
  @Patch('users/:id')
  async update(@Me() me: Actor, @Param('id') id: string, @ZBody(AdminUpdateUser) b: Out<typeof AdminUpdateUser>) {
    const before = await this.target(me, id);
    const u = await this.identity.updateUser(id, b);
    await this.audit.admin(me, 'user.updated', 'user', id, {
      ...b,
      before: { email: before.email, name: before.name },
    });
    return view(u);
  }
  @PlatformAdmin('users.manage')
  @HttpCode(200)
  @Post('users/:id/verify')
  async verify(@Me() me: Actor, @Param('id') id: string) {
    await this.target(me, id);
    await this.audit.admin(me, 'user.verified', 'user', id);
    return view(await this.identity.verifyUser(id));
  }
  @PlatformAdmin('users.manage')
  @HttpCode(200)
  @Post('users/:id/reset-credentials')
  async reset(@Me() me: Actor, @Param('id') id: string) {
    const r = await this.identity.resetCredentials(await this.target(me, id));
    await this.audit.admin(me, 'user.credentials_reset', 'user', id, { emailed: r.emailed });
    return r;
  }
  @PlatformAdmin('users.manage')
  @HttpCode(200)
  @Post('users/:id/sign-out')
  async signOut(@Me() me: Actor, @Param('id') id: string) {
    await this.target(me, id);
    const ended = await this.identity.endSessions(id);
    await this.audit.admin(me, 'user.signed_out', 'user', id, { ended });
    return { ended };
  }
  /** Marks the account first, so nothing new can start while the unfinished work is cancelled. */
  @PlatformAdmin('users.manage')
  @HttpCode(200)
  @Post('users/:id/suspend')
  async suspend(@Me() me: Actor, @Param('id') id: string, @ZBody(AdminSuspend) b: Out<typeof AdminSuspend>) {
    if ((await this.target(me, id)).suspendedAt) throw conflict('This account is already suspended');
    await this.identity.suspend(id, b.reason);
    await this.audit.admin(me, 'user.suspended', 'user', id, b);
    const owned = await this.db.organization.findMany({ where: { ownerId: id, deletedAt: null } });
    await this.deployments.halt(
      owned.map((o) => o.id),
      b.stopApps,
      'The account was suspended',
    );
    return view(await this.user(id));
  }
  @PlatformAdmin('users.manage')
  @HttpCode(200)
  @Post('users/:id/activate')
  async activate(@Me() me: Actor, @Param('id') id: string) {
    if (!(await this.target(me, id)).suspendedAt) throw conflict('This account is not suspended');
    await this.identity.activate(id);
    await this.audit.admin(me, 'user.activated', 'user', id);
    return view(await this.user(id));
  }
  /**
   * Organizations with another owner carry on without this person. For the rest, projects are only deleted when asked,
   * and databases or volumes always stop the deletion, so data is never lost by accident.
   */
  @PlatformAdmin('users.manage')
  @HttpCode(204)
  @Post('users/:id/delete')
  async remove(@Me() me: Actor, @Param('id') id: string, @ZBody(AdminDeleteUser) b: Out<typeof AdminDeleteUser>) {
    const u = await this.target(me, id);
    if (b.confirm.toLowerCase() !== u.email) throw invalid('Type the email address to confirm');
    const alone = {
      ownerId: id,
      deletedAt: null,
      members: { none: { userId: { not: id }, role: { isSystem: true, name: 'Owner' }, user: { deletedAt: null } } },
    } satisfies Prisma.OrganizationWhereInput;
    const [data, volumes, projects] = await Promise.all([
      this.db.databaseInstance.count({ where: { project: { organization: alone } } }),
      this.db.volume.count({ where: { project: { organization: alone } } }),
      this.db.project.findMany({ where: { deletedAt: null, organization: alone } }),
    ]);
    if (data || volumes)
      throw conflict(`This user still has ${data} databases and ${volumes} volumes. Delete them first.`, 'HAS_DATA');
    if (projects.length && !b.deleteProjects)
      throw conflict(`This user still has ${projects.length} projects. Choose to delete them too.`, 'HAS_PROJECTS');
    for (const p of projects) await this.projects.deleteProject(p.id);
    await this.identity.deleteUser(id);
    await this.audit.admin(me, 'user.deleted', 'user', id, { email: u.email, projects: projects.length });
  }
  @PlatformAdmin('tenants.manage')
  @Put('users/:id/limits')
  async limits(@Me() me: Actor, @Param('id') id: string, @ZBody(AdminLimits) b: Out<typeof AdminLimits>) {
    await this.user(id);
    const before = await this.db.resourceQuota.findUnique({ where: { userId: id } });
    await this.billing.setQuota({ userId: id }, b.limits, me);
    await this.audit.admin(me, 'user.limits_changed', 'user', id, { before: before?.limits ?? {}, after: b.limits });
    return { overrides: b.limits };
  }

  @PlatformAdmin('users.read')
  @Get('administrators')
  async administrators() {
    const rows = await this.db.user.findMany({
      where: { isPlatformAdmin: true, deletedAt: null },
      orderBy: [{ isSuperAdmin: 'desc' }, { createdAt: 'asc' }],
    });
    return { available: ADMIN_PERMISSIONS, items: rows.map(view) };
  }
  @PlatformAdmin('super')
  @Put('administrators/:id')
  async grant(@Me() me: Actor, @Param('id') id: string, @ZBody(AdminGrant) b: Out<typeof AdminGrant>) {
    const u = await this.target(me, id);
    if (u.suspendedAt) throw conflict('Activate this account first');
    if (!u.emailVerifiedAt) throw conflict('Verify this account first');
    const permissions = [...new Set(b.permissions)] as AdminPermission[];
    await this.audit.admin(me, 'administrator.granted', 'user', id, { before: u.adminPermissions, after: permissions });
    return view(await this.identity.setAdmin(id, permissions));
  }
  @PlatformAdmin('super')
  @HttpCode(204)
  @Delete('administrators/:id')
  async revoke(@Me() me: Actor, @Param('id') id: string) {
    const u = await this.target(me, id);
    if (!u.isPlatformAdmin) throw conflict('This user is not an administrator');
    await this.identity.setAdmin(id, []);
    await this.audit.admin(me, 'administrator.revoked', 'user', id, { before: u.adminPermissions });
  }
  /** Hands over the super administrator role. The current holder stays an ordinary administrator. */
  @PlatformAdmin('super')
  @HttpCode(204)
  @Post('administrators/transfer')
  async transfer(@Me() me: Actor, @ZBody(AdminTransfer) b: Out<typeof AdminTransfer>) {
    const u = await this.target(me, b.userId);
    if (!u.isPlatformAdmin || u.suspendedAt) throw conflict('Choose an active administrator');
    await this.identity.transferSuperAdmin(me.user, u.id, b.password);
    await this.audit.admin(me, 'administrator.super_transferred', 'user', u.id, { from: me.user.id });
  }
}
