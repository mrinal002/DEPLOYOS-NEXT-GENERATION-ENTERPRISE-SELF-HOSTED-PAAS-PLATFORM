import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { createTransport } from 'nodemailer';
import { Config } from '../core/config.js';
import { RedisService, log } from '../core/infra.js';

type Mail = { to: string; subject: string; text: string };
/** Queues email in Redis and retries with backoff. Off when SMTP_URL is not set. */
@Injectable()
export class Mailer implements OnModuleInit, OnApplicationShutdown {
  private queue?: Queue<Mail>;
  private worker?: Worker<Mail>;
  constructor(
    private config: Config,
    private redis: RedisService,
  ) {}
  get enabled() {
    return !!this.config.SMTP_URL;
  }
  onModuleInit() {
    if (!this.enabled) return;
    this.queue = new Queue('email', { connection: this.redis.connect() });
    if (!this.config.PROCESS_ROLES.includes('worker')) return;
    const transport = createTransport(this.config.SMTP_URL);
    this.worker = new Worker(
      'email',
      async (job) => {
        await transport.sendMail({ from: this.config.SMTP_FROM, ...job.data });
      },
      { connection: this.redis.connect() },
    );
    this.worker.on('failed', (job, e) => log.error({ err: e.message, jobId: job?.id }, 'email failed'));
  }
  async send(to: string, subject: string, text: string) {
    await this.queue?.add(
      'send',
      { to, subject, text },
      {
        attempts: 5,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: true,
        removeOnFail: { age: 86400 },
      },
    );
  }
  async onApplicationShutdown() {
    await this.worker?.close();
    await this.queue?.close();
  }
}
