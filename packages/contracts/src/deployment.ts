export const DEPLOYMENT_STATES = [
  'QUEUED',
  'PREPARING',
  'CLONING',
  'DETECTING',
  'BUILDING',
  'PUSHING',
  'SCHEDULING',
  'STARTING',
  'HEALTH_CHECKING',
  'ACTIVE',
  'FAILED',
  'CANCELLED',
  'STOPPED',
  'ROLLING_BACK',
] as const;
export type DeploymentState = (typeof DEPLOYMENT_STATES)[number];

const end = ['FAILED', 'CANCELLED'] as const;
/** The only legal transitions. Retried builds return to QUEUED; image reuse skips from PREPARING to SCHEDULING. */
export const TRANSITIONS: Record<DeploymentState, readonly DeploymentState[]> = {
  QUEUED: ['PREPARING', 'ROLLING_BACK', ...end],
  PREPARING: ['CLONING', 'SCHEDULING', 'QUEUED', ...end],
  CLONING: ['DETECTING', 'QUEUED', ...end],
  DETECTING: ['BUILDING', 'QUEUED', ...end],
  BUILDING: ['PUSHING', 'SCHEDULING', 'QUEUED', ...end],
  PUSHING: ['SCHEDULING', 'QUEUED', ...end],
  SCHEDULING: ['STARTING', ...end],
  STARTING: ['HEALTH_CHECKING', ...end],
  HEALTH_CHECKING: ['ACTIVE', 'STARTING', ...end],
  ROLLING_BACK: ['SCHEDULING', ...end],
  ACTIVE: ['STOPPED'],
  STOPPED: ['ACTIVE'],
  FAILED: [],
  CANCELLED: [],
};
export const canTransition = (from: DeploymentState, to: DeploymentState) => TRANSITIONS[from].includes(to);
export class InvalidTransitionError extends Error {
  constructor(from: DeploymentState, to: DeploymentState) {
    super(`Invalid deployment transition ${from} -> ${to}`);
  }
}
export function assertTransition(from: DeploymentState, to: DeploymentState) {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}
export const IN_PROGRESS_STATES = DEPLOYMENT_STATES.filter(
  (s) => !['ACTIVE', 'FAILED', 'CANCELLED', 'STOPPED'].includes(s),
);
export const isInProgress = (s: string) => (IN_PROGRESS_STATES as string[]).includes(s);
