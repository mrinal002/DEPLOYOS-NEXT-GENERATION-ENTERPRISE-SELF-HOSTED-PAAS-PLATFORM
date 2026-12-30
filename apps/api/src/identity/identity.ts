import {
  CreateApiToken,
  EmailOnly,
  Login,
  Register,
  ResetPassword,
  Setup,
  TokenOnly,
  type Out,
} from '@deployos/contracts';
import { emit } from '@deployos/events';
import { hashPassword, randomToken, safeEqual, sha256, verifyPassword } from '@deployos/security';
import type { Tx, User } from '@deployos/database';
import { Controller, Delete, Get, HttpCode, Injectable, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import jwt from 'jsonwebtoken';
import {
  Access,
  Audit,
  Authenticated,
  Can,
  Me,
  Public,
  RateLimit,
  correlationId,
  readCookie,
  type Actor,
  type AuthedRequest,
} from '../core/auth.js';
import { Config } from '../core/config.js';
import { AppError, ZBody, conflict, notFound } from '../core/http.js';
import { Db } from '../core/infra.js';
import { Mailer } from '../notifications/mailer.js';
import { Organizations } from '../organizations/organizations.service.js';
import { GithubApi } from '../repositories/github-api.js';

const DAY = 86400000;
const publicUser = (u: User) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  isPlatformAdmin: u.isPlatformAdmin,
  emailVerified: !!u.emailVerifiedAt,
  githubLogin: u.githubLogin,
});

@Injectable()
export class Identity {
  constructor(
    private db: Db,
    private config: Config,
    private mailer: Mailer,
    private organizations: Organizations,
  ) {}
  async register(input: Out<typeof Register>) {
    if (
      !this.config.ALLOW_REGISTRATION &&
      !(await this.db.invitation.findFirst({
        where: { email: input.email, acceptedAt: null, expiresAt: { gt: new Date() } },
      }))
    )
      throw new AppError(403, 'REGISTRATION_CLOSED', 'Registration is by invitation only');
    if (await this.setupRequired()) throw new AppError(403, 'SETUP_REQUIRED', 'Finish the initial setup first');
    if (await this.db.user.findUnique({ where: { email: input.email } }))
      throw conflict('An account with this email already exists', 'EMAIL_TAKEN');
    const passwordHash = await hashPassword(input.password);
    const user = await this.db.$transaction(async (tx) => {
      const u = await tx.user.create({ data: { email: input.email, name: input.name, passwordHash } });
      await emit(tx, 'user.created', { userId: u.id }, correlationId());
      return u;
    });
    await this.sendVerification(user);
    return user;
  }
  setupRequired = async () => (await this.db.user.count({ where: { isPlatformAdmin: true } })) === 0;
  /** Creates the first administrator. Needs the one-time token the installer prints, so nobody can claim a new server first. */
  async setup(input: Out<typeof Setup>) {
    if (!this.config.SETUP_TOKEN || !safeEqual(input.setupToken, this.config.SETUP_TOKEN))
      throw new AppError(403, 'BAD_SETUP_TOKEN', 'The setup token is not correct');
    const passwordHash = await hashPassword(input.password);
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(4201)`;
      if (await tx.user.count({ where: { isPlatformAdmin: true } }))
        throw conflict('Setup is already complete', 'SETUP_DONE');
      const u = await tx.user.create({
        data: {
          email: input.email,
          name: input.name,
          passwordHash,
          isPlatformAdmin: true,
          emailVerifiedAt: new Date(),
        },
      });
      await emit(tx, 'user.created', { userId: u.id }, correlationId());
      await this.organizations.create(u.id, input.organizationName, tx);
      return u;
    });
  }
  async login(input: Out<typeof Login>) {
    const user = await this.db.user.findUnique({ where: { email: input.email } });
    if (!(await verifyPassword(input.password, user?.passwordHash)) || !user || user.deletedAt)
      throw new AppError(401, 'BAD_CREDENTIALS', 'The email or password is not correct');
    if (this.mailer.enabled && !user.emailVerifiedAt) {
      await this.sendVerification(user);
      throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Check your inbox and verify your email first');
    }
    return user;
  }
  async startSession(user: User, req: AuthedRequest, res: Response) {
    const refresh = randomToken();
    const s = await this.db.session.create({
      data: {
        userId: user.id,
        refreshHash: sha256(refresh),
        userAgent: (req.header('user-agent') ?? '').slice(0, 300),
        ip: req.ip ?? '',
        expiresAt: new Date(Date.now() + 30 * DAY),
      },
    });
    this.setCookies(res, s.id, refresh);
  }
  private setCookies(res: Response, sid: string, refresh: string | null) {
    const base = { httpOnly: true, secure: this.config.secureCookies, sameSite: 'lax' as const };
    res.cookie(
      'dos_access',
      jwt.sign({ sid }, this.config.JWT_SECRET, { algorithm: 'HS256', audience: 'access', expiresIn: '15m' }),
      { ...base, path: '/', maxAge: 15 * 60000 },
    );
    if (refresh) res.cookie('dos_refresh', refresh, { ...base, path: '/api/v1/auth', maxAge: 30 * DAY });
  }
  clearCookies(res: Response) {
    res.clearCookie('dos_access', { path: '/' });
    res.clearCookie('dos_refresh', { path: '/api/v1/auth' });
  }
  /** Rotates the refresh token. Reusing an old one after a short grace period for parallel tabs revokes the session. */
  async refresh(req: AuthedRequest, res: Response) {
    const token = readCookie(req.headers.cookie, 'dos_refresh');
    const expired = new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue');
    if (!token) throw expired;
    const hash = sha256(token);
    const s = await this.db.session.findFirst({ where: { OR: [{ refreshHash: hash }, { previousHash: hash }] } });
    if (!s || s.revokedAt || s.expiresAt < new Date()) throw expired;
    if (s.previousHash === hash) {
      if (Date.now() - s.rotatedAt.getTime() < 30000) return this.setCookies(res, s.id, null);
      await this.db.session.update({ where: { id: s.id }, data: { revokedAt: new Date() } });
      this.clearCookies(res);
      throw expired;
    }
    const next = randomToken();
    const { count } = await this.db.session.updateMany({
      where: { id: s.id, refreshHash: hash },
      data: { refreshHash: sha256(next), previousHash: hash, rotatedAt: new Date() },
    });
    this.setCookies(res, s.id, count ? next : null);
  }
  private async issueToken(userId: string, purpose: 'VERIFY' | 'RESET', hours: number) {
    const token = randomToken();
    await this.db.authToken.create({
      data: { userId, purpose, tokenHash: sha256(token), expiresAt: new Date(Date.now() + hours * 3600000) },
    });
    return token;
  }
  private async useToken(tx: Tx, token: string, purpose: string) {
    const t = await tx.authToken.findUnique({ where: { tokenHash: sha256(token) } });
    const { count } =
      t && t.purpose === purpose
        ? await tx.authToken.updateMany({
            where: { id: t.id, usedAt: null, expiresAt: { gt: new Date() } },
            data: { usedAt: new Date() },
          })
        : { count: 0 };
    if (!t || !count) throw new AppError(400, 'BAD_TOKEN', 'This link has expired or was already used');
    return t.userId;
  }
  async sendVerification(user: User) {
    if (!this.mailer.enabled || user.emailVerifiedAt) return;
    const token = await this.issueToken(user.id, 'VERIFY', 48);
    await this.mailer.send(
      user.email,
      'Verify your email',
      `Open this link to verify your email:\n\n${this.config.PUBLIC_URL}/verify-email?token=${token}\n\nIt expires in 48 hours.`,
    );
  }
  verifyEmail = (token: string) =>
    this.db.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: await this.useToken(tx, token, 'VERIFY') },
        data: { emailVerifiedAt: new Date() },
      });
    });
  /** Always succeeds, so the response does not reveal whether the account exists. */
  async forgotPassword(email: string) {
    if (!this.mailer.enabled)
      throw new AppError(
        501,
        'EMAIL_NOT_CONFIGURED',
        'Email is not configured on this server. Ask an administrator to reset your password.',
      );
    const user = await this.db.user.findUnique({ where: { email } });
    if (!user || user.deletedAt) return;
    await this.mailer.send(
      user.email,
      'Reset your password',
      `Open this link to choose a new password:\n\n${this.config.PUBLIC_URL}/reset-password?token=${await this.issueToken(user.id, 'RESET', 1)}\n\nIt expires in one hour. If you did not ask for this, ignore this email.`,
    );
  }
  async resetPassword(token: string, password: string) {
    const passwordHash = await hashPassword(password);
    await this.db.$transaction(async (tx) => {
      const userId = await this.useToken(tx, token, 'RESET');
      await tx.user.update({ where: { id: userId }, data: { passwordHash, emailVerifiedAt: new Date() } });
      await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    });
  }
  /** Finds or creates the account for a GitHub identity whose email GitHub has verified. */
  async githubUser(g: { id: string; login: string; name: string; email: string }) {
    const linked = await this.db.user.findUnique({ where: { githubId: g.id } });
    if (linked) return linked;
    if (await this.setupRequired()) throw new AppError(403, 'SETUP_REQUIRED', 'Finish the initial setup first');
    const existing = await this.db.user.findUnique({ where: { email: g.email } });
    if (existing) {
      // Someone may have registered this address without owning it. Remove their access before linking.
      const takeover = !existing.emailVerifiedAt;
      if (takeover)
        await this.db.session.updateMany({ where: { userId: existing.id }, data: { revokedAt: new Date() } });
      return this.db.user.update({
        where: { id: existing.id },
        data: {
          githubId: g.id,
          githubLogin: g.login,
          emailVerifiedAt: existing.emailVerifiedAt ?? new Date(),
          ...(takeover ? { passwordHash: null } : {}),
        },
      });
    }
    if (!this.config.ALLOW_REGISTRATION)
      throw new AppError(403, 'REGISTRATION_CLOSED', 'Registration is by invitation only');
    return this.db.$transaction(async (tx) => {
      const u = await tx.user.create({
        data: { email: g.email, name: g.name, githubId: g.id, githubLogin: g.login, emailVerifiedAt: new Date() },
      });
      await emit(tx, 'user.created', { userId: u.id }, correlationId());
      return u;
    });
  }
}

@ApiTags('Authentication')
@Controller('api/v1/auth')
export class AuthController {
  constructor(
    private identity: Identity,
    private db: Db,
    private audit: Audit,
    private config: Config,
    private github: GithubApi,
    private access: Access,
  ) {}
  @Public()
  @Get('status')
  async status() {
    return {
      setupRequired: await this.identity.setupRequired(),
      registrationOpen: this.config.ALLOW_REGISTRATION,
      github: this.config.githubReady,
      email: !!this.config.SMTP_URL,
    };
  }
  @Public()
  @RateLimit(10)
  @Post('setup')
  async setup(
    @ZBody(Setup) body: Out<typeof Setup>,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const user = await this.identity.setup(body);
    await this.identity.startSession(user, req, res);
    return publicUser(user);
  }
  @Public()
  @RateLimit(10)
  @Post('register')
  async register(
    @ZBody(Register) body: Out<typeof Register>,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const user = await this.identity.register(body);
    if (!this.config.SMTP_URL) await this.identity.startSession(user, req, res);
    return { ...publicUser(user), verificationRequired: !!this.config.SMTP_URL };
  }
  @Public()
  @RateLimit(10)
  @HttpCode(200)
  @Post('login')
  async login(
    @ZBody(Login) body: Out<typeof Login>,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const user = await this.identity.login(body);
    await this.identity.startSession(user, req, res);
    return publicUser(user);
  }
  @Public()
  @RateLimit(60)
  @HttpCode(204)
  @Post('refresh')
  refresh(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    return this.identity.refresh(req, res);
  }
  @Authenticated()
  @HttpCode(204)
  @Post('logout')
  async logout(@Me() me: Actor, @Res({ passthrough: true }) res: Response) {
    await this.db.session.update({ where: { id: me.sessionId! }, data: { revokedAt: new Date() } });
    this.identity.clearCookies(res);
  }
  @Public()
  @RateLimit(10)
  @HttpCode(204)
  @Post('verify-email')
  verify(@ZBody(TokenOnly) b: Out<typeof TokenOnly>) {
    return this.identity.verifyEmail(b.token);
  }
  @Public()
  @RateLimit(5)
  @HttpCode(204)
  @Post('forgot-password')
  forgot(@ZBody(EmailOnly) b: Out<typeof EmailOnly>) {
    return this.identity.forgotPassword(b.email);
  }
  @Public()
  @RateLimit(10)
  @HttpCode(204)
  @Post('reset-password')
  reset(@ZBody(ResetPassword) b: Out<typeof ResetPassword>) {
    return this.identity.resetPassword(b.token, b.password);
  }

  @Authenticated()
  @Get('me')
  async me(@Me() me: Actor) {
    const memberships = await this.db.organizationMember.findMany({
      where: { userId: me.user.id, organization: { deletedAt: null } },
      include: { organization: true, role: true },
      orderBy: { createdAt: 'asc' },
    });
    return {
      user: publicUser(me.user),
      organizations: memberships.map((m) => ({
        id: m.organization.id,
        name: m.organization.name,
        slug: m.organization.slug,
        role: m.role.name,
        permissions: m.role.permissions,
      })),
    };
  }
  @Authenticated()
  @Get('sessions')
  async sessions(@Me() me: Actor) {
    const rows = await this.db.session.findMany({
      where: { userId: me.user.id, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { rotatedAt: 'desc' },
    });
    return rows.map((s) => ({
      id: s.id,
      userAgent: s.userAgent,
      ip: s.ip,
      lastUsedAt: s.rotatedAt,
      current: s.id === me.sessionId,
    }));
  }
  @Authenticated()
  @HttpCode(204)
  @Delete('sessions/:id')
  async revoke(@Me() me: Actor, @Param('id') id: string) {
    const { count } = await this.db.session.updateMany({
      where: { id, userId: me.user.id },
      data: { revokedAt: new Date() },
    });
    if (!count) throw notFound('Session');
  }
  @Authenticated()
  @Get('tokens')
  tokens(@Me() me: Actor) {
    return this.db.apiToken.findMany({
      where: { userId: me.user.id, revokedAt: null },
      select: {
        id: true,
        name: true,
        prefix: true,
        organizationId: true,
        expiresAt: true,
        lastUsedAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }
  @Can('org.read', 'organization', 'body', 'organizationId')
  @Post('tokens')
  async createToken(@Me() me: Actor, @ZBody(CreateApiToken) b: Out<typeof CreateApiToken>) {
    if (me.tokenOrganizationId) throw new AppError(403, 'FORBIDDEN', 'API tokens cannot create tokens');
    const token = `dos_${randomToken()}`;
    const t = await this.db.apiToken.create({
      data: {
        userId: me.user.id,
        organizationId: b.organizationId,
        name: b.name,
        prefix: token.slice(0, 10),
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + b.expiresInDays * DAY),
      },
    });
    await this.audit.record(me, 'token.created', 'apiToken', t.id, { name: b.name });
    return { id: t.id, token, expiresAt: t.expiresAt };
  }
  @Authenticated()
  @HttpCode(204)
  @Delete('tokens/:id')
  async revokeToken(@Me() me: Actor, @Param('id') id: string) {
    const { count } = await this.db.apiToken.updateMany({
      where: { id, userId: me.user.id },
      data: { revokedAt: new Date() },
    });
    if (!count) throw notFound('Token');
  }

  // GitHub sign-in and app installation share one callback URL.
  @Public()
  @RateLimit(20)
  @Get('github')
  githubLogin(@Res() res: Response) {
    this.redirectToGithub(res, { kind: 'login' });
  }
  @Can('repository.manage', 'organization', 'query', 'organizationId')
  @Get('github/install')
  githubInstall(@Me() me: Actor, @Query('organizationId') organizationId: string, @Res() res: Response) {
    this.redirectToGithub(res, { kind: 'install', organizationId, userId: me.user.id });
  }
  private redirectToGithub(res: Response, claims: object) {
    this.github.assertReady();
    const nonce = randomToken(16);
    res.cookie('dos_gh', nonce, {
      httpOnly: true,
      secure: this.config.secureCookies,
      sameSite: 'lax',
      path: '/api/v1/auth/github',
      maxAge: 1800000,
    });
    const state = jwt.sign({ ...claims, nonce: sha256(nonce) }, this.config.JWT_SECRET, {
      audience: 'github',
      expiresIn: '30m',
    });
    const kind = (claims as { kind: string }).kind;
    const redirect = encodeURIComponent(`${this.config.PUBLIC_URL}/api/v1/auth/github/callback`);
    res.redirect(
      kind === 'install'
        ? `${this.config.GITHUB_WEB_URL}/apps/${this.config.GITHUB_APP_SLUG}/installations/new?state=${state}`
        : `${this.config.GITHUB_WEB_URL}/login/oauth/authorize?client_id=${this.config.GITHUB_CLIENT_ID}&redirect_uri=${redirect}&state=${state}`,
    );
  }
  @Public()
  @RateLimit(20)
  @Get('github/callback')
  async callback(@Query() q: Record<string, string | undefined>, @Req() req: AuthedRequest, @Res() res: Response) {
    const back = (path: string, error?: string) =>
      res.redirect(`${this.config.PUBLIC_URL}${path}${error ? `?error=${encodeURIComponent(error)}` : ''}`);
    let s: { kind: 'login' | 'install'; nonce: string; organizationId?: string; userId?: string };
    try {
      s = jwt.verify(q.state ?? '', this.config.JWT_SECRET, { algorithms: ['HS256'], audience: 'github' }) as typeof s;
    } catch {
      return back('/login', 'GitHub sign-in expired. Try again.');
    }
    if (sha256(readCookie(req.headers.cookie, 'dos_gh') ?? '') !== s.nonce || !q.code)
      return back('/login', 'GitHub sign-in could not be verified. Try again.');
    res.clearCookie('dos_gh', { path: '/api/v1/auth/github' });
    try {
      const token = await this.github.exchangeCode(q.code);
      if (s.kind === 'login') {
        await this.identity.startSession(
          await this.identity.githubUser(await this.github.userProfile(token)),
          req,
          res,
        );
        return back('/');
      }
      // The installation ID comes from the URL, so confirm this GitHub user can really access it.
      const installation = (await this.github.userInstallations(token)).find((i) => String(i.id) === q.installation_id);
      if (!installation) return back('/settings/git', 'Your GitHub account cannot access that installation');
      const user = await this.db.user.findUniqueOrThrow({ where: { id: s.userId! } });
      const actor: Actor = { user, sessionId: null, tokenOrganizationId: null, organizationId: null, ip: req.ip ?? '' };
      await this.access.require(actor, 'repository.manage', 'organization', s.organizationId!);
      await this.github.saveConnection(s.organizationId!, String(installation.id), installation.account.login);
      await this.audit.record(actor, 'github.connected', 'connection', String(installation.id), {
        account: installation.account.login,
      });
      return back('/settings/git');
    } catch (e) {
      return back(
        s.kind === 'login' ? '/login' : '/settings/git',
        e instanceof AppError ? e.message : 'GitHub did not respond as expected. Try again.',
      );
    }
  }
}
