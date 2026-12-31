import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import type { Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { Access, AuthGuard, readCookie, type Actor } from '../core/auth.js';
import { Config } from '../core/config.js';
import { RedisService } from '../core/infra.js';

const Message = z.object({
  action: z.enum(['subscribe', 'unsubscribe']),
  channel: z.string().regex(/^(org|deployment|service):[0-9a-f-]{36}$/),
});
type Client = WebSocket & { actor: Actor; channels: Set<string>; alive: boolean };

/** Live updates at /api/v1/ws. Redis pub/sub connects the API instances, so a client can use any of them. */
@Injectable()
export class LiveGateway implements OnApplicationShutdown {
  private wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  private timer?: NodeJS.Timeout;
  constructor(
    private redis: RedisService,
    private guard: AuthGuard,
    private access: Access,
    private config: Config,
  ) {}
  attach(server: Server) {
    const sub = this.redis.connect();
    sub.psubscribe('live:*').catch(() => {});
    sub.on('pmessage', (_p: string, ch: string, data: string) => {
      const channel = ch.slice(5);
      // Access changed. The dashboard reconnects, and every subscription is checked again.
      if (channel.startsWith('kick:')) {
        for (const c of this.wss.clients as Set<Client>) if (c.actor.user.id === channel.slice(5)) c.close(4001);
        return;
      }
      for (const c of this.wss.clients as Set<Client>)
        if (c.channels.has(channel) && c.bufferedAmount < 5_000_000) c.send(`{"channel":"${channel}","data":${data}}`);
    });
    server.on('upgrade', (req, socket, head) => {
      const refuse = (status: string) => {
        socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      };
      if (req.url?.split('?')[0] !== '/api/v1/ws') return refuse('404 Not Found');
      if (req.headers.origin !== new URL(this.config.PUBLIC_URL).origin) return refuse('403 Forbidden');
      this.guard.session(readCookie(req.headers.cookie, 'dos_access') ?? '').then(
        (actor) => this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws as Client, { ...actor, ip: '' })),
        () => refuse('401 Unauthorized'),
      );
    });
    this.timer = setInterval(() => {
      for (const c of this.wss.clients as Set<Client>) {
        if (!c.alive) c.terminate();
        else {
          c.alive = false;
          c.ping();
          this.guard.sessionIsAlive(c.actor.sessionId!).then(
            (ok) => ok || c.close(4001),
            () => {},
          );
        }
      }
    }, 30000);
  }
  private accept(ws: Client, actor: Actor) {
    Object.assign(ws, { actor, channels: new Set<string>(), alive: true });
    ws.on('pong', () => {
      ws.alive = true;
    });
    ws.on('error', () => ws.terminate());
    ws.on('message', async (raw) => {
      try {
        const m = Message.parse(JSON.parse(String(raw)));
        if (m.action === 'unsubscribe') return void ws.channels.delete(m.channel);
        const [kind, id] = m.channel.split(':') as ['org' | 'deployment' | 'service', string];
        await this.access.require(
          { ...actor },
          kind === 'org' ? 'org.read' : 'service.read',
          kind === 'org' ? 'organization' : kind,
          id,
        );
        if (ws.channels.size < 50) ws.channels.add(m.channel);
        ws.send(JSON.stringify({ channel: m.channel, data: { type: 'subscribed' } }));
      } catch {
        ws.send(JSON.stringify({ error: 'This subscription was refused' }));
      }
    });
  }
  onApplicationShutdown() {
    clearInterval(this.timer);
    this.wss.clients.forEach((c) => c.close(1001));
  }
}
