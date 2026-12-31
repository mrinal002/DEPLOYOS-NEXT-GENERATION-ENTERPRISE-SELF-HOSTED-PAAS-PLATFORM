import { AttachVolume, ConfirmName, CreateDatabase, CreateVolume, type Out } from '@deployos/contracts';
import type { Backup, DatabaseInstance, Tx, Volume } from '@deployos/database';
import { slugify } from '@deployos/security';
import { Controller, Get, HttpCode, Injectable, Param, Post, type OnModuleInit } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { randomBytes, randomUUID } from 'node:crypto';
import { Billing } from '../billing/billing.js';
import { Audit, Can, Me, type Actor } from '../core/auth.js';
import { ZBody, conflict, invalid, notFound } from '../core/http.js';
import { Db, Secrets } from '../core/infra.js';
import { networkName } from '../deployments/deployments.service.js';
import { chooseServer } from '../deployments/placement.js';
import { AgentTasks } from '../infrastructure/tasks.js';
import { databaseFields } from '../variables/variables.js';
import { Objects } from './objects.js';

const VERSIONS = { postgres: '17', mysql: '8.4', redis: '7.4' } as const;
type Credentials = { username: string; password: string; database: string };

@Injectable()
export class Data implements OnModuleInit {
  constructor(
    private db: Db,
    private tasks: AgentTasks,
    private secrets: Secrets,
    private objects: Objects,
    private billing: Billing,
  ) {}
  onModuleInit() {
    this.tasks.register('database.create', {
      hydrate: async (t, p) => ({
        ...p,
        credentials: this.credentials(await this.db.databaseInstance.findUniqueOrThrow({ where: { id: t.subjectId } })),
      }),
      onSuccess: async (tx, t) => {
        await tx.databaseInstance.update({ where: { id: t.subjectId }, data: { status: 'RUNNING', error: null } });
      },
      onFailure: async (tx, t, error) => {
        await tx.databaseInstance.update({ where: { id: t.subjectId }, data: { status: 'FAILED', error } });
      },
    });
    this.tasks.register('database.action', {
      onSuccess: async (tx, t) => {
        const action = (t.payload as { action: string }).action;
        if (action === 'delete') await tx.databaseInstance.delete({ where: { id: t.subjectId } });
        else
          await tx.databaseInstance.update({
            where: { id: t.subjectId },
            data: { status: action === 'stop' ? 'STOPPED' : 'RUNNING', error: null },
          });
      },
      onFailure: async (tx, t, error) => {
        await tx.databaseInstance.update({ where: { id: t.subjectId }, data: { status: 'FAILED', error } });
      },
    });
    this.tasks.register('volume.remove', {
      onSuccess: async (tx, t) => {
        await tx.volume.deleteMany({ where: { id: t.subjectId } });
      },
    });
    this.tasks.register('backup.create', {
      hydrate: async (t, p) => {
        const b = await this.db.backup.findUniqueOrThrow({ where: { id: t.subjectId } });
        return { ...p, uploadUrl: b.objectKey ? await this.objects.uploadUrl(b.objectKey) : null };
      },
      onSuccess: async (tx, t, r) => {
        await tx.backup.update({
          where: { id: t.subjectId },
          data: { status: 'SUCCEEDED', sizeBytes: BigInt(r.sizeBytes), sha256: r.sha256, finishedAt: new Date() },
        });
      },
      onFailure: async (tx, t, error) => {
        await tx.backup.update({
          where: { id: t.subjectId },
          data: { status: 'FAILED', error, finishedAt: new Date() },
        });
      },
    });
    this.tasks.register('backup.restore', {
      hydrate: async (t, p) => {
        const b = await this.db.backup.findUniqueOrThrow({ where: { id: t.subjectId } });
        return { ...p, downloadUrl: b.objectKey ? await this.objects.downloadUrl(b.objectKey) : null };
      },
      onSuccess: async (tx, t) => {
        await tx.backup.update({
          where: { id: t.subjectId },
          data: { restoreStatus: 'SUCCEEDED', restoreError: null },
        });
      },
      onFailure: async (tx, t, error) => {
        await tx.backup.update({ where: { id: t.subjectId }, data: { restoreStatus: 'FAILED', restoreError: error } });
      },
    });
  }
  credentials = (d: DatabaseInstance) =>
    JSON.parse(this.secrets.decrypt(d.credentials, `database:${d.id}`)) as Credentials;
  async pickServer(memoryMb: number) {
    const rows = await this.db.server.findMany({
      where: { status: 'ONLINE', draining: false, roles: { has: 'runtime' } },
      include: {
        databases: { select: { memoryMb: true } },
        containers: {
          where: { status: { in: ['RUNNING', 'STARTING', 'PENDING'] } },
          include: { deployment: { select: { config: true } } },
        },
      },
    });
    const s = chooseServer(
      rows.map((r) => ({
        id: r.id,
        memoryMb: r.memoryMb,
        reservedMb:
          r.databases.reduce((n, d) => n + d.memoryMb, 0) +
          r.containers.reduce((n, c) => n + (c.deployment.config as { memoryMb: number }).memoryMb, 0),
      })),
      memoryMb,
    );
    if (!s) throw conflict(rows.length ? `No server has ${memoryMb} MB of memory free` : 'No runtime server is online');
    return s.id;
  }
  async createDatabase(organizationId: string, environmentId: string, b: Out<typeof CreateDatabase>) {
    const serverId = await this.pickServer(b.memoryMb);
    const id = randomUUID(),
      alias = slugify(b.name);
    const credentials: Credentials = {
      username: b.engine === 'redis' ? 'default' : 'app',
      password: randomBytes(24).toString('hex'),
      database: b.engine === 'redis' ? '0' : 'app',
    };
    const names = { containerName: `dos-db-${alias}-${id.slice(0, 8)}`, volumeName: `dos-db-${id}` };
    return this.db.$transaction(async (tx) => {
      await this.billing.reserve(tx, organizationId, {
        databases: 1,
        containers: 1,
        totalCpu: b.cpu,
        totalMemoryMb: b.memoryMb,
      });
      const d = await tx.databaseInstance.create({
        data: {
          id,
          organizationId,
          projectId: b.projectId,
          environmentId,
          serverId,
          name: b.name,
          engine: b.engine,
          version: VERSIONS[b.engine],
          alias,
          cpu: b.cpu,
          memoryMb: b.memoryMb,
          credentials: this.secrets.encrypt(JSON.stringify(credentials), `database:${id}`),
          ...names,
        },
      });
      await this.enqueueCreate(tx, d);
      return d;
    });
  }
  /** Safe to repeat: the agent replaces the container and keeps the volume. */
  private enqueueCreate = (tx: Tx, d: DatabaseInstance) =>
    this.tasks.enqueue(
      tx,
      'database.create',
      {
        databaseId: d.id,
        name: d.containerName,
        engine: d.engine as keyof typeof VERSIONS,
        version: d.version,
        volumeName: d.volumeName,
        networkName: networkName(d.environmentId),
        alias: d.alias,
        cpu: d.cpu,
        memoryMb: d.memoryMb,
        credentials: { username: '', password: '', database: '' }, // filled in when an agent takes the task
      },
      { subjectId: d.id, organizationId: d.organizationId, serverId: d.serverId, key: `db-create:${randomUUID()}` },
    );
  async databaseAction(id: string, action: 'start' | 'stop' | 'restart' | 'delete') {
    const d = await this.db.databaseInstance.findUniqueOrThrow({ where: { id } });
    if (d.status === 'DELETING' || (d.status === 'CREATING' && action !== 'delete'))
      throw conflict('Wait for the current operation to finish');
    await this.db.$transaction(async (tx) => {
      if (action === 'delete') await tx.databaseInstance.update({ where: { id }, data: { status: 'DELETING' } });
      // A failed database may have no container, so starting it creates one again.
      if (d.status === 'FAILED' && (action === 'start' || action === 'restart')) {
        await tx.databaseInstance.update({ where: { id }, data: { status: 'CREATING', error: null } });
        return this.enqueueCreate(tx, d);
      }
      return this.tasks.enqueue(
        tx,
        'database.action',
        { name: d.containerName, action, volumeName: d.volumeName },
        { subjectId: id, organizationId: d.organizationId, serverId: d.serverId, key: `db-${action}:${randomUUID()}` },
      );
    });
  }
  async backup(source: { database?: DatabaseInstance; volume?: Volume }) {
    const { database: d, volume: v } = source;
    const s = (d ?? v)!;
    const id = randomUUID();
    return this.db.$transaction(async (tx) => {
      const b = await tx.backup.create({
        data: {
          id,
          organizationId: s.organizationId,
          databaseId: d?.id,
          volumeId: v?.id,
          objectKey: this.objects.enabled ? `backups/${s.organizationId}/${id}.gz` : null,
        },
      });
      await this.tasks.enqueue(
        tx,
        'backup.create',
        {
          kind: d ? 'database' : 'volume',
          backupId: id,
          containerName: d?.containerName ?? null,
          engine: d?.engine ?? null,
          volumeName: d?.volumeName ?? v!.dockerName,
          uploadUrl: null,
        },
        { subjectId: id, organizationId: s.organizationId, serverId: s.serverId, key: `backup:${id}`, maxAttempts: 2 },
      );
      return b;
    });
  }
  removeVolume = (v: Volume) =>
    this.db.$transaction((tx) =>
      this.tasks.enqueue(
        tx,
        'volume.remove',
        { volumeName: v.dockerName },
        {
          subjectId: v.id,
          organizationId: v.organizationId,
          serverId: v.serverId,
          key: `volume-remove:${v.id}:${randomUUID()}`,
          // Docker refuses while a container that is still stopping uses it.
          maxAttempts: 8,
        },
      ),
    );
  async restore(id: string) {
    const b = await this.db.backup.findUniqueOrThrow({ where: { id }, include: { database: true, volume: true } });
    if (b.status !== 'SUCCEEDED') throw conflict('Only finished backups can be restored');
    if (b.restoreStatus === 'PENDING') throw conflict('A restore is already running');
    const s = (b.database ?? b.volume)!;
    const users = b.volume?.serviceId
      ? await this.db.container.findMany({
          where: { deployment: { serviceId: b.volume.serviceId }, status: 'RUNNING' },
        })
      : [];
    await this.db.$transaction(async (tx: Tx) => {
      await tx.backup.update({ where: { id }, data: { restoreStatus: 'PENDING', restoreError: null } });
      await this.tasks.enqueue(
        tx,
        'backup.restore',
        {
          kind: b.database ? 'database' : 'volume',
          backupId: id,
          containerName: b.database?.containerName ?? null,
          engine: b.database?.engine ?? null,
          volumeName: b.database?.volumeName ?? b.volume!.dockerName,
          stopContainers: users.map((c) => c.name),
          sha256: b.sha256!,
          downloadUrl: null,
        },
        {
          subjectId: id,
          organizationId: s.organizationId,
          serverId: s.serverId,
          key: `restore:${randomUUID()}`,
          maxAttempts: 1,
        },
      );
    });
  }
}
const publicDb = ({ credentials: _c, ...d }: DatabaseInstance) => d;
const publicBackup = (b: Backup) => ({ ...b, sizeBytes: b.sizeBytes === null ? null : Number(b.sizeBytes) });

@ApiTags('Databases and volumes')
@Controller('api/v1')
export class DataController {
  constructor(
    private db: Db,
    private data: Data,
    private audit: Audit,
    private billing: Billing,
  ) {}
  private async env(projectId: string, environmentId?: string) {
    const e = await this.db.environment.findFirst({
      where: { projectId, ...(environmentId ? { id: environmentId } : { isProduction: true }) },
    });
    if (!e) throw notFound('Environment');
    return e.id;
  }
  @Can('project.read', 'organization')
  @Get('organizations/:id/databases')
  async listAll(@Param('id') id: string) {
    return (
      await this.db.databaseInstance.findMany({
        where: { organizationId: id },
        include: {
          project: { select: { name: true } },
          environment: { select: { name: true } },
          server: { select: { name: true } },
        },
        orderBy: { createdAt: 'desc' },
      })
    ).map(({ credentials: _, ...d }) => d);
  }
  @Can('database.manage', 'project', 'body', 'projectId')
  @Post('databases')
  async create(@Me() me: Actor, @ZBody(CreateDatabase) b: Out<typeof CreateDatabase>) {
    await this.billing.assertResources(me.organizationId!, b.cpu, b.memoryMb);
    const d = await this.data.createDatabase(me.organizationId!, await this.env(b.projectId, b.environmentId), b);
    await this.audit.record(me, 'database.created', 'database', d.id, { name: d.name, engine: d.engine });
    return publicDb(d);
  }
  @Can('project.read', 'database')
  @Get('databases/:id')
  async get(@Param('id') id: string) {
    const { backups, ...d } = await this.db.databaseInstance.findUniqueOrThrow({
      where: { id },
      include: { backups: { orderBy: { createdAt: 'desc' }, take: 50 } },
    });
    return { ...publicDb(d), backups: backups.map(publicBackup) };
  }
  @Can('database.credentials', 'database')
  @Get('databases/:id/credentials')
  async credentials(@Me() me: Actor, @Param('id') id: string) {
    const d = await this.db.databaseInstance.findUniqueOrThrow({ where: { id } });
    await this.audit.record(me, 'database.credentials_viewed', 'database', id);
    return { ...databaseFields(d.engine, d.alias, this.data.credentials(d)), reference: `\${{${d.alias}.URL}}` };
  }
  @Can('database.manage', 'database')
  @HttpCode(202)
  @Post('databases/:id/start')
  async start(@Me() me: Actor, @Param('id') id: string) {
    await this.data.databaseAction(id, 'start');
    await this.audit.record(me, 'database.started', 'database', id);
  }
  @Can('database.manage', 'database')
  @HttpCode(202)
  @Post('databases/:id/stop')
  async stop(@Me() me: Actor, @Param('id') id: string) {
    await this.data.databaseAction(id, 'stop');
    await this.audit.record(me, 'database.stopped', 'database', id);
  }
  @Can('database.manage', 'database')
  @HttpCode(202)
  @Post('databases/:id/restart')
  async restart(@Me() me: Actor, @Param('id') id: string) {
    await this.data.databaseAction(id, 'restart');
    await this.audit.record(me, 'database.restarted', 'database', id);
  }
  @Can('database.manage', 'database')
  @HttpCode(202)
  @Post('databases/:id/delete')
  async remove(@Me() me: Actor, @Param('id') id: string, @ZBody(ConfirmName) b: Out<typeof ConfirmName>) {
    const d = await this.db.databaseInstance.findUniqueOrThrow({ where: { id } });
    if (b.confirm !== d.name) throw invalid('Type the database name to confirm');
    await this.data.databaseAction(id, 'delete');
    await this.audit.record(me, 'database.deleted', 'database', id, { name: d.name });
  }
  @Can('database.manage', 'database')
  @Post('databases/:id/backups')
  async backupDb(@Param('id') id: string) {
    const d = await this.db.databaseInstance.findUniqueOrThrow({ where: { id } });
    if (d.status !== 'RUNNING') throw conflict('Start the database first');
    return publicBackup(await this.data.backup({ database: d }));
  }

  @Can('project.read', 'organization')
  @Get('organizations/:id/volumes')
  async listVolumes(@Param('id') id: string) {
    return this.db.volume.findMany({
      where: { organizationId: id },
      include: {
        project: { select: { id: true, name: true } },
        environment: { select: { name: true } },
        service: { select: { id: true, name: true } },
        _count: { select: { backups: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }
  @Can('volume.manage', 'project', 'body', 'projectId')
  @Post('volumes')
  async createVolume(@Me() me: Actor, @ZBody(CreateVolume) b: Out<typeof CreateVolume>) {
    const id = randomUUID(),
      organizationId = me.organizationId!,
      environmentId = await this.env(b.projectId, b.environmentId),
      serverId = await this.data.pickServer(0);
    const v = await this.db.$transaction(async (tx) => {
      await this.billing.reserve(tx, organizationId, { storageMb: b.sizeMb });
      return tx.volume.create({
        data: {
          id,
          organizationId,
          projectId: b.projectId,
          environmentId,
          serverId,
          name: b.name,
          sizeMb: b.sizeMb,
          dockerName: `dos-vol-${id}`,
        },
      });
    });
    await this.audit.record(me, 'volume.created', 'volume', id, { name: b.name });
    return v;
  }
  @Can('project.read', 'project')
  @Get('projects/:id/volumes')
  async volumes(@Param('id') id: string) {
    return (
      await this.db.volume.findMany({
        where: { projectId: id },
        include: {
          service: { select: { id: true, name: true } },
          server: { select: { name: true } },
          environment: { select: { name: true } },
          backups: { orderBy: { createdAt: 'desc' }, take: 20 },
        },
      })
    ).map((v) => ({ ...v, backups: v.backups.map(publicBackup) }));
  }
  @Can('volume.manage', 'volume')
  @HttpCode(200)
  @Post('volumes/:id/attach')
  async attach(@Me() me: Actor, @Param('id') id: string, @ZBody(AttachVolume) b: Out<typeof AttachVolume>) {
    const v = await this.db.volume.findUniqueOrThrow({ where: { id } });
    const s = await this.db.service.findFirst({ where: { id: b.serviceId, projectId: v.projectId, deletedAt: null } });
    if (!s) throw notFound('Service');
    if (v.serviceId && v.serviceId !== s.id) throw conflict('Detach this volume from the other service first');
    if (s.replicas > 1) throw conflict('A service with a volume can only run one replica');
    await this.audit.record(me, 'volume.attached', 'volume', id, b);
    return this.db.volume.update({ where: { id }, data: b });
  }
  @Can('volume.manage', 'volume')
  @HttpCode(200)
  @Post('volumes/:id/detach')
  async detach(@Me() me: Actor, @Param('id') id: string) {
    await this.audit.record(me, 'volume.detached', 'volume', id);
    return this.db.volume.update({ where: { id }, data: { serviceId: null, mountPath: null } });
  }
  @Can('volume.manage', 'volume')
  @HttpCode(202)
  @Post('volumes/:id/delete')
  async removeVolume(@Me() me: Actor, @Param('id') id: string, @ZBody(ConfirmName) b: Out<typeof ConfirmName>) {
    const v = await this.db.volume.findUniqueOrThrow({ where: { id } });
    if (v.serviceId) throw conflict('Detach this volume and redeploy the service first');
    if (b.confirm !== v.name) throw invalid('Type the volume name to confirm');
    await this.data.removeVolume(v);
    await this.audit.record(me, 'volume.deleted', 'volume', id, { name: v.name });
  }
  @Can('volume.manage', 'volume')
  @Post('volumes/:id/backups')
  async backupVolume(@Param('id') id: string) {
    return publicBackup(await this.data.backup({ volume: await this.db.volume.findUniqueOrThrow({ where: { id } }) }));
  }
  @Can('database.manage', 'backup')
  @HttpCode(202)
  @Post('backups/:id/restore')
  async restore(@Me() me: Actor, @Param('id') id: string) {
    await this.data.restore(id);
    await this.audit.record(me, 'backup.restored', 'backup', id);
  }
}
