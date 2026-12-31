import {
  CreateStack,
  interpolate,
  looksSecret,
  variableRef,
  type Out,
  type ServiceStack,
  type StackReport,
  type StackService,
} from '@deployos/contracts';
import { slugify } from '@deployos/security';
import { Controller, HttpCode, Injectable, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { randomBytes, randomUUID } from 'node:crypto';
import { Billing } from '../billing/billing.js';
import { Access, Audit, Can, Me, RateLimit, type Actor } from '../core/auth.js';
import { Config } from '../core/config.js';
import { AppError, ZBody, conflict, invalid, notFound } from '../core/http.js';
import { Db } from '../core/infra.js';
import { Settings } from '../core/settings.js';
import { Data } from '../data/data.js';
import { Deployments } from '../deployments/deployments.service.js';
import { Domains } from '../networking/domains.js';
import { Repositories } from '../repositories/repositories.js';
import { Variables } from '../variables/variables.js';
import { Projects } from './projects.service.js';

/** Data-only services wait for nothing, so they can always go first. A cycle is broken where it is found. */
export function inStartOrder<T extends { name: string; dependsOn: string[] }>(services: T[]): T[] {
  const out: T[] = [],
    seen = new Set<string>();
  const visit = (s: T) => {
    if (seen.has(s.name)) return;
    seen.add(s.name);
    for (const d of s.dependsOn) {
      const next = services.find((x) => x.name === d);
      if (next) visit(next);
    }
    out.push(s);
  };
  services.forEach(visit);
  return out;
}
/**
 * Published images only come from registries on this list. Anything else could name an address inside the server's own
 * network, such as the private registry that holds other customers' images.
 */
export function checkImage(ref: string, registries: string[]) {
  const m =
    /^(?:([a-z0-9-]+(?:\.[a-z0-9-]+)+)\/)?([a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*)(?::[\w][\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/.exec(
      ref,
    );
  if (!m || m[2]!.startsWith('localhost/')) return `"${ref}" is not a valid image name`;
  return m[1] && !registries.includes(m[1]) ? `Images from ${m[1]} are not allowed here` : null;
}
/** Puts the project's real addresses where the repository has example ones. E-mail addresses are left alone. */
export function useAddresses(value: string, addresses: { example: string; hostname: string }[], scheme: string) {
  for (const a of [...addresses].sort((x, y) => y.example.length - x.example.length)) {
    const local = /^localhost:(\d+)$/.exec(a.example);
    const host = local
      ? `(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0)${local[1] === '80' ? '(?::80)?' : `:${local[1]}`}`
      : a.example.replace(/\./g, '\\.');
    value = value.replace(new RegExp(`https?://${host}(?![\\w.:-])`, 'gi'), `${scheme}://${a.hostname}`);
    if (!local) value = value.replace(new RegExp(`(?<![@\\w.-])${host}(?![\\w-]|\\.\\w)`, 'gi'), a.hostname);
  }
  return value;
}

@Injectable()
export class Stacks {
  constructor(
    private db: Db,
    private config: Config,
    private projects: Projects,
    private repos: Repositories,
    private deployments: Deployments,
    private variables: Variables,
    private domains: Domains,
    private data: Data,
    private billing: Billing,
    private audit: Audit,
    private platform: Settings,
  ) {}

  /** Creates one project with every service of the repository's Compose files, connected the way the files describe. */
  async create(actor: Actor, b: Out<typeof CreateStack>) {
    const { organizationId } = b;
    // Checked before anything is created, so no project is left behind that cannot run.
    if ((await this.platform.all()).deploymentsPaused)
      throw new AppError(
        503,
        'DEPLOYMENTS_PAUSED',
        'New deployments are paused. An administrator can turn this off in Platform Settings.',
      );
    const analysis = await this.db.repositoryAnalysis.findFirst({
      where: { id: b.analysisId, organizationId, status: 'SUCCEEDED' },
    });
    if (!analysis) throw notFound('Analysis');
    const report = (analysis.report as { stack?: StackReport | null } | null)?.stack;
    if (!report) throw invalid('No project with several services was found in this repository');
    const repo = await this.repos.resolve(organizationId, analysis.repositoryUrl, b.repositoryId);
    if (repo.cloneUrl !== analysis.repositoryUrl) throw invalid('The analysis belongs to another repository');

    const wanted = new Map(b.services.map((s) => [s.name, s]));
    const services = inStartOrder(report.services.filter((s) => wanted.get(s.name)?.include !== false)).map((s) => ({
      ...s,
      // The repository's Dockerfile and build settings do not apply to an image that is already built.
      ...(wanted.get(s.name)?.image
        ? {
            image: wanted.get(s.name)!.image!.replace(/\$/g, '$$$$'),
            dockerfilePath: null,
            target: null,
            buildArgs: {},
          }
        : {}),
      isPublic: !s.once && (wanted.get(s.name)?.isPublic ?? s.isPublic),
      cpu: wanted.get(s.name)?.cpu ?? s.cpu,
      memoryMb: wanted.get(s.name)?.memoryMb ?? s.memoryMb,
      dependsOn: s.dependsOn.filter((d) => wanted.get(d)?.include !== false),
    }));
    if (!services.length) throw invalid('Choose at least one service');
    if (report.confirm?.length && !b.accepted) throw invalid(`Agree to this first: ${report.confirm.join(' ')}`);
    // A shared volume whose own service was left out goes to the first one that still uses it.
    const kept = new Set(services.flatMap((s) => s.volumes.map((v) => v.name)));
    for (const s of services) {
      const orphans = (s.shared ?? []).filter((v) => !kept.has(v.name));
      orphans.forEach((v) => kept.add(v.name));
      s.volumes = [...s.volumes, ...orphans];
      s.shared = (s.shared ?? []).filter((v) => !orphans.includes(v));
    }
    const { organization: limits } = await this.billing.policy(organizationId);
    if (services.length > limits.servicesPerProject)
      throw new AppError(
        402,
        'PLAN_LIMIT',
        `This project has ${services.length} services and your plan allows ${limits.servicesPerProject} per project`,
      );
    for (const s of services) await this.billing.assertResources(organizationId, s.cpu, s.memoryMb);

    const values = new Map<string, string>(),
      secret = new Set<string>(),
      missing: string[] = [];
    for (const v of report.variables) {
      const value =
        b.variables[v.key] || (v.generate ? randomBytes(v.generate.bytes).toString(v.generate.format) : v.value);
      if (v.secret || v.generate) secret.add(v.key);
      if (value) values.set(v.key, value);
      else if (v.required && this.uses(services, v.key)) missing.push(v.key);
    }
    if (missing.length) throw invalid(`Enter a value for ${missing.join(', ')}`);
    for (const s of services.filter((x) => x.image)) {
      const problem = checkImage(this.fill(s.image!, values), this.config.IMAGE_REGISTRIES);
      if (problem) throw invalid(`${s.name}: ${problem}`);
    }
    // Containers of one project share a network on one server, so that server has to have room for all of them.
    const serverId = await this.data.pickServer(services.reduce((n, s) => n + s.memoryMb, 0));

    const project = await this.projects.create(actor, organizationId, b.name, '');
    const environmentId = project.environments[0]!.id;
    const slugs = new Map<string, string>();
    for (const s of services) {
      const base = slugify(s.name);
      let slug = base;
      for (let i = 2; [...slugs.values()].includes(slug); i++) slug = `${base}-${i}`;
      slugs.set(s.name, slug);
    }
    let ids: string[];
    try {
      ids = await this.db.$transaction(async (tx) => {
        const volumes = services.flatMap((s) => s.volumes.map((v) => ({ ...v, service: s.name })));
        await this.billing.reserve(tx, organizationId, {
          services: services.length,
          storageMb: volumes.length * VOLUME_MB,
        });
        const created = new Map<string, string>();
        for (const s of services) {
          const row = await tx.service.create({
            data: {
              projectId: project.id,
              name: s.name.slice(0, 80),
              slug: slugs.get(s.name)!,
              createdById: actor.user.id,
              repositoryUrl: repo.cloneUrl,
              repositoryName: repo.fullName,
              repositoryId: repo.repositoryId ?? null,
              branch: b.branch,
              rootDirectory: s.rootDirectory,
              build: {
                builder: s.image || !s.dockerfilePath ? 'auto' : 'dockerfile',
                ...(s.dockerfilePath ? { dockerfilePath: s.dockerfilePath } : {}),
                ...(s.port ? { port: s.port } : {}),
                ...(s.workspace && !s.image ? { workspace: s.workspace } : {}),
              },
              healthCheck: { path: null, timeoutSeconds: 300 },
              stack: this.settings(s, values, secret, slugs),
              cpu: s.cpu,
              memoryMb: s.memoryMb,
              // A push changes what is built from the repository, not images that others publish.
              autoDeploy: !s.image || s.files.length > 0,
              isPublic: s.isPublic,
            },
          });
          created.set(s.name, row.id);
        }
        const addresses = await this.addresses(tx, report, services, created, project, environmentId);
        for (const v of volumes) {
          const id = randomUUID();
          await tx.volume.create({
            data: {
              id,
              organizationId,
              projectId: project.id,
              environmentId,
              serverId,
              serviceId: created.get(v.service)!,
              name: v.name,
              mountPath: v.path,
              sizeMb: VOLUME_MB,
              dockerName: `dos-vol-${id}`,
            },
          });
        }
        for (const s of services) {
          const vars = this.environment(s, values, secret, !report.files.length).map((v) => ({
            ...v,
            value: useAddresses(v.value, addresses, this.config.APP_SCHEME),
          }));
          if (vars.length)
            await this.variables.write(tx, project.id, { serviceId: created.get(s.name)! }, vars, actor.user.id);
        }
        await this.audit.record(
          actor,
          'project.stack_created',
          'project',
          project.id,
          { repository: repo.fullName, services: services.map((s) => s.name) },
          tx,
        );
        return services.map((s) => created.get(s.name)!);
      });
    } catch (e) {
      await this.projects.deleteProject(project.id, true);
      throw e;
    }
    return {
      projectId: project.id,
      // Every service is built from the commit that was analysed.
      ...(await this.deployAll(actor, ids, environmentId, analysis.commitSha ?? undefined)),
    };
  }

  private *texts(s: StackService) {
    yield* Object.values(s.environment);
    yield* Object.values(s.buildArgs);
    yield* [s.image ?? '', ...(s.command ?? []), ...(s.entrypoint ?? []), ...(s.healthCommand ?? [])];
  }
  private uses(services: StackService[], key: string) {
    let found = false;
    for (const s of services)
      for (const t of this.texts(s))
        interpolate(t, (k) => {
          found ||= k === key;
          return undefined;
        });
    return found;
  }
  private fill = (text: string, values: Map<string, string>) => interpolate(text, (k) => values.get(k));
  private environment(s: StackService, values: Map<string, string>, secret: Set<string>, fromSource: boolean) {
    const out = new Map<string, { key: string; value: string; isSecret: boolean }>();
    for (const [key, text] of Object.entries(s.environment)) {
      let isSecret = looksSecret(key);
      const value = interpolate(text, (k) => {
        if (secret.has(k) && values.get(k)) isSecret = true;
        return values.get(k);
      });
      // Read from the source code and still unknown. An empty value would replace the app's own default.
      if (fromSource && !value && text === `\${${key}}`) continue;
      out.set(key, { key, value, isSecret });
    }
    // Commands refer to secrets by name, so the service needs those as variables too.
    for (const t of [
      ...Object.values(s.buildArgs),
      ...(s.command ?? []),
      ...(s.entrypoint ?? []),
      ...(s.healthCommand ?? []),
    ])
      interpolate(t, (k) => {
        if (secret.has(k) && !out.has(k)) out.set(k, { key: k, value: values.get(k) ?? '', isSecret: true });
        return undefined;
      });
    return [...out.values()];
  }
  private settings(
    s: StackService,
    values: Map<string, string>,
    secret: Set<string>,
    slugs: Map<string, string>,
  ): ServiceStack {
    const fill = (text: string) =>
      interpolate(text, (k) => (secret.has(k) && values.get(k) ? variableRef(k) : values.get(k)));
    const all = (v: string[] | null) => v && v.map(fill);
    return {
      name: s.name,
      image: s.image && this.fill(s.image, values),
      target: s.target,
      buildArgs: Object.fromEntries(Object.entries(s.buildArgs).map(([k, v]) => [k, fill(v)])),
      entrypoint: all(s.entrypoint),
      command: all(s.command),
      healthCommand: all(s.healthCommand),
      files: s.files,
      portless: s.portless ?? false,
      once: s.once ?? false,
      shared: s.shared ?? [],
      dependsOn: s.dependsOn.map((d) => slugs.get(d)!),
    };
  }
  /** The first address is the project's own name. Others put the first part of the example in front, such as "admin". */
  private async addresses(
    tx: Parameters<Domains['addPlatformDomain']>[0],
    report: StackReport,
    services: StackService[],
    created: Map<string, string>,
    project: { id: string; slug: string; organizationId: string },
    environmentId: string,
  ) {
    const out: { example: string; hostname: string }[] = [];
    let first = true;
    for (const s of services.filter((x) => x.isPublic)) {
      const mine = report.hosts.filter((h) => h.service === s.name),
        named = mine.filter((h) => !h.example.startsWith('localhost:'));
      let main = '';
      for (const h of named.length ? named : [{ example: '' }]) {
        const label = first ? project.slug : `${slugify(h.example.split('.')[0] || s.name)}-${project.slug}`;
        first = false;
        const hostname = await this.domains.addPlatformDomain(
          tx,
          created.get(s.name)!,
          project.organizationId,
          environmentId,
          slugify(label),
        );
        main ||= hostname;
        if (h.example) out.push({ example: h.example, hostname });
      }
      for (const h of mine) if (!named.includes(h)) out.push({ example: h.example, hostname: main });
    }
    return out;
  }

  /** Starts every deployment. Services that depend on others wait for them, so the order here does not matter to users. */
  private async deployAll(actor: Actor, serviceIds: string[], environmentId: string, commitSha?: string) {
    const deployments: string[] = [],
      errors: string[] = [];
    for (const serviceId of serviceIds)
      try {
        const d = await this.deployments.create({ serviceId, environmentId, trigger: 'MANUAL', commitSha }, actor);
        deployments.push(d.id);
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        if (!errors.includes(e.message)) errors.push(e.message);
      }
    return { deployments, errors };
  }
  /** Deploys the newest commit of everything in a project. Images that are already running stay as they are. */
  async redeploy(actor: Actor, projectId: string) {
    const env = await this.projects.productionEnvironment(projectId);
    const services = await this.db.service.findMany({
      where: { projectId, deletedAt: null },
      include: { targets: { where: { environmentId: env.id } } },
      orderBy: { createdAt: 'asc' },
    });
    const due = services.filter((s) => {
      const stack = s.stack as ServiceStack | null;
      return !(stack?.image && !stack.files.length && s.targets[0]?.activeDeploymentId);
    });
    if (!due.length) throw conflict('This project has nothing to deploy');
    const ordered = inStartOrder(
      due.map((s) => ({ id: s.id, name: s.slug, dependsOn: (s.stack as ServiceStack | null)?.dependsOn ?? [] })),
    );
    return this.deployAll(
      actor,
      ordered.map((s) => s.id),
      env.id,
    );
  }
}
/** Shown in the project and counted against the plan. It can be changed by creating a larger volume. */
const VOLUME_MB = 1024;

@ApiTags('Projects')
@Controller('api/v1')
export class StacksController {
  constructor(
    private stacks: Stacks,
    private access: Access,
  ) {}
  @Can('project.write', 'organization', 'body', 'organizationId')
  @RateLimit(20)
  @Post('stacks')
  async create(@Me() me: Actor, @ZBody(CreateStack) b: Out<typeof CreateStack>) {
    // One request does the work of several, so it needs what each of them would need.
    for (const p of ['service.write', 'variable.write', 'volume.manage', 'deployment.create'] as const)
      await this.access.require(me, p, 'organization', b.organizationId);
    return this.stacks.create(me, b);
  }
  @Can('deployment.create', 'project')
  @RateLimit(20)
  @HttpCode(202)
  @Post('projects/:id/deploy')
  redeploy(@Me() me: Actor, @Param('id') id: string) {
    return this.stacks.redeploy(me, id);
  }
}
