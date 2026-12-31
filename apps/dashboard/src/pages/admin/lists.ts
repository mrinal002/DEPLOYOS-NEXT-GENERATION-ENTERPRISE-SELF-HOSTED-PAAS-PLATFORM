import type { AdminPermission } from '@deployos/contracts';
import { del, post } from '@/lib/api';
import { ago, bytes, date, engine, label, many, mb, sha } from '@/lib/format';
export type Column = {
  name: string;
  text?: (r: any) => string | number | null | undefined;
  sub?: (r: any) => string | null | undefined;
  to?: (r: any) => string | null;
  state?: (r: any) => string;
};
type Action = {
  name: string;
  need: AdminPermission;
  show?: (r: any) => boolean;
  title: (r: any) => string;
  text: string;
  /** What has to be typed first, for things that cannot be undone. */
  confirm?: (r: any) => string;
  run: (r: any) => Promise<unknown>;
  done: string;
};
export type List = {
  title: string;
  path: string;
  search?: string;
  filters?: [string, string][];
  empty: string;
  columns: Column[];
  actions?: Action[];
  total?: (page: any) => string;
};
const org = (get: (r: any) => any): Column => ({
  name: 'Organization',
  text: (r) => get(r)?.name,
  to: (r) => `/admin/organizations/${get(r)?.id}`,
});
const service = (get: (r: any) => any): Column => ({
  name: 'Service',
  text: (r) => get(r)?.name,
  sub: (r) => get(r)?.project.name,
});
const created: Column = { name: 'Created', text: (r) => ago(r.createdAt) };
const running = (s: string) => !['ACTIVE', 'FAILED', 'CANCELLED', 'STOPPED'].includes(s);
/** The administrator pages that are one table over one endpoint. */
export const LISTS: Record<string, List> = {
  organizations: {
    title: 'Organizations',
    path: '/admin/organizations',
    search: 'Name or owner email',
    filters: [['SUSPENDED', 'Suspended']],
    empty: 'No organizations match.',
    columns: [
      { name: 'Name', text: (r) => r.name, to: (r) => `/admin/organizations/${r.id}` },
      { name: 'Owner', text: (r) => r.owner?.email ?? 'None', to: (r) => r.owner && `/admin/users/${r.owner.id}` },
      { name: 'Plan', text: (r) => label(r.planId) },
      { name: 'Members', text: (r) => r.members },
      { name: 'Projects', text: (r) => r.projects },
      { name: 'Status', state: (r) => (r.suspendedAt ? 'SUSPENDED' : 'ENABLED') },
    ],
  },
  projects: {
    title: 'Projects',
    path: '/admin/projects',
    search: 'Project or organization',
    empty: 'No projects match.',
    columns: [
      { name: 'Project', text: (r) => r.name, sub: (r) => r.organization.owner?.email },
      org((r) => r.organization),
      { name: 'Services live', text: (r) => `${r.live} of ${r.services}` },
      { name: 'Databases', text: (r) => r.databases },
      created,
    ],
    actions: [
      {
        name: 'Delete',
        need: 'tenants.manage',
        title: (r) => `Delete ${r.name}?`,
        text: 'Its apps go offline. Its databases, volumes, domains and variables are deleted for good. This cannot be undone.',
        confirm: (r) => r.name,
        run: (r) => post(`/admin/projects/${r.id}/delete`, { confirm: r.name, deleteData: true }),
        done: 'Project deleted',
      },
    ],
  },
  'github-connections': {
    title: 'GitHub Connections',
    path: '/admin/github-connections',
    search: 'GitHub account or organization',
    empty: 'Nobody has connected GitHub yet.',
    columns: [
      { name: 'GitHub account', text: (r) => r.accountLogin },
      org((r) => r.organization),
      {
        name: 'Connected by',
        text: (r) => r.connectedBy?.email ?? 'Unknown',
        sub: (r) => r.connectedBy && `as ${r.connectedBy.login}`,
        to: (r) => r.connectedBy && `/admin/users/${r.connectedBy.id}`,
      },
      { name: 'Repositories', text: (r) => r.repositories },
      { name: 'Status', state: (r) => r.status },
    ],
    actions: [
      {
        name: 'Disconnect',
        need: 'tenants.manage',
        title: (r) => `Disconnect ${r.accountLogin}?`,
        text: 'Services from private repositories stop deploying until someone connects again. Running apps are not affected.',
        run: (r) => del(`/admin/github-connections/${r.id}`),
        done: 'Disconnected',
      },
    ],
  },
  repositories: {
    title: 'Repositories',
    path: '/admin/repositories',
    search: 'Repository or organization',
    empty: 'No repositories match.',
    columns: [
      { name: 'Repository', text: (r) => r.fullName, sub: (r) => (r.isPrivate ? 'Private' : 'Public') },
      org((r) => r.organization),
      { name: 'Used by', text: (r) => r.services.map((s: any) => s.name).join(', ') || 'Nothing' },
      { name: 'Webhook', state: (r) => (r.webhookEnabled ? 'ENABLED' : 'DISABLED') },
      created,
    ],
  },
  deployments: {
    title: 'Deployments',
    path: '/admin/deployments',
    search: 'Service, repository or commit',
    filters: [
      ['RUNNING', 'In progress'],
      ['ACTIVE', 'Live'],
      ['FAILED', 'Failed'],
      ['CANCELLED', 'Cancelled'],
    ],
    empty: 'No deployments match.',
    columns: [
      { name: 'Status', state: (r) => r.state },
      service((r) => r.service),
      org((r) => r.service.project.organization),
      {
        name: 'Version',
        text: (r) => `#${r.number} ${r.failureReason || r.commitMessage || ''}`,
        sub: (r) => `${r.branch} ${sha(r.commitSha)}, ${label(r.trigger).toLowerCase()}`,
      },
      { name: 'Started', text: (r) => ago(r.createdAt) },
    ],
    actions: [
      {
        name: 'Cancel',
        need: 'deployments.manage',
        show: (r) => running(r.state),
        title: (r) => `Cancel deployment #${r.number}?`,
        text: 'The version that is live now keeps running.',
        run: (r) => post(`/admin/deployments/${r.id}/cancel`),
        done: 'Cancelled',
      },
      {
        name: 'Stop app',
        need: 'deployments.manage',
        show: (r) => r.state === 'ACTIVE',
        title: (r) => `Stop ${r.service.name}?`,
        text: 'The app goes offline in every environment until its owner starts it again.',
        run: (r) => post(`/admin/services/${r.service.id}/stop`),
        done: 'Stopping',
      },
    ],
  },
  builds: {
    title: 'Builds',
    path: '/admin/builds',
    filters: [
      ['QUEUED', 'Waiting'],
      ['RUNNING', 'Running'],
      ['FAILED', 'Failed'],
    ],
    empty: 'No builds match.',
    columns: [
      { name: 'Status', state: (r) => r.status },
      service((r) => r.deployment?.service),
      org((r) => r.deployment?.service.project.organization),
      { name: 'Worker', text: (r) => r.server?.name ?? 'Waiting for one' },
      { name: 'Result', text: (r) => r.error ?? '' },
      { name: 'Started', text: (r) => ago(r.startedAt ?? r.createdAt) },
    ],
  },
  containers: {
    title: 'Containers',
    path: '/admin/containers',
    search: 'Container or service',
    filters: [
      ['RUNNING', 'Running'],
      ['CRASHED', 'Crashed'],
      ['STOPPED', 'Stopped'],
    ],
    empty: 'No containers match.',
    columns: [
      { name: 'Status', state: (r) => r.status },
      { name: 'Container', text: (r) => r.name, sub: (r) => r.lastError },
      service((r) => r.deployment.service),
      org((r) => r.deployment.service.project.organization),
      { name: 'Server', text: (r) => r.server.name },
      { name: 'CPU', text: (r) => (r.cpuPercent === null ? '–' : `${r.cpuPercent.toFixed(1)}%`) },
      { name: 'Memory', text: (r) => (r.memoryMb === null ? '–' : mb(r.memoryMb)) },
      { name: 'Restarts', text: (r) => r.restartCount },
    ],
  },
  domains: {
    title: 'Domains',
    path: '/admin/domains',
    search: 'Domain',
    filters: [
      ['CUSTOM', 'Added by users'],
      ['UNVERIFIED', 'Not verified'],
    ],
    empty: 'No domains match.',
    columns: [
      { name: 'Domain', text: (r) => r.hostname, sub: (r) => r.lastError },
      service((r) => r.service),
      org((r) => r.service.project.organization),
      { name: 'DNS', state: (r) => (r.verifiedAt ? 'VERIFIED' : 'UNVERIFIED') },
      {
        name: 'Certificate',
        text: (r) =>
          r.certificate
            ? r.certificate.status === 'ISSUED'
              ? `Valid until ${date(r.certificate.notAfter)}`
              : (r.certificate.lastError ?? label(r.certificate.status))
            : 'None recorded',
      },
    ],
  },
  databases: {
    title: 'Databases',
    path: '/admin/databases',
    search: 'Name',
    filters: [
      ['RUNNING', 'Running'],
      ['STOPPED', 'Stopped'],
      ['FAILED', 'Failed'],
    ],
    empty: 'No databases match.',
    columns: [
      { name: 'Status', state: (r) => r.status },
      { name: 'Name', text: (r) => r.name, sub: (r) => `${engine(r.engine)} ${r.version}` },
      { name: 'Project', text: (r) => r.project.name },
      org((r) => r.project.organization),
      { name: 'Server', text: (r) => r.server.name },
      { name: 'Reserved', text: (r) => `${r.cpu} CPU, ${mb(r.memoryMb)}` },
      { name: 'Backups', text: (r) => r._count.backups },
    ],
    actions: [
      {
        name: 'Delete',
        need: 'tenants.manage',
        title: (r) => `Delete ${r.name}?`,
        text: 'All data in this database is deleted. This cannot be undone.',
        confirm: (r) => r.name,
        run: (r) => post(`/admin/databases/${r.id}/delete`, { confirm: r.name }),
        done: 'Deleting the database',
      },
    ],
  },
  storage: {
    title: 'Storage',
    path: '/admin/storage',
    search: 'Volume',
    empty: 'No volumes match.',
    total: (p) =>
      `${many(p.totals.volumes, 'volume')}, ${mb(p.totals.volumeMb)} reserved. ${many(p.totals.backups, 'backup')}, ${bytes(p.totals.backupBytes)}.`,
    columns: [
      { name: 'Volume', text: (r) => r.name },
      { name: 'Reserved', text: (r) => mb(r.sizeMb) },
      { name: 'Attached to', text: (r) => (r.service ? `${r.service.name} at ${r.mountPath}` : 'Nothing') },
      { name: 'Project', text: (r) => r.project.name },
      org((r) => r.project.organization),
      { name: 'Server', text: (r) => r.server.name },
      { name: 'Backups', text: (r) => r._count.backups },
    ],
    actions: [
      {
        name: 'Delete',
        need: 'tenants.manage',
        show: (r) => !r.service,
        title: (r) => `Delete ${r.name}?`,
        text: 'All files in this volume are deleted. This cannot be undone.',
        confirm: (r) => r.name,
        run: (r) => post(`/admin/volumes/${r.id}/delete`, { confirm: r.name }),
        done: 'Deleting the volume',
      },
    ],
  },
  audit: {
    title: 'Audit Logs',
    path: '/admin/audit',
    search: 'Action, person or target ID',
    filters: [
      ['ADMIN', 'Administrator actions'],
      ['SIGN_IN', 'Sign-ins'],
    ],
    empty: 'Nothing matches.',
    columns: [
      { name: 'When', text: (r) => date(r.createdAt) },
      { name: 'Action', text: (r) => r.action },
      { name: 'By', text: (r) => r.actorEmail ?? r.metadata?.email ?? 'System', sub: (r) => r.ip },
      { name: 'On', text: (r) => label(r.targetType.replace(/[A-Z]/g, ' $&')), sub: (r) => r.targetId },
      {
        name: 'Details',
        text: (r) => (Object.keys(r.metadata ?? {}).length ? JSON.stringify(r.metadata).slice(0, 160) : ''),
      },
    ],
  },
};
