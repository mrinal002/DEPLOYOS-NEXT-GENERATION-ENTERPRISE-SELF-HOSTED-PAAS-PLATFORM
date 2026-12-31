export const PERMISSIONS = [
  'org.read',
  'org.manage',
  'member.manage',
  'role.manage',
  'billing.read',
  'billing.manage',
  'audit.read',
  'project.read',
  'project.write',
  'project.delete',
  'service.read',
  'service.write',
  'service.delete',
  'service.operate',
  'deployment.create',
  'variable.read',
  'variable.write',
  'variable.reveal',
  'domain.manage',
  'database.manage',
  'database.credentials',
  'volume.manage',
  'repository.manage',
  'alert.manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const viewer: Permission[] = ['org.read', 'project.read', 'service.read', 'variable.read'];
const developer: Permission[] = [
  ...viewer,
  'project.write',
  'service.write',
  'service.operate',
  'deployment.create',
  'variable.write',
  'variable.reveal',
  'domain.manage',
  'database.manage',
  'database.credentials',
  'volume.manage',
  'repository.manage',
  'alert.manage',
];
export const SYSTEM_ROLES: Record<'Owner' | 'Admin' | 'Developer' | 'Viewer', readonly Permission[]> = {
  Owner: PERMISSIONS,
  Admin: PERMISSIONS.filter((p) => p !== 'billing.manage' && p !== 'org.manage'),
  Developer: developer,
  Viewer: viewer,
};

/** What a platform administrator may do. The super administrator has all of these and alone manages administrators. */
export const ADMIN_PERMISSIONS = {
  'users.read': 'See users',
  'users.manage': 'Create, edit, suspend and delete users, and reset sign-ins',
  'tenants.read': 'See organizations, projects, repositories, domains, databases and storage',
  'tenants.manage': 'Suspend organizations, change limits, delete projects and databases, disconnect GitHub',
  'deployments.read': 'See deployments and containers',
  'deployments.manage': 'Cancel deployments and stop services',
  'logs.read': 'Read build and runtime logs. Each look is recorded',
  'infrastructure.read': 'See servers, workers and platform health',
  'infrastructure.manage': 'Add, drain and remove servers',
  'billing.read': 'See plans, subscriptions, invoices and usage',
  'billing.manage': 'Edit plans and assign them',
  'audit.read': 'Read the platform audit log',
  'settings.manage': 'Change platform settings and send announcements',
} as const;
export type AdminPermission = keyof typeof ADMIN_PERMISSIONS;
export const ADMIN_PERMISSION_KEYS = Object.keys(ADMIN_PERMISSIONS) as AdminPermission[];
