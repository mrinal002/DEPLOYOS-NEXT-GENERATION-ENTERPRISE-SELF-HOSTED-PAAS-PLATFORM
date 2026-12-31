import { z } from 'zod';
import { BuildOverrides, HealthCheck, RepoPath } from './config.js';
import { NOTIFIABLE } from './events.js';
import { ADMIN_PERMISSION_KEYS, PERMISSIONS } from './permissions.js';
import { LimitOverrides, LimitsInput } from './plans.js';

const name = z.string().trim().min(1).max(80);
const email = z
  .email()
  .max(254)
  .transform((v) => v.toLowerCase());
const password = z.string().min(12, 'Use at least 12 characters').max(200);
const id = z.uuid();
export const BranchName = z
  .string()
  .min(1)
  .max(250)
  .regex(/^(?!-)(?!.*\.\.)(?!.*[\x00-\x20~^:?*[\\])[^\s]+$/, 'Invalid branch name');
export const VariableKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, 'Use letters, digits and underscores');
export const Hostname = z
  .string()
  .toLowerCase()
  .max(253)
  .regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'Enter a valid domain name');

export const Register = z.object({ email, password, name });
export const Login = z.object({ email, password: z.string().min(1).max(200) });
export const Setup = Register.extend({ setupToken: z.string().min(1), organizationName: name });
export const EmailOnly = z.object({ email });
export const TokenOnly = z.object({ token: z.string().min(10).max(200) });
export const ResetPassword = TokenOnly.extend({ password });
export const CreateApiToken = z.object({
  name,
  organizationId: id,
  expiresInDays: z.number().int().min(1).max(365).default(90),
});

export const UpdateProfile = z.object({ name });
export const ChangePassword = z.object({ currentPassword: z.string().max(200).default(''), password });
export const NotificationPreferences = z.object({
  preferences: z
    .array(
      z.object({
        event: z.enum(Object.keys(NOTIFIABLE) as [keyof typeof NOTIFIABLE]),
        inApp: z.boolean(),
        email: z.boolean(),
      }),
    )
    .max(50),
});

export const CreateOrganization = z.object({ name });
export const InviteMember = z.object({ email, roleId: id });
export const ChangeRole = z.object({ roleId: id });
export const RoleInput = z.object({ name, permissions: z.array(z.enum(PERMISSIONS)).min(1) });

export const CreateProject = z.object({ organizationId: id, name, description: z.string().max(500).default('') });
export const UpdateProject = z.object({ name, description: z.string().max(500) }).partial();
export const CreateEnvironment = z.object({ name });

export const Strategy = z.enum(['RECREATE', 'ROLLING', 'BLUE_GREEN']);
export const CreateService = z.object({
  projectId: id,
  name,
  repositoryUrl: z.string().max(500),
  repositoryId: id.optional(),
  branch: BranchName.default('main'),
  rootDirectory: RepoPath.default(''),
  build: BuildOverrides.default({ builder: 'auto' }),
  healthCheck: HealthCheck.default({ path: null, timeoutSeconds: 120 }),
  strategy: Strategy.default('BLUE_GREEN'),
  replicas: z.number().int().min(1).max(10).default(1),
  cpu: z.number().min(0.1).max(32).default(0.5),
  memoryMb: z.number().int().min(64).max(131072).default(512),
  autoDeploy: z.boolean().default(true),
  previews: z.boolean().default(false),
  isPublic: z.boolean().default(true),
  autoRollback: z.boolean().default(false),
});
export const UpdateService = z
  .object({
    name,
    branch: BranchName,
    rootDirectory: RepoPath,
    build: BuildOverrides,
    healthCheck: HealthCheck,
    strategy: Strategy,
    replicas: z.number().int().min(1).max(10),
    cpu: z.number().min(0.1).max(32),
    memoryMb: z.number().int().min(64).max(131072),
    autoDeploy: z.boolean(),
    previews: z.boolean(),
    isPublic: z.boolean(),
    autoRollback: z.boolean(),
  })
  .partial();

export const AnalyzeRepository = z.object({
  organizationId: id,
  repositoryUrl: z.string().max(500),
  repositoryId: id.optional(),
  branch: BranchName.optional(),
  rootDirectory: RepoPath.default(''),
  build: BuildOverrides.default({ builder: 'auto' }),
});
export const CreateStack = z.object({
  organizationId: id,
  analysisId: id,
  name,
  repositoryId: id.optional(),
  branch: BranchName,
  /** Values for the variables in the analysis. A variable that is left out keeps its suggested or generated value. */
  variables: z.record(VariableKey, z.string().max(65536)).default({}),
  /** The user agreed to everything in the analysis's `confirm`. */
  accepted: z.boolean().default(false),
  /** Leaves services out, or changes what they may use. */
  services: z
    .array(
      z.object({
        name: z.string().max(200),
        include: z.boolean().default(true),
        /** Runs this published image instead of building the service, for example when a build needs too much memory. */
        image: z.string().trim().max(300).optional(),
        /** Whether it gets an address on the internet. */
        isPublic: z.boolean().optional(),
        cpu: z.number().min(0.1).max(32),
        memoryMb: z.number().int().min(64).max(131072),
      }),
    )
    .max(50)
    .default([]),
});
export const ConnectRepository = z.object({
  organizationId: id,
  connectionId: id,
  fullName: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
});

export const CreateDeployment = z.object({
  serviceId: id,
  environmentId: id.optional(),
  branch: BranchName.optional(),
  commitSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
});
export const TargetQuery = z.object({ environmentId: id.optional() });

export const VariableInput = z.object({
  key: VariableKey,
  value: z.string().max(65536),
  isSecret: z.boolean().default(true),
});
export const SetVariables = z.object({
  serviceId: id.nullish(),
  environmentId: id.nullish(),
  variables: z.array(VariableInput).min(1).max(500),
});
export const ImportVariables = z.object({
  serviceId: id.nullish(),
  environmentId: id.nullish(),
  dotenv: z.string().max(262144),
  isSecret: z.boolean().default(true),
});

export const CreateDomain = z.object({ serviceId: id, environmentId: id.optional(), hostname: Hostname });
export const DatabaseEngine = z.enum(['postgres', 'mysql', 'redis']);
export const CreateDatabase = z.object({
  projectId: id,
  environmentId: id.optional(),
  name,
  engine: DatabaseEngine,
  memoryMb: z.number().int().min(128).max(131072).default(512),
  cpu: z.number().min(0.1).max(32).default(0.5),
});
export const CreateVolume = z.object({
  projectId: id,
  environmentId: id.optional(),
  name,
  sizeMb: z.number().int().min(100).max(10485760).default(1024),
});
export const AttachVolume = z.object({
  serviceId: id,
  mountPath: z
    .string()
    .max(200)
    .regex(/^\/[A-Za-z0-9._\-/]+$/)
    .refine(
      (p) => !p.split('/').includes('..') && !/^\/(proc|sys|dev|etc|bin|sbin|lib|lib64|usr|boot)(\/|$)/.test(p),
      'This path cannot be mounted',
    ),
});
export const ConfirmName = z.object({ confirm: z.string() });
/** `deleteData` also deletes the project's databases and volumes for good. Without it a project that has any is kept. */
export const DeleteProject = z.object({ confirm: z.string(), deleteData: z.boolean().default(false) });
export const CreateServerToken = z.object({ name, roles: z.array(z.enum(['build', 'runtime'])).min(1) });
export const ServerState = z.object({ draining: z.boolean() });
export const AlertRuleInput = z.object({
  serviceId: id,
  metric: z.enum(['cpu_percent', 'memory_percent']),
  threshold: z.number().min(1).max(100),
  minutes: z.number().int().min(1).max(60).default(5),
});
export const ChannelInput = z.object({
  kind: z.enum(['WEBHOOK', 'EMAIL']),
  target: z.string().max(500),
  events: z.array(z.string().max(60)).min(1).max(30),
});

export const Page = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(100).optional(),
});
export const DeploymentQuery = Page.extend({
  organizationId: id,
  projectId: id.optional(),
  serviceId: id.optional(),
  environmentId: id.optional(),
  state: z.string().max(20).optional(),
});
export const LogQuery = z.object({
  kind: z.enum(['BUILD', 'DEPLOY', 'RUNTIME']).optional(),
  search: z.string().max(200).optional(),
  environmentId: id.optional(),
  stream: z.enum(['stdout', 'stderr', 'system']).optional(),
  since: z.iso.datetime().optional(),
  until: z.iso.datetime().optional(),
  after: z.string().regex(/^\d+$/).optional(),
  before: z.string().regex(/^\d+$/).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(300),
});
export const MetricQuery = z.object({
  minutes: z.coerce.number().int().min(5).max(10080).default(60),
  environmentId: id.optional(),
});

export const AdminList = Page.extend({
  q: z.string().trim().max(200).optional(),
  status: z.string().max(30).optional(),
  userId: id.optional(),
  organizationId: id.optional(),
});
export const AdminLogs = z.object({
  organizationId: id.optional(),
  serviceId: id.optional(),
  deploymentId: id.optional(),
  kind: z.enum(['BUILD', 'DEPLOY', 'RUNTIME']).optional(),
  q: z.string().max(200).optional(),
  before: z.string().regex(/^\d+$/).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
const adminPermissions = z.array(z.enum(ADMIN_PERMISSION_KEYS as [(typeof ADMIN_PERMISSION_KEYS)[number]]));
export const AdminCreateUser = z.object({ email, name, planId: z.string().max(40).optional() });
export const AdminUpdateUser = z.object({ email, name }).partial();
export const AdminSuspend = z.object({
  reason: z.string().trim().min(1, 'Give a reason').max(500),
  stopApps: z.boolean().default(false),
});
export const AdminDeleteUser = z.object({ confirm: z.string(), deleteProjects: z.boolean().default(false) });
export const AdminGrant = z.object({ permissions: adminPermissions.min(1) });
export const AdminTransfer = z.object({ userId: id, password: z.string().min(1).max(200) });
export const AdminLimits = z.object({ limits: LimitOverrides });
export const AssignPlan = z.object({ planId: z.string().max(40) });
export const PlanInput = z.object({
  name,
  limits: LimitsInput,
  priceCents: z.number().int().min(0).max(100000000).nullable().default(null),
  currency: z.string().length(3).toUpperCase().default('USD'),
  isPublic: z.boolean().default(true),
});
export const CreatePlan = PlanInput.extend({ id: z.string().regex(/^[a-z][a-z0-9-]{1,38}$/, 'Use lowercase letters') });
export const Announcement = z.object({
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(2000),
  email: z.boolean().default(false),
});
export const PlatformSettings = z.object({
  allowRegistration: z.boolean(),
  defaultPlanId: z.string().max(40),
  deploymentsPaused: z.boolean(),
  supportEmail: z.union([z.literal(''), email]),
});

export const ApiErrorBody = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional(), requestId: z.string() }),
});
export type In<T extends z.ZodType> = z.input<T>;
export type Out<T extends z.ZodType> = z.output<T>;
