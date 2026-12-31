import { CreateDomain, type Out } from '@deployos/contracts';
import { isUniqueViolation, type Tx } from '@deployos/database';
import { emit } from '@deployos/events';
import { randomToken, safeEqual, slugify } from '@deployos/security';
import { Controller, Delete, Get, Headers, HttpCode, Injectable, Param, Post } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import { Resolver } from 'node:dns/promises';
import { connect } from 'node:tls';
import { Audit, Can, Me, Public, RateLimit, correlationId, type Actor } from '../core/auth.js';
import { Config } from '../core/config.js';
import { AppError, ZBody, conflict, invalid, notFound } from '../core/http.js';
import { Db } from '../core/infra.js';
import { buildTraefikConfig, type RouteInput } from './traefik.js';

@Injectable()
export class Domains {
  private dns = new Resolver({ timeout: 5000, tries: 2 });
  constructor(
    private db: Db,
    private config: Config,
    private audit: Audit,
  ) {
    if (config.DNS_SERVERS.length) this.dns.setServers(config.DNS_SERVERS);
  }
  async ensurePlatformDomain(
    tx: Tx,
    service: { id: string; slug: string },
    project: { slug: string; organizationId: string },
    environmentId: string,
  ) {
    if (await tx.domain.findFirst({ where: { serviceId: service.id, environmentId, isPlatform: true } })) return;
    const env = await tx.environment.findUniqueOrThrow({ where: { id: environmentId } });
    const label = slugify(`${service.slug}-${project.slug}${env.isProduction ? '' : `-${env.slug}`}`);
    await this.addPlatformDomain(tx, service.id, project.organizationId, environmentId, label);
  }
  /** Gives a service an address below the platform's own domain and returns it. */
  async addPlatformDomain(tx: Tx, serviceId: string, organizationId: string, environmentId: string, label: string) {
    // Two people can deploy projects with the same names at the same moment. The second one waits and gets a suffix.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(4204, hashtext(${label}))`;
    const taken = await tx.domain.findFirst({ where: { hostname: `${label}.${this.config.PLATFORM_DOMAIN}` } });
    const hostname = `${
      taken
        ? `${label}-${randomToken(8)
            .toLowerCase()
            .replace(/[^a-z0-9]/g, '')
            .slice(0, 6)}`
        : label
    }.${this.config.PLATFORM_DOMAIN}`;
    await tx.domain.create({
      data: {
        organizationId,
        serviceId,
        environmentId,
        hostname,
        isPlatform: true,
        verificationToken: '',
        verifiedAt: new Date(),
      },
    });
    return hostname;
  }
  async create(actor: Actor, serviceId: string, environmentId: string, hostname: string) {
    const reserved = [this.config.PLATFORM_DOMAIN, new URL(this.config.PUBLIC_URL).hostname];
    if (reserved.some((r) => hostname === r || hostname.endsWith(`.${r}`)))
      throw invalid('This domain belongs to the platform');
    const d = await this.db.domain.create({
      data: {
        organizationId: actor.organizationId!,
        serviceId,
        environmentId,
        hostname,
        verificationToken: randomToken(18),
      },
    });
    await this.audit.record(actor, 'domain.added', 'domain', d.id, { hostname });
    return this.withInstructions(d);
  }
  withInstructions<T extends { hostname: string; verificationToken: string; isPlatform: boolean }>(d: T) {
    return {
      ...d,
      records: d.isPlatform
        ? []
        : [
            { type: 'TXT', name: `_deployos.${d.hostname}`, value: `deployos-verify=${d.verificationToken}` },
            this.config.PUBLIC_IP
              ? { type: 'A', name: d.hostname, value: this.config.PUBLIC_IP }
              : { type: 'CNAME', name: d.hostname, value: this.config.PLATFORM_DOMAIN },
          ],
    };
  }
  async verify(id: string) {
    const d = await this.db.domain.findUniqueOrThrow({ where: { id } });
    if (d.verifiedAt) return this.withInstructions(d);
    const records = await this.dns.resolveTxt(`_deployos.${d.hostname}`).catch(() => [] as string[][]);
    const ok = records.some((r) => r.join('') === `deployos-verify=${d.verificationToken}`);
    if (!ok) {
      await this.db.domain.update({
        where: { id },
        data: { lastCheckedAt: new Date(), lastError: 'The TXT record was not found' },
      });
      throw new AppError(
        422,
        'NOT_VERIFIED',
        `No matching TXT record at _deployos.${d.hostname}. DNS changes can take a few minutes.`,
      );
    }
    try {
      return await this.db.$transaction(async (tx) => {
        const v = await tx.domain.update({
          where: { id },
          data: {
            verifiedAt: new Date(),
            lastCheckedAt: new Date(),
            lastError: null,
            ...(this.config.APP_SCHEME === 'https' ? { certificate: { create: {} } } : {}),
          },
        });
        await emit(
          tx,
          'domain.verified',
          { organizationId: d.organizationId, domainId: d.id, hostname: d.hostname },
          correlationId(),
        );
        return this.withInstructions(v);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('Another service already uses this domain');
      throw e;
    }
  }
  async traefik() {
    const domains = await this.db.domain.findMany({
      where: { verifiedAt: { not: null }, service: { deletedAt: null, isPublic: true } },
    });
    const containers = await this.db.container.findMany({
      where: { inRotation: true, status: 'RUNNING', hostPort: { not: null } },
      include: { server: true, deployment: true },
      orderBy: { id: 'asc' },
    });
    const routes = domains.map((d): RouteInput => {
      const live = containers.filter(
        (c) => c.deployment.serviceId === d.serviceId && c.deployment.environmentId === d.environmentId,
      );
      return {
        hostname: d.hostname,
        isPlatform: d.isPlatform,
        targetId: `${d.serviceId}-${d.environmentId.slice(0, 8)}`,
        healthPath:
          (live[0]?.deployment.config as { healthCheck?: { path: string | null } } | undefined)?.healthCheck?.path ??
          null,
        servers: live.map((c) => `http://${c.server.advertiseAddress}:${c.hostPort}`),
      };
    });
    return buildTraefikConfig(routes, {
      https: this.config.APP_SCHEME === 'https',
      certResolver: this.config.CERT_RESOLVER,
    });
  }
  /** Reads the certificate Traefik serves. It connects to our own edge, never to an address a user controls. */
  async checkCertificates() {
    if (this.config.APP_SCHEME !== 'https') return;
    const due = await this.db.domain.findMany({
      where: {
        verifiedAt: { not: null },
        OR: [
          { certificate: null },
          {
            certificate: {
              OR: [
                { checkedAt: null },
                { status: { not: 'ISSUED' } },
                { checkedAt: { lt: new Date(Date.now() - 12 * 3600000) } },
              ],
            },
          },
        ],
      },
      include: { certificate: true },
      take: 50,
    });
    for (const d of due) {
      const r = await this.readCertificate(d.hostname);
      const data = r.ok
        ? {
            status: 'ISSUED',
            issuer: r.issuer,
            notBefore: r.notBefore,
            notAfter: r.notAfter,
            lastError: null,
            checkedAt: new Date(),
          }
        : { status: r.expired ? 'EXPIRED' : 'PENDING', lastError: r.error, checkedAt: new Date() };
      await this.db.$transaction(async (tx) => {
        await tx.certificate.upsert({ where: { domainId: d.id }, create: { domainId: d.id, ...data }, update: data });
        if (r.ok && d.certificate?.notAfter?.getTime() !== r.notAfter.getTime())
          await emit(tx, 'certificate.issued', {
            organizationId: d.organizationId,
            domainId: d.id,
            hostname: d.hostname,
            notAfter: r.notAfter.toISOString(),
          });
      });
    }
  }
  private readCertificate(servername: string) {
    const [host, port] = this.config.EDGE_TLS_ADDRESS.split(':');
    type R =
      { ok: true; issuer: string; notBefore: Date; notAfter: Date } | { ok: false; error: string; expired?: boolean };
    return new Promise<R>((resolve) => {
      const s = connect(
        { host, port: Number(port ?? 443), servername, rejectUnauthorized: false, timeout: 8000 },
        () => {
          const c = s.getPeerCertificate();
          resolve(
            s.authorized
              ? {
                  ok: true,
                  issuer: String(c.issuer?.O ?? c.issuer?.CN ?? 'Unknown'),
                  notBefore: new Date(c.valid_from),
                  notAfter: new Date(c.valid_to),
                }
              : {
                  ok: false,
                  error: `No trusted certificate yet (${String(s.authorizationError)})`,
                  expired: String(s.authorizationError) === 'CERT_HAS_EXPIRED',
                },
          );
          s.destroy();
        },
      );
      s.on('timeout', () => {
        s.destroy();
        resolve({ ok: false, error: 'The proxy did not respond' });
      });
      s.on('error', (e) => resolve({ ok: false, error: e.message }));
    });
  }
}
@ApiTags('Domains')
@Controller()
export class DomainsController {
  constructor(
    private domains: Domains,
    private db: Db,
    private audit: Audit,
    private config: Config,
  ) {}
  @Can('domain.manage', 'service', 'body', 'serviceId')
  @Post('api/v1/domains')
  async create(@Me() me: Actor, @ZBody(CreateDomain) b: Out<typeof CreateDomain>) {
    const s = await this.db.service.findUniqueOrThrow({ where: { id: b.serviceId } });
    const e = await this.db.environment.findFirst({
      where: { projectId: s.projectId, ...(b.environmentId ? { id: b.environmentId } : { isProduction: true }) },
    });
    if (!e) throw notFound('Environment');
    return this.domains.create(me, s.id, e.id, b.hostname);
  }
  @Can('service.read', 'project')
  @Get('api/v1/projects/:id/domains')
  async list(@Param('id') id: string) {
    return (
      await this.db.domain.findMany({
        where: { service: { projectId: id, deletedAt: null } },
        include: { certificate: true, service: { select: { name: true } }, environment: { select: { name: true } } },
        orderBy: { createdAt: 'asc' },
      })
    ).map((d) => this.domains.withInstructions(d));
  }
  @Can('service.read', 'organization')
  @Get('api/v1/organizations/:id/domains')
  listAll(@Param('id') id: string) {
    return this.db.domain.findMany({
      where: { organizationId: id, service: { deletedAt: null } },
      select: {
        id: true,
        hostname: true,
        isPlatform: true,
        verifiedAt: true,
        lastError: true,
        createdAt: true,
        certificate: { select: { status: true, notAfter: true } },
        environment: { select: { name: true } },
        service: { select: { id: true, name: true, project: { select: { id: true, name: true } } } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }
  @Can('domain.manage', 'domain')
  @RateLimit(20)
  @HttpCode(200)
  @Post('api/v1/domains/:id/verify')
  verify(@Param('id') id: string) {
    return this.domains.verify(id);
  }
  @Can('domain.manage', 'domain')
  @HttpCode(204)
  @Delete('api/v1/domains/:id')
  async remove(@Me() me: Actor, @Param('id') id: string) {
    const d = await this.db.domain.delete({ where: { id } });
    await this.audit.record(me, 'domain.removed', 'domain', id, { hostname: d.hostname });
  }
  @Public()
  @RateLimit(0)
  @ApiExcludeEndpoint()
  @Get('internal/traefik')
  traefik(@Headers('x-internal-token') token?: string) {
    if (!token || !safeEqual(token, this.config.INTERNAL_TOKEN))
      throw new AppError(401, 'UNAUTHENTICATED', 'Invalid internal token');
    return this.domains.traefik();
  }
}
