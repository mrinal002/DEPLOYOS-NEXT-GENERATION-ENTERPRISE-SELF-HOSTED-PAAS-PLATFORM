import { z } from 'zod';
import { BuildOverrides, DetectionReport, HealthCheck, PlanSchema } from './config.js';
import { ServiceStack } from './stack.js';

export const AGENT_ROLES = ['build', 'runtime'] as const;
export const AgentRole = z.enum(AGENT_ROLES);
export const Capacity = z.object({ cpus: z.number(), memoryMb: z.number(), diskMb: z.number() });

export const RegisterAgent = z.object({
  token: z.string().min(20),
  name: z.string().min(1).max(100),
  advertiseAddress: z.string().max(255),
  roles: z.array(AgentRole).min(1),
  version: z.string(),
  capacity: Capacity,
  capabilities: z.object({
    dockerVersion: z.string(),
    os: z.string(),
    arch: z.string(),
    securityOptions: z.array(z.string()),
  }),
});
export const ContainerReport = z.object({
  containerId: z.uuid(),
  running: z.boolean(),
  exitCode: z.number().nullable(),
  restartCount: z.number(),
  oomKilled: z.boolean(),
  hostPort: z.number().nullable(),
  stats: z
    .object({
      cpuPercent: z.number(),
      memoryBytes: z.number(),
      networkRxBytes: z.number(),
      networkTxBytes: z.number(),
      diskReadBytes: z.number(),
      diskWriteBytes: z.number(),
    })
    .nullable(),
});
export const Heartbeat = z.object({
  usage: z.object({ cpuPercent: z.number(), memoryUsedMb: z.number(), diskUsedMb: z.number() }),
  capacity: Capacity,
  activeTasks: z.array(z.uuid()),
  containers: z.array(ContainerReport),
  databases: z.array(z.object({ databaseId: z.uuid(), running: z.boolean() })),
});
export const HeartbeatReply = z.object({
  draining: z.boolean(),
  cancelTasks: z.array(z.uuid()),
  removeContainers: z.array(z.string()),
});

const git = z.object({
  url: z.string(),
  branch: z.string(),
  commitSha: z.string().nullable(),
  token: z.string().nullable(),
});
const mount = z.object({ volumeName: z.string(), path: z.string() });

/** Work an agent can lease. `git.token` and `env` are added at lease time and never stored in the task row. */
export const TASKS = {
  'repo.analyze': {
    role: 'build',
    payload: z.object({ git, rootDirectory: z.string(), overrides: BuildOverrides }),
    result: z.object({ report: DetectionReport, commitSha: z.string(), branches: z.array(z.string()) }),
  },
  'image.build': {
    role: 'build',
    payload: z.object({
      git,
      rootDirectory: z.string(),
      overrides: BuildOverrides,
      imageTag: z.string(),
      push: z.boolean(),
      timeoutSeconds: z.number(),
      env: z.array(z.object({ key: z.string(), value: z.string(), secret: z.boolean() })),
      stack: ServiceStack.nullish(),
    }),
    result: z.object({
      commitSha: z.string(),
      commitMessage: z.string(),
      commitAuthor: z.string(),
      imageTag: z.string(),
      imageBytes: z.number(),
      plan: PlanSchema,
      report: DetectionReport,
    }),
  },
  'container.start': {
    role: 'runtime',
    payload: z.object({
      containerId: z.uuid(),
      name: z.string(),
      imageTag: z.string(),
      pull: z.boolean(),
      networkName: z.string(),
      alias: z.string(),
      /** The Compose name, entrypoint, command and health check of a service that came from a Compose file. */
      stack: ServiceStack.nullish(),
      port: z.number(),
      publish: z.boolean(),
      cpu: z.number(),
      memoryMb: z.number(),
      startCommand: z.string().nullable(),
      mounts: z.array(mount),
      healthCheck: HealthCheck,
      labels: z.record(z.string(), z.string()),
      env: z.record(z.string(), z.string()),
      secretKeys: z.array(z.string()),
    }),
    result: z.object({ dockerId: z.string(), hostPort: z.number().nullable() }),
  },
  'container.stop': {
    role: 'runtime',
    payload: z.object({ name: z.string(), graceSeconds: z.number(), remove: z.boolean() }),
    result: z.object({}),
  },
  'container.restart': {
    role: 'runtime',
    payload: z.object({
      name: z.string(),
      port: z.number(),
      healthCheck: HealthCheck,
      ownHealth: z.boolean().default(false),
    }),
    result: z.object({ dockerId: z.string(), hostPort: z.number().nullable() }),
  },
  'image.remove': {
    role: 'runtime',
    payload: z.object({ imageTags: z.array(z.string()) }),
    result: z.object({ removed: z.number() }),
  },
  'database.create': {
    role: 'runtime',
    payload: z.object({
      databaseId: z.uuid(),
      name: z.string(),
      engine: z.enum(['postgres', 'mysql', 'redis']),
      version: z.string(),
      volumeName: z.string(),
      networkName: z.string(),
      alias: z.string(),
      cpu: z.number(),
      memoryMb: z.number(),
      credentials: z.object({ username: z.string(), password: z.string(), database: z.string() }),
    }),
    result: z.object({ dockerId: z.string() }),
  },
  'database.action': {
    role: 'runtime',
    payload: z.object({
      name: z.string(),
      action: z.enum(['start', 'stop', 'restart', 'delete']),
      volumeName: z.string(),
    }),
    result: z.object({}),
  },
  'backup.create': {
    role: 'runtime',
    payload: z.object({
      kind: z.enum(['database', 'volume']),
      backupId: z.uuid(),
      containerName: z.string().nullable(),
      engine: z.string().nullable(),
      volumeName: z.string(),
      uploadUrl: z.string().nullable(),
    }),
    result: z.object({ sizeBytes: z.number(), sha256: z.string() }),
  },
  'backup.restore': {
    role: 'runtime',
    payload: z.object({
      kind: z.enum(['database', 'volume']),
      backupId: z.uuid(),
      containerName: z.string().nullable(),
      engine: z.string().nullable(),
      volumeName: z.string(),
      stopContainers: z.array(z.string()),
      sha256: z.string(),
      downloadUrl: z.string().nullable(),
    }),
    result: z.object({}),
  },
  'volume.remove': { role: 'runtime', payload: z.object({ volumeName: z.string() }), result: z.object({}) },
} as const;
export type TaskKind = keyof typeof TASKS;
export type TaskPayload<K extends TaskKind> = z.infer<(typeof TASKS)[K]['payload']>;
export type TaskResult<K extends TaskKind> = z.infer<(typeof TASKS)[K]['result']>;
export type LeasedTask = {
  [K in TaskKind]: { id: string; kind: K; attempt: number; payload: TaskPayload<K> };
}[TaskKind];

export const TaskProgress = z.object({
  phase: z.enum(['CLONING', 'DETECTING', 'BUILDING', 'PUSHING', 'STARTING', 'HEALTH_CHECKING']).optional(),
  /** Sent as soon as it is known, so a failed build still says which commit it tried. */
  commit: z.object({ sha: z.string().max(64), message: z.string().max(500), author: z.string().max(200) }).optional(),
  logs: z
    .array(
      z.object({
        ts: z.iso.datetime(),
        stream: z.enum(['stdout', 'stderr', 'system']),
        message: z.string().max(16384),
      }),
    )
    .max(1000)
    .default([]),
});
export const TaskOutcome = z.discriminatedUnion('status', [
  z.object({ status: z.literal('succeeded'), result: z.unknown() }),
  z.object({ status: z.literal('failed'), error: z.string().max(4000), retryable: z.boolean() }),
  z.object({ status: z.literal('cancelled') }),
]);
export const RuntimeLogs = z.object({
  entries: z
    .array(
      z.object({
        containerId: z.uuid(),
        ts: z.iso.datetime(),
        stream: z.enum(['stdout', 'stderr']),
        message: z.string().max(16384),
      }),
    )
    .max(2000),
});
