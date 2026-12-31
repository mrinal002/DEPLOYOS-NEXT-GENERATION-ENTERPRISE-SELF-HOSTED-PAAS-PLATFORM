import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
const src = join(import.meta.dirname, '../../apps/api/src');
/** Which module may write to each table. The scheduler only deletes expired rows. */
const OWNER: Record<string, string[]> = {
  user: ['identity'],
  session: ['identity'],
  authToken: ['identity'],
  apiToken: ['identity', 'core'],
  organization: ['organizations'],
  role: ['organizations'],
  organizationMember: ['organizations'],
  invitation: ['organizations'],
  project: ['projects'],
  environment: ['projects'],
  service: ['projects'],
  githubAccount: ['repositories'],
  repositoryConnection: ['repositories'],
  repository: ['repositories'],
  webhookDelivery: ['repositories'],
  repositoryAnalysis: ['repositories'],
  serviceTarget: ['deployments'],
  deployment: ['deployments'],
  deploymentEvent: ['deployments'],
  build: ['deployments'],
  container: ['deployments', 'infrastructure'],
  server: ['infrastructure'],
  serverToken: ['infrastructure'],
  agentTask: ['infrastructure'],
  domain: ['networking', 'projects'],
  certificate: ['networking'],
  variable: ['variables'],
  variableVersion: ['variables'],
  databaseInstance: ['data', 'infrastructure'],
  volume: ['data', 'projects'],
  backup: ['data'],
  logEntry: ['observability'],
  serverMetric: ['infrastructure'],
  containerMetric: ['infrastructure'],
  alertRule: ['observability'],
  notification: ['notifications'],
  notificationChannel: ['notifications'],
  notificationPreference: ['notifications'],
  plan: ['billing'],
  resourceQuota: ['billing'],
  platformSetting: ['core'],
  subscription: ['billing'],
  usageRecord: ['billing'],
  invoice: ['billing'],
  auditLog: ['core'],
  deadLetterEvent: ['scheduler'],
};
it('only the owning module writes to a table', () => {
  const bad: string[] = [];
  for (const dir of readdirSync(src, { withFileTypes: true }).filter((d) => d.isDirectory()))
    for (const f of readdirSync(join(src, dir.name)).filter((n) => n.endsWith('.ts') && !n.includes('.test.'))) {
      for (const [, model, op] of readFileSync(join(src, dir.name, f), 'utf8').matchAll(
        /(?:db|tx)\.(\w+)\.(create\w*|update\w*|upsert|delete\w*)\(/g,
      )) {
        if (dir.name === 'scheduler' && op === 'deleteMany') continue;
        if (!OWNER[model!]?.includes(dir.name)) bad.push(`${dir.name}/${f}: ${model}.${op}`);
      }
    }
  expect(bad).toEqual([]);
});
