import type { HeartbeatReply, LeasedTask, TaskOutcome, TaskProgress } from '@deployos/contracts';
import type { z } from 'zod';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
type Identity = { serverId: string; secret: string; roles: ('build' | 'runtime')[] };

export class Client {
  private identity?: Identity;
  private file = join(config.DATA_DIR, 'agent.json');
  get roles() {
    return this.identity!.roles;
  }
  async call<T>(path: string, body: unknown, timeout = 15000, auth = true): Promise<T> {
    const res = await fetch(`${config.CONTROL_PLANE_URL}/agent/v1/${path}`, {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
      headers: {
        'content-type': 'application/json',
        ...(auth ? { authorization: `Bearer ${this.identity!.serverId}.${this.identity!.secret}` } : {}),
      },
    });
    const text = await res.text();
    if (!res.ok) {
      let m = text;
      try {
        m = (JSON.parse(text) as { error: { message: string } }).error.message;
      } catch {
        /* not JSON */
      }
      throw new ApiError(res.status, m.slice(0, 500));
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }
  /** The registration token works once. After that the agent uses its own secret, stored with owner-only access. */
  async connect(describe: () => Promise<object>) {
    mkdirSync(config.DATA_DIR, { recursive: true, mode: 0o700 });
    if (existsSync(this.file)) {
      this.identity = JSON.parse(readFileSync(this.file, 'utf8')) as Identity;
      return false;
    }
    if (!config.AGENT_TOKEN) throw new Error('AGENT_TOKEN is required the first time an agent starts');
    this.identity = await this.call<Identity>(
      'register',
      { token: config.AGENT_TOKEN, ...(await describe()) },
      15000,
      false,
    );
    writeFileSync(this.file, JSON.stringify(this.identity), { mode: 0o600 });
    return true;
  }
  heartbeat = (body: object) => this.call<z.infer<typeof HeartbeatReply>>('heartbeat', body);
  lease = async (roles: string[], slots: number) =>
    (await this.call<{ tasks: LeasedTask[] }>('tasks/lease', { roles, slots, waitSeconds: 20 }, 40000)).tasks;
  progress = (id: string, body: z.input<typeof TaskProgress>) =>
    this.call<{ cancel: boolean }>(`tasks/${id}/progress`, body);
  finish = (id: string, body: z.input<typeof TaskOutcome>) => this.call(`tasks/${id}/finish`, body);
}
type Line = { ts: string; stream: 'stdout' | 'stderr' | 'system'; message: string };
/** What a task uses to report progress. Lines are masked before they leave this server. */
export class TaskContext {
  redact: (s: string) => string = (s) => s;
  private lines: Line[] = [];
  private phases: NonNullable<z.input<typeof TaskProgress>['phase']>[] = [];
  private commit?: z.input<typeof TaskProgress>['commit'];
  private timer: NodeJS.Timeout;
  private sending: Promise<void> = Promise.resolve();
  private total = 0;
  readonly controller = new AbortController();
  constructor(
    readonly id: string,
    private client: Client,
  ) {
    this.timer = setInterval(() => void this.flush(), 700);
  }
  get signal() {
    return this.controller.signal;
  }
  log(message: string, stream: Line['stream'] = 'system') {
    if (++this.total > 50000) {
      if (this.total === 50001)
        this.lines.push({
          ts: new Date().toISOString(),
          stream: 'system',
          message: 'Log limit reached. Later lines are not stored.',
        });
      return;
    }
    this.lines.push({ ts: new Date().toISOString(), stream, message: this.redact(message).slice(0, 16000) });
  }
  phase(p: TaskContext['phases'][number]) {
    this.phases.push(p);
    void this.flush();
  }
  checkedOut(c: { sha: string; message: string; author: string }) {
    this.commit = { sha: c.sha, message: c.message.slice(0, 500), author: c.author.slice(0, 200) };
  }
  flush() {
    this.sending = this.sending.then(async () => {
      while (this.lines.length || this.phases.length || this.commit) {
        const logs = this.lines.slice(0, 500),
          phase = this.phases[0],
          commit = this.commit;
        try {
          const r = await this.client.progress(this.id, { phase, logs, commit });
          this.lines.splice(0, logs.length);
          if (phase) this.phases.shift();
          if (commit) this.commit = undefined;
          if (r.cancel) {
            this.controller.abort();
            return;
          }
        } catch {
          return;
        }
      }
    });
    return this.sending;
  }
  async close() {
    clearInterval(this.timer);
    for (let i = 0; i < 3 && (await this.flush(), this.lines.length); i++)
      await new Promise((r) => setTimeout(r, 1000));
  }
}
