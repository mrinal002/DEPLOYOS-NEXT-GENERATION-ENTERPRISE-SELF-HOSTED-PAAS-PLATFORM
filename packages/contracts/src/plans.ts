import { z } from 'zod';

/** Every limit an administrator can set, on a plan, an organization or a user. */
export const LIMITS = {
  organizations: 'Organizations',
  members: 'Members per organization',
  projects: 'Projects',
  services: 'Services',
  servicesPerProject: 'Services per project',
  databases: 'Databases',
  containers: 'Containers',
  deploymentsPerMonth: 'Deployments per month',
  buildMinutesPerMonth: 'Build minutes per month',
  concurrentBuilds: 'Concurrent builds',
  buildSeconds: 'Build duration in seconds',
  deploySeconds: 'Deployment duration in seconds',
  maxCpu: 'CPU per container',
  maxMemoryMb: 'Memory per container in MB',
  totalCpu: 'CPU in total',
  totalMemoryMb: 'Memory in total in MB',
  storageMb: 'Storage in MB',
  bandwidthMbPerMonth: 'Bandwidth per month in MB',
} as const;
export type LimitKey = keyof typeof LIMITS;
export type PlanLimits = Record<LimitKey, number>;
const limit = z.number().min(0).max(1e12);
export const LimitsInput = z.strictObject(
  Object.fromEntries(Object.keys(LIMITS).map((k) => [k, limit])) as Record<LimitKey, typeof limit>,
);
/** A missing key keeps the plan's value. */
export const LimitOverrides = LimitsInput.partial();

/** The plans a new installation starts with. After that the database is the source, and administrators edit it. */
export const DEFAULT_PLANS: Record<'free' | 'pro' | 'enterprise', { name: string; limits: PlanLimits }> = {
  free: {
    name: 'Free',
    limits: {
      organizations: 3,
      members: 3,
      projects: 3,
      services: 15,
      servicesPerProject: 5,
      databases: 2,
      containers: 10,
      deploymentsPerMonth: 200,
      buildMinutesPerMonth: 500,
      concurrentBuilds: 1,
      buildSeconds: 900,
      deploySeconds: 3600,
      maxCpu: 1,
      maxMemoryMb: 1024,
      totalCpu: 4,
      totalMemoryMb: 4096,
      storageMb: 5120,
      bandwidthMbPerMonth: 102400,
    },
  },
  pro: {
    name: 'Pro',
    limits: {
      organizations: 10,
      members: 25,
      projects: 50,
      services: 250,
      servicesPerProject: 25,
      databases: 25,
      containers: 100,
      deploymentsPerMonth: 5000,
      buildMinutesPerMonth: 10000,
      concurrentBuilds: 4,
      buildSeconds: 1800,
      deploySeconds: 7200,
      maxCpu: 4,
      maxMemoryMb: 8192,
      totalCpu: 32,
      totalMemoryMb: 65536,
      storageMb: 102400,
      bandwidthMbPerMonth: 1048576,
    },
  },
  enterprise: {
    name: 'Enterprise',
    limits: {
      organizations: 1000,
      members: 10000,
      projects: 10000,
      services: 100000,
      servicesPerProject: 1000,
      databases: 10000,
      containers: 100000,
      deploymentsPerMonth: 1000000,
      buildMinutesPerMonth: 1000000,
      concurrentBuilds: 50,
      buildSeconds: 7200,
      deploySeconds: 21600,
      maxCpu: 32,
      maxMemoryMb: 131072,
      totalCpu: 100000,
      totalMemoryMb: 1000000000,
      storageMb: 10485760,
      bandwidthMbPerMonth: 1000000000,
    },
  },
};
export const USAGE_METRICS = [
  'cpu_seconds',
  'memory_mb_hours',
  'build_seconds',
  'deployments',
  'network_egress_bytes',
  'storage_mb_hours',
] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];
