export type PlanLimits = {
  members: number;
  projects: number;
  servicesPerProject: number;
  databases: number;
  deploymentsPerMonth: number;
  buildMinutesPerMonth: number;
  maxCpu: number;
  maxMemoryMb: number;
  storageMb: number;
  concurrentBuilds: number;
};
export type PlanId = 'free' | 'pro' | 'enterprise';
/** Prices are null until the operator connects a billing provider; nothing is charged by the platform itself. */
export const PLANS: Record<PlanId, { name: string; limits: PlanLimits }> = {
  free: {
    name: 'Free',
    limits: {
      members: 3,
      projects: 3,
      servicesPerProject: 5,
      databases: 2,
      deploymentsPerMonth: 200,
      buildMinutesPerMonth: 500,
      maxCpu: 1,
      maxMemoryMb: 1024,
      storageMb: 5120,
      concurrentBuilds: 1,
    },
  },
  pro: {
    name: 'Pro',
    limits: {
      members: 25,
      projects: 50,
      servicesPerProject: 25,
      databases: 25,
      deploymentsPerMonth: 5000,
      buildMinutesPerMonth: 10000,
      maxCpu: 4,
      maxMemoryMb: 8192,
      storageMb: 102400,
      concurrentBuilds: 4,
    },
  },
  enterprise: {
    name: 'Enterprise',
    limits: {
      members: 10000,
      projects: 10000,
      servicesPerProject: 1000,
      databases: 10000,
      deploymentsPerMonth: 1000000,
      buildMinutesPerMonth: 1000000,
      maxCpu: 32,
      maxMemoryMb: 131072,
      storageMb: 10485760,
      concurrentBuilds: 50,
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
