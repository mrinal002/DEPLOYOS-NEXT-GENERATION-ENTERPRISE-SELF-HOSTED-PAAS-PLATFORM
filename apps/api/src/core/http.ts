import { requestContext } from '@deployos/logger';
import {
  Body,
  Catch,
  HttpException,
  Query,
  type ArgumentsHost,
  type ExceptionFilter,
  type PipeTransform,
} from '@nestjs/common';
import { ApiBody, ApiQuery } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { Counter, Histogram, collectDefaultMetrics, register } from 'prom-client';
import { z } from 'zod';
import { log } from './infra.js';

export class AppError extends HttpException {
  constructor(
    status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message, status);
  }
}
export const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (message: string, code = 'CONFLICT') => new AppError(409, code, message);
export const invalid = (message: string, details?: unknown) => new AppError(422, 'INVALID', message, details);

class ZodPipe implements PipeTransform {
  constructor(private schema: z.ZodType) {}
  transform(value: unknown) {
    const r = this.schema.safeParse(value ?? {});
    if (!r.success)
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        r.error.issues[0]
          ? `${r.error.issues[0].path.join('.') || 'body'}: ${r.error.issues[0].message}`
          : 'Invalid request',
        r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    return r.data;
  }
}
const toOpenApi = (s: z.ZodType) =>
  z.toJSONSchema(s, { target: 'openapi-3.0', io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
const describe =
  (apply: (d: PropertyDescriptor, t: object, k: string | symbol) => void): ParameterDecorator =>
  (target, key) =>
    apply(Object.getOwnPropertyDescriptor(target, key!)!, target, key!);
/** Validates the body and documents it in OpenAPI from the same schema. */
export const ZBody =
  (schema: z.ZodType): ParameterDecorator =>
  (t, k, i) => {
    Body(new ZodPipe(schema))(t, k, i);
    describe((d) => ApiBody({ schema: toOpenApi(schema) as never })(t, k!, d))(t, k, i);
  };
export const ZQuery =
  (schema: z.ZodObject): ParameterDecorator =>
  (t, k, i) => {
    Query(new ZodPipe(schema))(t, k, i);
    const json = toOpenApi(schema) as { properties?: Record<string, object>; required?: string[] };
    for (const [name, s] of Object.entries(json.properties ?? {}))
      describe((d) =>
        ApiQuery({ name, required: json.required?.includes(name) ?? false, schema: s as never })(t, k!, d),
      )(t, k, i);
  };

collectDefaultMetrics({ prefix: 'deployos_api_' });
const requests = new Histogram({
  name: 'deployos_http_request_seconds',
  help: 'HTTP request duration',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 5],
});
export const errorsTotal = new Counter({
  name: 'deployos_background_errors_total',
  help: 'Background job errors',
  labelNames: ['job'],
});
export { register as metricsRegistry };

export interface AppRequest extends Request {
  id: string;
  rawBody?: Buffer;
}
/** Assigns the correlation ID and writes one structured log line per request. */
export function requestMiddleware(req: Request, res: Response, next: NextFunction) {
  const given = req.header('x-correlation-id');
  const id = given && /^[0-9a-f-]{36}$/i.test(given) ? given : randomUUID();
  (req as AppRequest).id = id;
  res.setHeader('x-correlation-id', id);
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    const route = (req.route as { path?: string } | undefined)?.path ?? 'unmatched';
    requests.observe({ method: req.method, route, status: res.statusCode }, seconds);
    if (!/^\/(health|metrics|agent|internal)/.test(req.path) || res.statusCode >= 500)
      log.info(
        { method: req.method, route, status: res.statusCode, ms: Math.round(seconds * 1000), requestId: id },
        'request',
      );
  });
  requestContext.run({ correlationId: id }, next);
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  catch(e: unknown, host: ArgumentsHost) {
    const req = host.switchToHttp().getRequest<AppRequest>();
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) return;
    let status = 500,
      code = 'INTERNAL',
      message = 'Something went wrong. Use the request ID to find it in the server logs.',
      details: unknown;
    if (e instanceof AppError) {
      status = e.getStatus();
      code = e.code;
      message = e.message;
      details = e.details;
    } else if (e instanceof HttpException) {
      status = e.getStatus();
      code = status === 404 ? 'NOT_FOUND' : 'HTTP_ERROR';
      message = e.message;
    } else if ((e as { code?: string })?.code === 'P2002') {
      status = 409;
      code = 'CONFLICT';
      message = 'That name is already in use';
    } else if (typeof (e as { status?: number })?.status === 'number' && (e as { status: number }).status < 500) {
      status = (e as { status: number }).status;
      code = 'BAD_REQUEST';
      message = 'The request could not be read';
    }
    if (status >= 500) log.error({ err: e, requestId: req.id }, 'request failed');
    res.status(status).json({ error: { code, message, details, requestId: req.id } });
  }
}
