import { z } from 'zod';
const id = z.uuid();
const org = { organizationId: id };
const build = z.object({ ...org, buildId: id, deploymentId: id, serviceId: id });
const deployment = z.object({
  ...org,
  deploymentId: id,
  serviceId: id,
  environmentId: id,
  state: z.string(),
  reason: z.string().nullish(),
});
const container = z.object({ ...org, containerId: id, deploymentId: id, serviceId: id, reason: z.string().nullish() });
const worker = z.object({ serverId: id, name: z.string() });

/** Every event in the system. Payload changes that break consumers need a new version number. */
export const EVENT_SCHEMAS = {
  'user.created': z.object({ userId: id }),
  'organization.created': z.object({ ...org }),
  'project.created': z.object({ ...org, projectId: id }),
  'repository.connected': z.object({ ...org, repositoryId: id }),
  'repository.push.received': z.object({ repositoryFullName: z.string(), branch: z.string(), commitSha: z.string() }),
  'build.requested': build,
  'build.started': build,
  'build.completed': build,
  'build.failed': build,
  'deployment.requested': deployment,
  'deployment.started': deployment,
  'deployment.completed': deployment,
  'deployment.failed': deployment,
  'deployment.rolled_back': deployment,
  'deployment.cancelled': deployment,
  'container.started': container,
  'container.stopped': container,
  'container.crashed': container,
  'worker.registered': worker,
  'worker.heartbeat': worker,
  'worker.disconnected': worker,
  'domain.verified': z.object({ ...org, domainId: id, hostname: z.string() }),
  'certificate.issued': z.object({ ...org, domainId: id, hostname: z.string(), notAfter: z.string() }),
  'health.check.failed': container,
  'resource.limit.exceeded': z.object({
    ...org,
    serviceId: id,
    metric: z.string(),
    value: z.number(),
    threshold: z.number(),
  }),
} as const;
export type EventType = keyof typeof EVENT_SCHEMAS;
export type EventPayload<T extends EventType> = z.infer<(typeof EVENT_SCHEMAS)[T]>;
export const EVENT_VERSION = 1;
export type EventEnvelope<T extends EventType = EventType> = {
  [K in T]: {
    id: string;
    type: K;
    version: number;
    correlationId: string;
    occurredAt: string;
    payload: EventPayload<K>;
  };
}[T];
