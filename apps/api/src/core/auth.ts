import type { AdminPermission, Permission } from '@deployos/contracts';
import { requestContext } from '@deployos/logger';
import { sha256 } from '@deployos/security';
import type { Tx, User } from '@deployos/database';
import { Injectable, SetMetadata, createParamDecorator, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { Config } from './config.js';
import { AppError, notFound, type AppRequest } from './http.js';
import { Db, RedisService } from './infra.js';

export type ResourceKind =
  | 'organization'
  | 'project'
  | 'environment'
  | 'service'
  | 'deployment'
  | 'domain'
  | 'database'
  | 'volume'
  | 'backup'
  | 'variable'
  | 'repository'
  | 'connection'
  | 'alertRule'
  | 'channel'
  | 'analysis'
  | 'invitation'
  | 'role';
type Source = { kind: ResourceKind; from: 'params' | 'body' | 'query'; key: string };
type Policy =
  | { type: 'public' }
  | { type: 'user' }
  | { type: 'admin'; permission: AdminPermission | 'super' }
  | { type: 'can'; permission: Permission; source: Source };
export const POLICY = 'deployos:policy';
/** Every route must declare exactly one policy. A route without one is refused. */
export const Public = () => SetMetadata(POLICY, { type: 'public' } satisfies Policy);
export const Authenticated = () => SetMetadata(POLICY, { type: 'user' } satisfies Policy);
/** `super` is for the one super administrator. Every other permission can be granted to administrators one by one. */
export const PlatformAdmin = (permission: AdminPermission | 'super') =>
  SetMetadata(POLICY, { type: 'admin', permission } satisfies Policy);
export const Can = (permission: Permission, kind: ResourceKind, from: Source['from'] = 'params', key = 'id') =>
  SetMetadata(POLICY, { type: 'can', permission, source: { kind, from, key } } satisfies Policy);
export const RATE = 'deployos:rate';
export const RateLimit = (perMinute: number) => SetMetadata(RATE, perMinute);

export type Actor = {
  user: User;
  sessionId: string | null;
  tokenOrganizationId: string | null;
  organizationId: string | null;
  ip: string;
};
export type AuthedRequest = AppRequest & { actor?: Actor };
export const Me = createParamDecorator(
  (_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AuthedRequest>().actor,
);
export const correlationId = () => requestContext.getStore()?.correlationId ?? randomUUID();
export const readCookie = (header: string | undefined, name: string) =>
  header
    ?.split(/;\s*/)
    .find((c) => c.startsWith(`${name}=`))
    ?.slice(name.length + 1);

export const suspended = () =>
  new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended. Contact the platform administrator.');
export const canAdminister = (u: User, permission: AdminPermission | 'super') =>
  u.isSuperAdmin || (u.isPlatformAdmin && permission !== 'super' && u.adminPermissions.includes(permission));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class Access {
  constructor(private db: Db) {}
  /** Finds the organization that owns a resource. Every tenant check goes through here. */
  async organizationOf(kind: ResourceKind, id: string): Promise<string | null> {
    if (!UUID.test(id)) return null;
    const where = { id },
      own = { organizationId: true } as const,
      live = { project: { select: { organizationId: true, deletedAt: true } } } as const;
    const viaProject = (r: { project: { organizationId: string; deletedAt: Date | null } } | null) =>
      r && !r.project.deletedAt ? r.project.organizationId : null;
    switch (kind) {
      case 'organization':
        return (await this.db.organization.findFirst({ where: { id, deletedAt: null } }))?.id ?? null;
      case 'project':
        return (
          (await this.db.project.findFirst({ where: { id, deletedAt: null }, select: own }))?.organizationId ?? null
        );
      case 'environment':
        return viaProject(await this.db.environment.findUnique({ where, select: live }));
      case 'service':
        return viaProject(await this.db.service.findFirst({ where: { id, deletedAt: null }, select: live }));
      case 'variable':
        return viaProject(await this.db.variable.findUnique({ where, select: live }));
      case 'deployment':
        return (await this.db.deployment.findUnique({ where, select: own }))?.organizationId ?? null;
      case 'domain':
        return (await this.db.domain.findUnique({ where, select: own }))?.organizationId ?? null;
      case 'database':
        return (await this.db.databaseInstance.findUnique({ where, select: own }))?.organizationId ?? null;
      case 'volume':
        return (await this.db.volume.findUnique({ where, select: own }))?.organizationId ?? null;
      case 'backup':
        return (await this.db.backup.findUnique({ where, select: own }))?.organizationId ?? null;
      case 'repository':
        return (await this.db.repository.findUnique({ where, select: own }))?.organizationId ?? null;
      case 'connection':
        return (await this.db.repositoryConnection.findUnique({ where, select: own }))?.organizationId ?? null;
      case 'alertRule':
        return (await this.db.alertRule.findUnique({ where, select: own }))?.organizationId ?? null;
      case 'channel':
        return (await this.db.notificationChannel.findUnique({ where, select: own }))?.organizationId ?? null;
      case 'analysis':
        return (await this.db.repositoryAnalysis.findUnique({ where, select: own }))?.organizationId ?? null;
      case 'invitation':
        return (await this.db.invitation.findUnique({ where, select: own }))?.organizationId ?? null;
      case 'role':
        return (await this.db.role.findUnique({ where, select: own }))?.organizationId ?? null;
    }
  }
  /** Non-members get 404 rather than 403, so IDs cannot be probed. */
  async require(actor: Actor, permission: Permission, kind: ResourceKind, id: string) {
    const organizationId = await this.organizationOf(kind, id);
    if (!organizationId || (actor.tokenOrganizationId && actor.tokenOrganizationId !== organizationId))
      throw notFound();
    if (actor.user.suspendedAt) throw suspended();
    const member = await this.db.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId, userId: actor.user.id } },
      include: { role: true, organization: { include: { owner: true } } },
    });
    if (!member) throw notFound();
    if (!member.role.permissions.includes(permission))
      throw new AppError(403, 'FORBIDDEN', `Your role (${member.role.name}) does not include ${permission}`);
    // Members of a suspended organization can still look, for example to see what is running, but change nothing.
    if (!permission.endsWith('.read')) this.assertActive(member.organization);
    actor.organizationId = organizationId;
    return organizationId;
  }
  private assertActive(o: { suspendedAt: Date | null; owner: { suspendedAt: Date | null } | null }) {
    if (o.suspendedAt || o.owner?.suspendedAt)
      throw new AppError(
        403,
        'ORGANIZATION_SUSPENDED',
        'This organization is suspended. Contact the platform administrator.',
      );
  }
  /** For work that starts without a signed-in user, such as a push from GitHub. */
  async requireActive(organizationId: string, tx: Tx = this.db) {
    this.assertActive(
      await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, include: { owner: true } }),
    );
  }
}

@Injectable()
export class AuthGuard implements CanActivate {
  private fallback = new Map<string, { n: number; until: number }>();
  constructor(
    private reflector: Reflector,
    private db: Db,
    private redis: RedisService,
    private config: Config,
    private access: Access,
  ) {}
  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const targets = [ctx.getHandler(), ctx.getClass()];
    const policy = this.reflector.getAllAndOverride<Policy | undefined>(POLICY, targets);
    if (!policy) throw new AppError(403, 'NO_POLICY', 'This route has no access policy');
    const limit = this.reflector.getAllAndOverride<number | undefined>(RATE, targets);
    if (limit !== 0) await this.throttle(`${req.ip}:${limit ? ctx.getHandler().name : 'all'}`, limit ?? 1200);
    if (policy.type === 'public') return true;
    const actor = await this.authenticate(req);
    req.actor = actor;
    if (policy.type === 'can') {
      const { source, permission } = policy;
      const id = (req[source.from] as Record<string, unknown> | undefined)?.[source.key];
      if (typeof id !== 'string') throw new AppError(400, 'VALIDATION_FAILED', `${source.key} is required`);
      await this.access.require(actor, permission, source.kind, id);
    } else if (actor.tokenOrganizationId)
      throw new AppError(403, 'FORBIDDEN', 'API tokens cannot be used for this operation');
    if (policy.type === 'admin' && !canAdminister(actor.user, policy.permission))
      throw new AppError(
        403,
        'FORBIDDEN',
        !actor.user.isPlatformAdmin
          ? 'Only platform administrators can do this'
          : policy.permission === 'super'
            ? 'Only the super administrator can do this'
            : `Your administrator account does not include ${policy.permission}`,
      );
    return true;
  }
  private async authenticate(req: AuthedRequest): Promise<Actor> {
    const denied = new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue');
    const bearer = /^Bearer (.+)$/.exec(req.header('authorization') ?? '')?.[1];
    if (bearer?.startsWith('dos_')) {
      const t = await this.db.apiToken.findUnique({ where: { tokenHash: sha256(bearer) }, include: { user: true } });
      if (!t || t.revokedAt || t.expiresAt < new Date() || t.user.deletedAt) throw denied;
      if (t.user.suspendedAt) throw suspended();
      if (!t.lastUsedAt || Date.now() - t.lastUsedAt.getTime() > 60000)
        await this.db.apiToken.update({ where: { id: t.id }, data: { lastUsedAt: new Date() } });
      return {
        user: t.user,
        sessionId: null,
        tokenOrganizationId: t.organizationId,
        organizationId: null,
        ip: req.ip ?? '',
      };
    }
    const token = readCookie(req.headers.cookie, 'dos_access');
    if (!token) throw denied;
    this.checkCsrf(req);
    return { ...(await this.session(token)), ip: req.ip ?? '' };
  }
  /** The session row is checked on every request, so signing out takes effect immediately. */
  async session(token: string): Promise<Omit<Actor, 'ip'>> {
    const denied = new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue');
    let sid: string;
    try {
      sid = (
        jwt.verify(token, this.config.JWT_SECRET, { algorithms: ['HS256'], audience: 'access' }) as { sid: string }
      ).sid;
    } catch {
      throw denied;
    }
    const s = await this.db.session.findUnique({ where: { id: sid }, include: { user: true } });
    if (!s || s.revokedAt || s.expiresAt < new Date() || s.user.deletedAt) throw denied;
    if (s.user.suspendedAt) throw suspended();
    return { user: s.user, sessionId: s.id, tokenOrganizationId: null, organizationId: null };
  }
  async sessionIsAlive(id: string) {
    const s = await this.db.session.findUnique({ where: { id }, include: { user: true } });
    return !!s && !s.revokedAt && s.expiresAt > new Date() && !s.user.deletedAt && !s.user.suspendedAt;
  }
  /** A cross-site form cannot set this header, and a cross-site script would fail the CORS preflight. */
  private checkCsrf(req: AuthedRequest) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    const origin = req.header('origin');
    if (!req.header('x-deployos-client') || (origin && origin !== new URL(this.config.PUBLIC_URL).origin))
      throw new AppError(403, 'CSRF', 'This request did not come from the dashboard');
  }
  async throttle(key: string, limit: number) {
    // A sliding minute: part of the last window still counts, so waiting for the clock to tick does not double the limit.
    const now = Date.now() / 60000,
      window = Math.floor(now),
      name = (w: number) => `rate:${key}:${w}`;
    let n: number;
    try {
      const res = await this.redis.client
        .multi()
        .incr(name(window))
        .expire(name(window), 130)
        .get(name(window - 1))
        .exec();
      n = Number(res?.[0]?.[1] ?? 0) + Math.floor(Number(res?.[2]?.[1] ?? 0) * (1 - (now - window)));
    } catch {
      if (this.fallback.size > 10000) this.fallback.clear();
      const f = this.fallback.get(key);
      const cur = f && f.until > Date.now() ? f : { n: 0, until: Date.now() + 60000 };
      this.fallback.set(key, cur);
      n = ++cur.n;
    }
    if (n > limit) throw new AppError(429, 'RATE_LIMITED', 'Too many requests. Wait a minute and try again.');
  }
}

@Injectable()
export class Audit {
  constructor(private db: Db) {}
  async record(
    actor: Actor | null,
    action: string,
    targetType: string,
    targetId: string | null,
    metadata: object = {},
    tx: Tx = this.db,
    organizationId = actor?.organizationId ?? null,
  ) {
    await tx.auditLog.create({
      data: {
        action,
        targetType,
        targetId,
        metadata,
        organizationId,
        actorId: actor?.user.id,
        actorEmail: actor?.user.email,
        ip: actor?.ip,
        correlationId: correlationId(),
      },
    });
  }
  /** Marks the entry as an administrator's, so an organization's own log shows it without the administrator's details. */
  admin(
    actor: Actor,
    action: string,
    targetType: string,
    targetId: string | null,
    metadata: object = {},
    organizationId: string | null = null,
    tx?: Tx,
  ) {
    return this.record(actor, `admin.${action}`, targetType, targetId, metadata, tx, organizationId);
  }
}
