import { ChannelInput, EVENT_SCHEMAS, Page, type EventEnvelope, type Out } from '@deployos/contracts';
import type { Tx } from '@deployos/database';
import { UnsafeUrlError, assertPublicHttps } from '@deployos/security';
import { Controller, Delete, Get, HttpCode, Injectable, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { request } from 'node:https';
import { Audit, Authenticated, Can, Me, type Actor } from '../core/auth.js';
import { Config } from '../core/config.js';
import { ZBody, ZQuery, invalid } from '../core/http.js';
import { Db, Secrets, log } from '../core/infra.js';
import { GithubApi } from '../repositories/github-api.js';
import { Mailer } from './mailer.js';

type Message = { title: string; body: string; link?: string; organizationId: string | null; admins?: boolean };
/** Sends JSON to a user-supplied URL. The connection is pinned to the address that was checked and redirects are not followed. */
export async function postWebhook(target: string, body: unknown) {
  const { url, addresses } = await assertPublicHttps(target);
  const data = JSON.stringify(body),
    address = addresses[0]!,
    family = address.includes(':') ? 6 : 4;
  await new Promise<void>((ok, fail) => {
    const r = request(
      url,
      {
        method: 'POST',
        timeout: 8000,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(data),
          'user-agent': 'DeployOS-Webhook',
        },
        lookup: (_h, o, cb) =>
          o.all
            ? (cb as unknown as (e: null, a: object[]) => void)(null, [{ address, family }])
            : cb(null, address, family),
      },
      (res) => {
        res.resume();
        if ((res.statusCode ?? 500) < 300) ok();
        else fail(new Error(`The webhook returned ${res.statusCode}`));
      },
    );
    r.on('timeout', () => r.destroy(new Error('The webhook timed out')));
    r.on('error', fail);
    r.end(data);
  });
}

@Injectable()
export class Notifications {
  constructor(
    private db: Db,
    private config: Config,
    private secrets: Secrets,
    private mailer: Mailer,
    private github: GithubApi,
  ) {}
  private async describe(e: EventEnvelope, tx: Tx): Promise<Message | null> {
    const service = async (id: string) => (await tx.service.findUnique({ where: { id } }))?.name ?? 'A service';
    switch (e.type) {
      case 'deployment.failed':
        return {
          organizationId: e.payload.organizationId,
          title: `${await service(e.payload.serviceId)} failed to deploy`,
          body: e.payload.reason ?? 'Open the deployment to see why.',
          link: `/deployments/${e.payload.deploymentId}`,
        };
      case 'deployment.completed':
        return {
          organizationId: e.payload.organizationId,
          title: `${await service(e.payload.serviceId)} is live`,
          body: 'The new version is serving traffic.',
          link: `/deployments/${e.payload.deploymentId}`,
        };
      case 'deployment.rolled_back':
        return {
          organizationId: e.payload.organizationId,
          title: `${await service(e.payload.serviceId)} was rolled back`,
          body: 'The earlier version is serving traffic again.',
          link: `/deployments/${e.payload.deploymentId}`,
        };
      case 'container.crashed':
        return {
          organizationId: e.payload.organizationId,
          title: `${await service(e.payload.serviceId)} crashed`,
          body: e.payload.reason ?? 'The container stopped unexpectedly.',
          link: `/services/${e.payload.serviceId}`,
        };
      case 'resource.limit.exceeded':
        return {
          organizationId: e.payload.organizationId,
          title: `${await service(e.payload.serviceId)} is over its ${e.payload.metric === 'cpu_percent' ? 'CPU' : 'memory'} alert`,
          body: `${e.payload.value}% used, alert set at ${e.payload.threshold}%.`,
          link: `/services/${e.payload.serviceId}`,
        };
      case 'domain.verified':
        return {
          organizationId: e.payload.organizationId,
          title: `${e.payload.hostname} is verified`,
          body: 'Traffic to this domain now reaches your service.',
        };
      case 'worker.disconnected':
        return {
          organizationId: null,
          admins: true,
          title: `Server ${e.payload.name} is offline`,
          body: 'It stopped sending heartbeats. Apps on it may be down.',
          link: '/servers',
        };
      default:
        return null;
    }
  }
  handle = async (e: EventEnvelope, tx: Tx) => {
    const m = await this.describe(e, tx);
    if (!m) return;
    const users = m.admins
      ? (await tx.user.findMany({ where: { isPlatformAdmin: true, deletedAt: null } })).map((u) => u.id)
      : (await tx.organizationMember.findMany({ where: { organizationId: m.organizationId! } })).map((u) => u.userId);
    await tx.notification.createMany({
      data: users.map((userId) => ({
        userId,
        organizationId: m.organizationId,
        type: e.type,
        title: m.title,
        body: m.body,
        link: m.link,
      })),
    });
    if (!m.organizationId) return;
    for (const c of await tx.notificationChannel.findMany({
      where: { organizationId: m.organizationId, events: { has: e.type } },
    })) {
      const target = this.secrets.decrypt(c.target, `channel:${c.organizationId}`);
      let lastError: string | null = null;
      // One broken channel must not block the others, so its error is shown in settings instead of being retried.
      try {
        if (c.kind === 'EMAIL')
          await this.mailer.send(target, m.title, `${m.body}\n\n${m.link ? this.config.PUBLIC_URL + m.link : ''}`);
        else
          await postWebhook(target, {
            event: e.type,
            id: e.id,
            occurredAt: e.occurredAt,
            title: m.title,
            text: `${m.title}: ${m.body}`,
            content: `${m.title}: ${m.body}`,
            url: m.link ? this.config.PUBLIC_URL + m.link : null,
            data: e.payload,
          });
      } catch (err) {
        lastError = (err as Error).message.slice(0, 300);
      }
      if (lastError !== c.lastError) await tx.notificationChannel.update({ where: { id: c.id }, data: { lastError } });
    }
  };
  /** Reports deployment status on the commit in GitHub. */
  githubStatus = async (e: EventEnvelope, tx: Tx) => {
    if (!e.type.startsWith('deployment.') || !this.config.githubReady) return;
    const id = (e.payload as { deploymentId: string }).deploymentId;
    const d = await tx.deployment.findUnique({
      where: { id },
      include: { environment: true, service: { include: { repository: { include: { connection: true } } } } },
    });
    const repo = d?.service.repository;
    if (!d || !d.commitSha || !repo || repo.connection.suspendedAt) return;
    const state = ['deployment.completed', 'deployment.rolled_back'].includes(e.type)
      ? 'success'
      : ['deployment.failed', 'deployment.cancelled'].includes(e.type)
        ? 'failure'
        : 'pending';
    await this.github
      .setStatus(
        repo.connection.installationId,
        repo.fullName,
        d.commitSha,
        state,
        d.failureReason ?? { success: 'Live', failure: 'Cancelled', pending: 'Deploying' }[state],
        `${this.config.PUBLIC_URL}/deployments/${d.id}`,
        `deployos/${d.service.slug}/${d.environment.slug}`,
      )
      .catch((err: Error) => log.warn({ err: err.message, deploymentId: id }, 'could not report status to GitHub'));
  };
}
@ApiTags('Notifications')
@Controller('api/v1')
export class NotificationsController {
  constructor(
    private db: Db,
    private secrets: Secrets,
    private audit: Audit,
    private config: Config,
  ) {}
  @Authenticated()
  @Get('notifications')
  async list(@Me() me: Actor, @ZQuery(Page) q: Out<typeof Page>) {
    const [items, unread] = await Promise.all([
      this.db.notification.findMany({ where: { userId: me.user.id }, orderBy: { createdAt: 'desc' }, take: q.limit }),
      this.db.notification.count({ where: { userId: me.user.id, readAt: null } }),
    ]);
    return { items, unread };
  }
  @Authenticated()
  @HttpCode(204)
  @Post('notifications/read')
  async read(@Me() me: Actor) {
    await this.db.notification.updateMany({
      where: { userId: me.user.id, readAt: null },
      data: { readAt: new Date() },
    });
  }
  @Can('org.read', 'organization')
  @Get('organizations/:id/channels')
  channels(@Param('id') id: string) {
    return this.db.notificationChannel.findMany({
      where: { organizationId: id },
      select: { id: true, kind: true, events: true, lastError: true, createdAt: true },
    });
  }
  @Can('alert.manage', 'organization')
  @Post('organizations/:id/channels')
  async create(@Me() me: Actor, @Param('id') id: string, @ZBody(ChannelInput) b: Out<typeof ChannelInput>) {
    if (b.events.some((e) => !(e in EVENT_SCHEMAS))) throw invalid('Unknown event');
    if (b.kind === 'EMAIL') {
      if (!this.config.SMTP_URL) throw invalid('Email is not configured on this server');
      if (!/^[^@\s]+@[^@\s]+$/.test(b.target)) throw invalid('Enter an email address');
    } else
      await assertPublicHttps(b.target).catch((e: Error) => {
        throw e instanceof UnsafeUrlError ? invalid(e.message) : e;
      });
    const c = await this.db.notificationChannel.create({
      data: {
        organizationId: id,
        kind: b.kind,
        events: b.events,
        target: this.secrets.encrypt(b.target, `channel:${id}`),
      },
    });
    await this.audit.record(me, 'channel.created', 'channel', c.id, { kind: b.kind });
    return { id: c.id, kind: c.kind, events: c.events };
  }
  @Can('alert.manage', 'channel')
  @HttpCode(204)
  @Delete('channels/:id')
  async remove(@Param('id') id: string) {
    await this.db.notificationChannel.delete({ where: { id } });
  }
}
