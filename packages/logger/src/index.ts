import { AsyncLocalStorage } from 'node:async_hooks';
import pino from 'pino';

/** Carries the correlation ID through async work so logs and events can be joined. */
export const requestContext = new AsyncLocalStorage<{ correlationId: string }>();
export const createLogger = (service: string) =>
  pino({
    level: process.env.LOG_LEVEL ?? 'info',
    base: { service },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-internal-token"]',
        'res.headers["set-cookie"]',
        '*.password',
        '*.token',
        '*.secret',
        '*.env',
      ],
      censor: '[redacted]',
    },
    mixin: () => {
      const c = requestContext.getStore();
      return c ? { correlationId: c.correlationId } : {};
    },
  });
export type Logger = pino.Logger;
