import { z } from 'zod';
import { StackReport } from './stack.js';

const command = z
  .string()
  .trim()
  .max(1000)
  .refine((v) => !/[\r\n\0]/.test(v), 'Command must be a single line');
/** A path inside the repository. Rejects absolute paths, traversal, and characters that could alter a Dockerfile. */
export const RepoPath = z
  .string()
  .trim()
  .max(300)
  .regex(/^[A-Za-z0-9._\-/@+]*$/, 'Contains unsupported characters')
  .refine((p) => !p.startsWith('/') && !p.split('/').includes('..'), 'Must be a relative path inside the repository');

export const Builder = z.enum(['auto', 'dockerfile']);
/** User overrides. Everything omitted is filled in by detection. */
export const BuildOverrides = z
  .object({
    builder: Builder.default('auto'),
    dockerfilePath: RepoPath.optional(),
    installCommand: command.optional(),
    buildCommand: command.optional(),
    startCommand: command.optional(),
    outputDirectory: RepoPath.optional(),
    runtimeVersion: z
      .string()
      .regex(/^[0-9]+(\.[0-9]+){0,2}$/)
      .optional(),
    port: z.number().int().min(1).max(65535).optional(),
    /** The app's folder in a workspace. The whole repository is installed, because its packages use each other. */
    workspace: RepoPath.optional(),
  })
  .strict();
export type BuildOverrides = z.infer<typeof BuildOverrides>;

export const HealthCheck = z
  .object({
    path: z
      .string()
      .max(300)
      .regex(/^\/[^\s]*$/)
      .nullable()
      .default(null),
    timeoutSeconds: z.number().int().min(5).max(900).default(120),
  })
  .strict();
export type HealthCheck = z.infer<typeof HealthCheck>;

export const PlanSchema = z.object({
  language: z.string(),
  framework: z.string().nullable(),
  runtimeVersion: z.string().nullable(),
  packageManager: z.string().nullable(),
  installCommand: z.string().nullable(),
  buildCommand: z.string().nullable(),
  startCommand: z.string().nullable(),
  outputDirectory: z.string().nullable(),
  port: z.number().int(),
  portSource: z.enum(['override', 'dockerfile', 'framework', 'default']),
  healthCheckPath: z.string().nullable(),
  requiredVariables: z.array(z.string()),
  dockerfile: z.string().nullable(),
  dockerfilePath: z.string().nullable(),
  recommended: z.object({ cpu: z.number(), memoryMb: z.number().int() }),
});
export type BuildPlan = z.infer<typeof PlanSchema>;
export const DetectionReport = z.object({
  plan: PlanSchema.nullable(),
  evidence: z.array(z.object({ file: z.string(), finding: z.string() })),
  warnings: z.array(z.string()),
  monorepo: z.object({ tool: z.string(), packages: z.array(z.string()) }).nullable(),
  composeServices: z.array(z.object({ name: z.string(), image: z.string().nullable(), build: z.string().nullable() })),
  /** Apps found in subfolders. `rootDirectory` and `dockerfilePath` are the settings that build each one. */
  apps: z
    .array(
      z.object({
        path: z.string(),
        rootDirectory: z.string(),
        dockerfilePath: z.string().nullable(),
        language: z.string(),
        framework: z.string().nullable(),
      }),
    )
    .default([]),
  /** Everything in the repository's Compose files, when they describe more than one service. */
  stack: StackReport.nullish(),
});
export type DetectionReport = z.infer<typeof DetectionReport>;
