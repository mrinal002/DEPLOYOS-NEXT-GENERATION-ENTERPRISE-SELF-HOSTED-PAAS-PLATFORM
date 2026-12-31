import {
  ChannelInput,
  EVENT_SCHEMAS,
  LIMITS,
  NOTIFIABLE,
  NotificationPreferences,
  Page,
  type EventEnvelope,
  type LimitKey,
  type Out,
} from '@deployos/contracts';
import type { Tx } from '@deployos/database';
import { UnsafeUrlError, assertPublicHttps } from '@deployos/security';
import { Controller, Delete, Get, HttpCode, Injectable, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { request } from 'node:https';
import { Audit, Authenticated, Can, Me, type Actor } from '../core/auth.js';
import { Config } from '../core/config.js';
import { ZBody, ZQuery, invalid } from '../core/http.js';
import { Db, Secrets, log } from '../core/infra.js';
import { GithubApi } from '../repositories/github-api.js';
import { Mailer } from './mailer.js';

type Message = {
  title: string;
  body: string;
  link?: string;
  organizationId: string | null;
  admins?: boolean;
  userId?: string;
  /** At most once a day for each title. */
  once?: boolean;
};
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
    const deployment = async (
      p: { organizationId: string; deploymentId: string; serviceId: string },
      what: string,
      body: string,
    ): Promise<Message> => ({
      organizationId: p.organizationId,
      title: `${await service(p.serviceId)} ${what}`,
      body,
      link: `/deployments/${p.deploymentId}`,
    });
    switch (e.type) {
      case 'deployment.started':
        return deployment(e.payload, 'is deploying', 'The build has started.');
      case 'build.completed':
        return deployment(e.payload, 'was built', 'The new version starts next.');
      case 'build.failed':
        return deployment(e.payload, 'did not build', 'Open the build log to see why.');
      case 'deployment.failed':
        return deployment(e.payload, 'failed to deploy', e.payload.reason ?? 'Open the deployment to see why.');
      case 'deployment.completed':
        return deployment(e.payload, 'is live', 'The new version is serving traffic.');
      case 'deployment.rolled_back':
        return deployment(e.payload, 'was rolled back', 'The earlier version is serving traffic again.');
      case 'container.crashed':
      case 'container.recovered':
        return {
          organizationId: e.payload.organizationId,
          title: `${await service(e.payload.serviceId)} ${e.type === 'container.crashed' ? 'crashed' : 'recovered'}`,
          body:
            e.type === 'container.crashed'
              ? (e.payload.reason ?? 'The container stopped unexpectedly.')
              : 'The container is running again.',
          link: `/services/${e.payload.serviceId}`,
        };
      case 'resource.limit.exceeded':
        return {
          organizationId: e.payload.organizationId,
          title: `${await service(e.payload.serviceId)} is over its ${e.payload.metric === 'cpu_percent' ? 'CPU' : 'memory'} alert`,
          body: `${e.payload.value}% used, alert set at ${e.payload.threshold}%.`,
          link: `/services/${e.payload.serviceId}`,
        };
      case 'quota.exceeded': {
        const name = LIMITS[e.payload.limit as LimitKey] ?? e.payload.limit;
        return {
          organizationId: e.payload.organizationId,
          title: `Limit reached: ${name}`,
          body: `The limit is ${e.payload.allowed}. Free some up, or ask for a larger plan.`,
          link: '/usage',
          once: true,
        };
      }
      case 'plan.changed':
        return {
          organizationId: e.payload.organizationId,
          title: `Your plan is now ${e.payload.planName}`,
          body: 'The new limits apply from now on.',
          link: '/usage',
        };
      case 'domain.verified':
        return {
          organizationId: e.payload.organizationId,
          title: `${e.payload.hostname} is verified`,
          body: 'Traffic to this domain now reaches your service.',
          link: '/domains',
        };
      case 'certificate.issued':
        return {
          organizationId: e.payload.organizationId,
          title: `${e.payload.hostname} has an SSL certificate`,
          body: `It is valid until ${e.payload.notAfter.slice(0, 10)} and renews by itself.`,
          link: '/domains',
        };
      case 'user.suspended':
        return {
          organizationId: null,
          userId: e.payload.userId,
          title: 'Your account is suspended',
          body: `Reason: ${e.payload.reason}`,
        };
      case 'user.reactivated':
        return {
          organizationId: null,
          userId: e.payload.userId,
          title: 'Your account is active again',
          body: 'You can sign in and deploy again.',
        };
      case 'worker.disconnected':
        return {
          organizationId: null,
          admins: true,
          title: `Server ${e.payload.name} is offline`,
          body: 'It stopped sending heartbeats. Apps on it may be down.',
          link: '/admin/servers',
        };
      default:
        return null;
    }
  }
  private recipients(m: Message, tx: Tx) {
    return tx.user.findMany({
      where: {
        deletedAt: null,
        ...(m.userId
          ? { id: m.userId }
          : m.admins
            ? { isPlatformAdmin: true }
            : { memberships: { some: { organizationId: m.organizationId! } } }),
      },
      include: { notificationPreferences: true },
    });
  }
  handle = async (e: EventEnvelope, tx: Tx) => {
    const m = await this.describe(e, tx);
    if (!m) return;
    const today = new Date(Date.now() - 86400000);
    if (
      m.once &&
      (await tx.notification.findFirst({
        where: { organizationId: m.organizationId, type: e.type, title: m.title, createdAt: { gt: today } },
      }))
    )
      return;
    const defaults = NOTIFIABLE[e.type as keyof typeof NOTIFIABLE] as { email: boolean } | undefined;
    const users = (await this.recipients(m, tx)).map((u) => {
      const own = defaults && u.notificationPreferences.find((p) => p.event === e.type);
      // Notices about the account itself and about servers cannot be turned off.
      return { ...u, inApp: own?.inApp ?? true, byEmail: own?.email ?? defaults?.email ?? true };
    });
    await tx.notification.createMany({
      data: users
        .filter((u) => u.inApp)
        .map((u) => ({
          userId: u.id,
          organizationId: m.organizationId,
          type: e.type,
          title: m.title,
          body: m.body,
          link: m.link,
        })),
    });
    const text = `${m.body}\n\n${m.link ? this.config.PUBLIC_URL + m.link : ''}`;
    for (const u of users) if (u.byEmail) await this.mailer.send(u.email, m.title, text);
    if (!m.organizationId) return;
    for (const c of await tx.notificationChannel.findMany({
      where: { organizationId: m.organizationId, events: { has: e.type } },
    })) {
      const target = this.secrets.decrypt(c.target, `channel:${c.organizationId}`);
      let lastError: string | null = null;
      // One broken channel must not block the others, so its error is shown in settings instead of being retried.
      try {
        if (c.kind === 'EMAIL') await this.mailer.send(target, m.title, text);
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
  /** Tells every active user. */
  async announce(title: string, body: string, email: boolean) {
    const users = await this.db.user.findMany({
      where: { deletedAt: null, suspendedAt: null },
      select: { id: true, email: true },
    });
    await this.db.notification.createMany({
      data: users.map((u) => ({ userId: u.id, type: 'announcement', title, body })),
    });
    if (email) for (const u of users) await this.mailer.send(u.email, title, body);
    return users.length;
  }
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
  @Authenticated()
  @Get('notifications/preferences')
  async preferences(@Me() me: Actor) {
    const own = new Map(
      (await this.db.notificationPreference.findMany({ where: { userId: me.user.id } })).map((p) => [p.event, p]),
    );
    return Object.entries(NOTIFIABLE).map(([event, d]) => ({
      event,
      label: d.label,
      inApp: own.get(event)?.inApp ?? true,
      email: own.get(event)?.email ?? d.email,
    }));
  }
  @Authenticated()
  @HttpCode(204)
  @Put('notifications/preferences')
  async setPreferences(@Me() me: Actor, @ZBody(NotificationPreferences) b: Out<typeof NotificationPreferences>) {
    const userId = me.user.id;
    await this.db.$transaction(
      b.preferences.map(({ event, ...data }) =>
        this.db.notificationPreference.upsert({
          where: { userId_event: { userId, event } },
          create: { userId, event, ...data },
          update: data,
        }),
      ),
    );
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
