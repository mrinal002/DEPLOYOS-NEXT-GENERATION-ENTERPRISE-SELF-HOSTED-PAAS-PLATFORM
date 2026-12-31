import {
  ChangeRole,
  CreateOrganization,
  InviteMember,
  PERMISSIONS,
  Page,
  RoleInput,
  TokenOnly,
  type Out,
  type Permission,
} from '@deployos/contracts';
import { randomToken, sha256 } from '@deployos/security';
import { Controller, Delete, Get, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Billing } from '../billing/billing.js';
import { Audit, Authenticated, Can, Me, type Actor } from '../core/auth.js';
import { Config } from '../core/config.js';
import { AppError, ZBody, ZQuery, conflict, notFound } from '../core/http.js';
import { Db, RedisService } from '../core/infra.js';
import { Mailer } from '../notifications/mailer.js';
import { Organizations } from './organizations.service.js';

@ApiTags('Organizations')
@Controller('api/v1')
export class OrganizationsController {
  constructor(
    private db: Db,
    private orgs: Organizations,
    private audit: Audit,
    private mailer: Mailer,
    private config: Config,
    private billing: Billing,
    private redis: RedisService,
  ) {}
  @Authenticated()
  @Get('organizations')
  async list(@Me() me: Actor) {
    return (
      await this.db.organizationMember.findMany({
        where: { userId: me.user.id, organization: { deletedAt: null } },
        include: { organization: true, role: true },
      })
    ).map((m) => ({ id: m.organization.id, name: m.organization.name, slug: m.organization.slug, role: m.role.name }));
  }
  @Authenticated()
  @Post('organizations')
  create(@Me() me: Actor, @ZBody(CreateOrganization) b: Out<typeof CreateOrganization>) {
    return this.orgs.create(me.user.id, b.name);
  }
  @Can('org.manage', 'organization')
  @Patch('organizations/:id')
  async rename(@Me() me: Actor, @Param('id') id: string, @ZBody(CreateOrganization) b: Out<typeof CreateOrganization>) {
    const o = await this.db.organization.update({ where: { id }, data: { name: b.name } });
    await this.audit.record(me, 'organization.updated', 'organization', id, b);
    return { id: o.id, name: o.name, slug: o.slug };
  }
  @Can('org.manage', 'organization')
  @HttpCode(204)
  @Delete('organizations/:id')
  async remove(@Me() me: Actor, @Param('id') id: string) {
    if (await this.db.project.count({ where: { organizationId: id, deletedAt: null } }))
      throw conflict('Delete the projects in this organization first');
    await this.db.organization.update({ where: { id }, data: { deletedAt: new Date() } });
    await this.audit.record(me, 'organization.deleted', 'organization', id);
  }
  @Can('org.read', 'organization')
  @Get('organizations/:id/members')
  async members(@Param('id') id: string) {
    return (
      await this.db.organizationMember.findMany({
        where: { organizationId: id },
        include: { user: true, role: true },
        orderBy: { createdAt: 'asc' },
      })
    ).map((m) => ({
      userId: m.userId,
      name: m.user.name,
      email: m.user.email,
      role: { id: m.roleId, name: m.role.name },
      joinedAt: m.createdAt,
    }));
  }
  /** Nobody can grant a permission they do not hold themselves. */
  private async assertCanGrant(me: Actor, organizationId: string, permissions: string[]) {
    const mine = await this.db.organizationMember.findUniqueOrThrow({
      where: { organizationId_userId: { organizationId, userId: me.user.id } },
      include: { role: true },
    });
    if (permissions.some((p) => !mine.role.permissions.includes(p)))
      throw new AppError(403, 'FORBIDDEN', 'You cannot grant permissions that you do not have');
  }
  private async role(organizationId: string, roleId: string) {
    const r = await this.db.role.findFirst({ where: { id: roleId, organizationId } });
    if (!r) throw notFound('Role');
    return r;
  }
  @Can('member.manage', 'organization')
  @HttpCode(204)
  @Patch('organizations/:id/members/:userId')
  async changeRole(
    @Me() me: Actor,
    @Param('id') id: string,
    @Param('userId') userId: string,
    @ZBody(ChangeRole) b: Out<typeof ChangeRole>,
  ) {
    const [role, current] = await Promise.all([
      this.role(id, b.roleId),
      this.db.organizationMember.findUnique({
        where: { organizationId_userId: { organizationId: id, userId } },
        include: { role: true },
      }),
    ]);
    if (!current) throw notFound('Member');
    await this.assertCanGrant(me, id, [...role.permissions, ...current.role.permissions]);
    await this.db.$transaction(async (tx) => {
      await this.orgs.assertNotLastOwner(tx, id, userId);
      await tx.organizationMember.update({
        where: { organizationId_userId: { organizationId: id, userId } },
        data: { roleId: role.id },
      });
      await this.orgs.syncOwner(tx, id);
      await this.audit.record(me, 'member.role_changed', 'user', userId, { role: role.name }, tx);
    });
    this.redis.publish(`kick:${userId}`, {});
  }
  @Can('org.read', 'organization')
  @HttpCode(204)
  @Delete('organizations/:id/members/:userId')
  async removeMember(@Me() me: Actor, @Param('id') id: string, @Param('userId') userId: string) {
    const target = await this.db.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: id, userId } },
      include: { role: true },
    });
    if (!target) throw notFound('Member');
    if (userId !== me.user.id) await this.assertCanGrant(me, id, ['member.manage', ...target.role.permissions]);
    await this.db.$transaction(async (tx) => {
      await this.orgs.assertNotLastOwner(tx, id, userId);
      await tx.organizationMember.delete({ where: { organizationId_userId: { organizationId: id, userId } } });
      await this.orgs.syncOwner(tx, id);
      await this.audit.record(me, 'member.removed', 'user', userId, {}, tx);
    });
    this.redis.publish(`kick:${userId}`, {});
  }
  @Can('org.read', 'organization')
  @Get('organizations/:id/invitations')
  invitations(@Param('id') id: string) {
    return this.db.invitation.findMany({
      where: { organizationId: id, acceptedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true, email: true, expiresAt: true, role: { select: { id: true, name: true } } },
    });
  }
  @Can('member.manage', 'organization')
  @Post('organizations/:id/invitations')
  async invite(@Me() me: Actor, @Param('id') id: string, @ZBody(InviteMember) b: Out<typeof InviteMember>) {
    const role = await this.role(id, b.roleId);
    await this.assertCanGrant(me, id, role.permissions);
    await this.billing.assertMembers(id);
    if (await this.db.organizationMember.findFirst({ where: { organizationId: id, user: { email: b.email } } }))
      throw conflict('This person is already a member');
    const token = randomToken();
    const data = {
      roleId: role.id,
      tokenHash: sha256(token),
      expiresAt: new Date(Date.now() + 7 * 86400000),
      acceptedAt: null,
    };
    const inv = await this.db.invitation.upsert({
      where: { organizationId_email: { organizationId: id, email: b.email } },
      create: { organizationId: id, email: b.email, ...data },
      update: data,
      include: { organization: true },
    });
    const url = `${this.config.PUBLIC_URL}/invite?token=${token}`;
    if (this.mailer.enabled)
      await this.mailer.send(
        b.email,
        `Join ${inv.organization.name} on DeployOS`,
        `${me.user.name} invited you to ${inv.organization.name}.\n\nAccept the invitation:\n${url}\n\nIt expires in 7 days.`,
      );
    await this.audit.record(me, 'member.invited', 'invitation', inv.id, { email: b.email, role: role.name });
    return { id: inv.id, url, emailed: this.mailer.enabled };
  }
  @Can('member.manage', 'invitation')
  @HttpCode(204)
  @Delete('invitations/:id')
  async cancelInvite(@Param('id') id: string) {
    await this.db.invitation.delete({ where: { id } });
  }
  @Authenticated()
  @Post('invitations/accept')
  async accept(@Me() me: Actor, @ZBody(TokenOnly) b: Out<typeof TokenOnly>) {
    const inv = await this.db.invitation.findUnique({ where: { tokenHash: sha256(b.token) } });
    if (!inv || inv.acceptedAt || inv.expiresAt < new Date())
      throw new AppError(400, 'BAD_TOKEN', 'This invitation has expired or was already used');
    if (inv.email !== me.user.email)
      throw new AppError(403, 'WRONG_ACCOUNT', `This invitation was sent to ${inv.email}`);
    await this.db.$transaction(async (tx) => {
      await tx.organizationMember.upsert({
        where: { organizationId_userId: { organizationId: inv.organizationId, userId: me.user.id } },
        create: { organizationId: inv.organizationId, userId: me.user.id, roleId: inv.roleId },
        update: {},
      });
      await tx.invitation.update({ where: { id: inv.id }, data: { acceptedAt: new Date() } });
      await this.audit.record(me, 'member.joined', 'user', me.user.id, {}, tx, inv.organizationId);
    });
    return { organizationId: inv.organizationId };
  }
  @Can('org.read', 'organization')
  @Get('organizations/:id/roles')
  async roles(@Param('id') id: string) {
    return {
      available: PERMISSIONS,
      roles: await this.db.role.findMany({
        where: { organizationId: id },
        select: { id: true, name: true, isSystem: true, permissions: true },
        orderBy: [{ isSystem: 'desc' }, { createdAt: 'asc' }],
      }),
    };
  }
  @Can('role.manage', 'organization')
  @Post('organizations/:id/roles')
  async createRole(@Me() me: Actor, @Param('id') id: string, @ZBody(RoleInput) b: Out<typeof RoleInput>) {
    await this.assertCanGrant(me, id, b.permissions);
    const r = await this.db.role.create({ data: { organizationId: id, name: b.name, permissions: b.permissions } });
    await this.audit.record(me, 'role.created', 'role', r.id, b);
    return r;
  }
  @Can('role.manage', 'role')
  @Put('roles/:id')
  async updateRole(@Me() me: Actor, @Param('id') id: string, @ZBody(RoleInput) b: Out<typeof RoleInput>) {
    const role = await this.role(me.organizationId!, id);
    if (role.isSystem) throw conflict('Built-in roles cannot be changed');
    await this.assertCanGrant(me, me.organizationId!, [...b.permissions, ...(role.permissions as Permission[])]);
    await this.audit.record(me, 'role.updated', 'role', id, b);
    return this.db.role.update({ where: { id }, data: b });
  }
  @Can('role.manage', 'role')
  @HttpCode(204)
  @Delete('roles/:id')
  async deleteRole(@Me() me: Actor, @Param('id') id: string) {
    const role = await this.role(me.organizationId!, id);
    if (role.isSystem) throw conflict('Built-in roles cannot be deleted');
    if (await this.db.organizationMember.count({ where: { roleId: id } }))
      throw conflict('Move the members with this role to another one first');
    await this.db.role.delete({ where: { id } });
    await this.audit.record(me, 'role.deleted', 'role', id, { name: role.name });
  }
  @Can('audit.read', 'organization')
  @Get('organizations/:id/audit')
  async auditLog(@Param('id') id: string, @ZQuery(Page) q: Out<typeof Page>) {
    const items = await this.db.auditLog.findMany({
      where: { organizationId: id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = items
      .slice(0, q.limit)
      .map((a) =>
        a.action.startsWith('admin.') ? { ...a, actorId: null, actorEmail: 'Platform administrator', ip: null } : a,
      );
    return { items: page, nextCursor: items.length > q.limit ? items[q.limit - 1]!.id : null };
  }
}
