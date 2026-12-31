import { emit } from '@deployos/events';
import { slugify } from '@deployos/security';
import { Injectable } from '@nestjs/common';
import { Billing } from '../billing/billing.js';
import { Audit, correlationId, type Actor } from '../core/auth.js';
import { conflict, notFound } from '../core/http.js';
import { Db } from '../core/infra.js';
import { Data } from '../data/data.js';
import { Deployments } from '../deployments/deployments.service.js';

@Injectable()
export class Projects {
  constructor(
    private db: Db,
    private billing: Billing,
    private audit: Audit,
    private deployments: Deployments,
    private data: Data,
  ) {}
  async create(actor: Actor, organizationId: string, name: string, description: string) {
    const slug = await this.freeSlug(name, (s) =>
      this.db.project.findUnique({ where: { organizationId_slug: { organizationId, slug: s } } }),
    );
    return this.db.$transaction(async (tx) => {
      await this.billing.reserve(tx, organizationId, { projects: 1 });
      const p = await tx.project.create({
        data: {
          organizationId,
          createdById: actor.user.id,
          name,
          description,
          slug,
          environments: { create: { name: 'Production', slug: 'production', isProduction: true } },
        },
        include: { environments: true },
      });
      await emit(tx, 'project.created', { organizationId, projectId: p.id }, correlationId());
      await this.audit.record(actor, 'project.created', 'project', p.id, { name }, tx);
      return p;
    });
  }
  async freeSlug(name: string, taken: (slug: string) => Promise<unknown>) {
    const base = slugify(name);
    for (let i = 1; ; i++) {
      const s = i === 1 ? base : `${base}-${i}`;
      if (!(await taken(s))) return s;
    }
  }
  productionEnvironment = (projectId: string) =>
    this.db.environment.findFirstOrThrow({ where: { projectId, isProduction: true } });
  /** Confirms the environment belongs to the project. IDs in request bodies are never trusted on their own. */
  async environment(projectId: string, environmentId?: string | null) {
    if (!environmentId) return this.productionEnvironment(projectId);
    const e = await this.db.environment.findFirst({ where: { id: environmentId, projectId } });
    if (!e) throw notFound('Environment');
    return e;
  }
  async service(projectId: string, serviceId: string) {
    const s = await this.db.service.findFirst({ where: { id: serviceId, projectId, deletedAt: null } });
    if (!s) throw notFound('Service');
    return s;
  }
  previewEnvironment = (projectId: string, pr: number) =>
    this.db.environment.upsert({
      where: { projectId_slug: { projectId, slug: `pr-${pr}` } },
      create: { projectId, name: `PR #${pr}`, slug: `pr-${pr}`, previewPr: pr },
      update: {},
    });
  async removePreview(projectId: string, pr: number) {
    const e = await this.db.environment.findUnique({ where: { projectId_slug: { projectId, slug: `pr-${pr}` } } });
    if (e?.previewPr) await this.removeEnvironment(e.id);
  }
  async removeEnvironment(id: string) {
    const [databases, volumes] = await Promise.all([
      this.db.databaseInstance.count({ where: { environmentId: id } }),
      this.db.volume.count({ where: { environmentId: id } }),
    ]);
    if (databases || volumes) throw conflict('Delete the databases and volumes in this environment first');
    for (const t of await this.db.serviceTarget.findMany({ where: { environmentId: id } }))
      await this.deployments.stopTarget(t.serviceId, id);
    // Container rows are kept until the agent confirms removal, so the environment is deleted by the cleanup job after that.
    await this.db.environment.update({
      where: { id },
      data: { slug: `deleted-${id}`, name: 'Deleted', isProduction: false },
    });
  }
  async deleteService(id: string) {
    for (const t of await this.db.serviceTarget.findMany({ where: { serviceId: id } }))
      await this.deployments.stopTarget(t.serviceId, t.environmentId);
    await this.db.$transaction([
      this.db.volume.updateMany({ where: { serviceId: id }, data: { serviceId: null, mountPath: null } }),
      this.db.domain.deleteMany({ where: { serviceId: id } }),
      this.db.service.update({
        where: { id },
        data: { deletedAt: new Date(), slug: `deleted-${id}`, repositoryId: null },
      }),
    ]);
  }
  async deleteProject(id: string, deleteData = false) {
    const [databases, volumes] = await Promise.all([
      this.db.databaseInstance.findMany({ where: { projectId: id } }),
      this.db.volume.findMany({ where: { projectId: id } }),
    ]);
    if ((databases.length || volumes.length) && !deleteData)
      throw conflict(
        `This project still has ${databases.length} databases and ${volumes.length} volumes. Choose to delete their data too.`,
        'HAS_DATA',
      );
    for (const s of await this.db.service.findMany({ where: { projectId: id, deletedAt: null } }))
      await this.deleteService(s.id);
    // Their containers are stopping now. Removing the storage is tried again until nothing uses it.
    for (const d of databases) if (d.status !== 'DELETING') await this.data.databaseAction(d.id, 'delete');
    for (const v of volumes) await this.data.removeVolume(v);
    await this.db.project.update({ where: { id }, data: { deletedAt: new Date(), slug: `deleted-${id}` } });
  }
}
