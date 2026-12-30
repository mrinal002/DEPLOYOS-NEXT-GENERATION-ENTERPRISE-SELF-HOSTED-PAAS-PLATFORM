import './otel.js';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.js';
import { Config } from './core/config.js';
import { requestMiddleware } from './core/http.js';
import { listening, log } from './core/infra.js';
import { LiveGateway } from './observability/live.js';

async function main() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true, logger: ['error', 'warn'] });
  const config = app.get(Config);
  app.set('trust proxy', config.TRUST_PROXY);
  app.disable('x-powered-by');
  app.useBodyParser('json', { limit: '5mb' });
  app.use(requestMiddleware);
  app.use((_: Request, res: Response, next: NextFunction) => {
    res.set({
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'same-origin',
      'cache-control': 'no-store',
    });
    next();
  });
  app.enableShutdownHooks();
  SwaggerModule.setup(
    'api/docs',
    app,
    () =>
      SwaggerModule.createDocument(
        app,
        new DocumentBuilder()
          .setTitle('DeployOS API')
          .setVersion('1')
          .addBearerAuth()
          .addCookieAuth('dos_access')
          .build(),
      ),
    { jsonDocumentUrl: 'api/openapi.json' },
  );
  await app.listen(config.PORT, '0.0.0.0');
  listening.since = Date.now();
  app.get(LiveGateway).attach(app.getHttpServer());
  log.info({ port: config.PORT, roles: config.PROCESS_ROLES }, 'control plane started');
}
main().catch((e) => {
  log.fatal({ err: e }, 'startup failed');
  process.exit(1);
});
