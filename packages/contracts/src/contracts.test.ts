import { describe, expect, it } from 'vitest';
import {
  AttachVolume,
  BranchName,
  BuildOverrides,
  DEPLOYMENT_STATES,
  Hostname,
  RepoPath,
  SYSTEM_ROLES,
  TRANSITIONS,
  assertTransition,
  canTransition,
  isInProgress,
} from './index';

describe('deployment state machine', () => {
  it('allows the normal path', () => {
    const path = [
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
      'STOPPED',
    ] as const;
    path.slice(1).forEach((to, i) => expect(() => assertTransition(path[i]!, to)).not.toThrow());
  });
  it('cannot skip the health check or leave a terminal state', () => {
    expect(canTransition('STARTING', 'ACTIVE')).toBe(false);
    expect(canTransition('BUILDING', 'ACTIVE')).toBe(false);
    expect(TRANSITIONS.FAILED).toEqual([]);
    expect(TRANSITIONS.CANCELLED).toEqual([]);
  });
  it('lets every in-progress state fail and be cancelled', () => {
    for (const s of DEPLOYMENT_STATES.filter(isInProgress)) {
      expect(canTransition(s, 'FAILED')).toBe(true);
      expect(canTransition(s, 'CANCELLED')).toBe(true);
    }
  });
});
describe('input validation', () => {
  it.each(['../x', '/etc', 'a/../../b', 'a b', 'a\nRUN x', '$(x)'])('rejects repo path %j', (p) =>
    expect(RepoPath.safeParse(p).success).toBe(false),
  );
  it.each(['', 'apps/web', '.docker/Dockerfile'])('accepts repo path %j', (p) =>
    expect(RepoPath.safeParse(p).success).toBe(true),
  );
  it.each(['--upload-pack=x', 'a..b', 'a b', 'x~1', ''])('rejects branch %j', (b) =>
    expect(BranchName.safeParse(b).success).toBe(false),
  );
  it.each(['main', 'feature/x-1', 'release/1.2'])('accepts branch %j', (b) =>
    expect(BranchName.safeParse(b).success).toBe(true),
  );
  it.each(['localhost', '10.0.0.1', 'a.b`)||Host(`x', '*.example.com', '-a.com'])('rejects hostname %j', (h) =>
    expect(Hostname.safeParse(h).success).toBe(false),
  );
  it('rejects multi-line commands and unknown keys', () => {
    expect(BuildOverrides.safeParse({ buildCommand: 'a\nRUN b' }).success).toBe(false);
    expect(BuildOverrides.safeParse({ evil: 1 }).success).toBe(false);
  });
  it('rejects system mount paths', () => {
    const serviceId = '7f1c1b1e-2f3a-4b5c-8d6e-9f0a1b2c3d4e';
    expect(AttachVolume.safeParse({ serviceId, mountPath: '/etc/x' }).success).toBe(false);
    expect(AttachVolume.safeParse({ serviceId, mountPath: '/data' }).success).toBe(true);
  });
});
it('viewer cannot write or reveal', () => {
  expect(SYSTEM_ROLES.Viewer.some((p) => /write|manage|delete|reveal|credentials|create|operate/.test(p))).toBe(false);
});
