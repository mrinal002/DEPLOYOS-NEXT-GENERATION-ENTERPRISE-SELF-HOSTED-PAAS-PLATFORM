import { ImportVariables, SetVariables, VariableKey, type Out } from '@deployos/contracts';
import { parseDotenv, toDotenv } from '@deployos/security';
import { Controller, Delete, Get, HttpCode, Injectable, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Audit, Can, Me, type Actor } from '../core/auth.js';
import { ZBody, invalid, notFound } from '../core/http.js';
import { Db, Secrets } from '../core/infra.js';
import type { Tx } from '@deployos/database';

export type Resolved = { key: string; value: string; secret: boolean };
type Scope = { serviceId?: string | null; environmentId?: string | null };
const scopeKey = (projectId: string, s: Scope) => `${projectId}:${s.serviceId ?? '*'}:${s.environmentId ?? '*'}`;
const box = (id: string) => `variable:${id}`;

@Injectable()
export class Variables {
  constructor(
    private db: Db,
    private secrets: Secrets,
  ) {}
  async assertScope(projectId: string, s: Scope) {
    if (s.serviceId && !(await this.db.service.findFirst({ where: { id: s.serviceId, projectId, deletedAt: null } })))
      throw notFound('Service');
    if (s.environmentId && !(await this.db.environment.findFirst({ where: { id: s.environmentId, projectId } })))
      throw notFound('Environment');
  }
  async set(projectId: string, s: Scope, vars: { key: string; value: string; isSecret: boolean }[], userId: string) {
    await this.assertScope(projectId, s);
    await this.db.$transaction((tx) => this.write(tx, projectId, s, vars, userId));
  }
  /** Stores variables inside the caller's transaction. The caller has already checked the scope. */
  async write(
    tx: Tx,
    projectId: string,
    s: Scope,
    vars: { key: string; value: string; isSecret: boolean }[],
    userId: string,
  ) {
    const scope = scopeKey(projectId, s);
    for (const v of vars) {
      const row = await tx.variable.upsert({
        where: { scope_key: { scope, key: v.key } },
        create: {
          projectId,
          serviceId: s.serviceId ?? null,
          environmentId: s.environmentId ?? null,
          scope,
          key: v.key,
          isSecret: v.isSecret,
        },
        update: { version: { increment: 1 }, isSecret: v.isSecret },
      });
      await tx.variableVersion.create({
        data: {
          variableId: row.id,
          version: row.version,
          ciphertext: this.secrets.encrypt(v.value, box(row.id)),
          createdById: userId,
        },
      });
    }
  }
  private async read(where: object) {
    const rows = await this.db.variable.findMany({
      where,
      include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
      orderBy: { key: 'asc' },
    });
    return rows.map((r) => ({ ...r, value: this.secrets.decrypt(r.versions[0]!.ciphertext, box(r.id)) }));
  }
  /** Never returns secret values. Plain variables are shown because they are not marked secret. */
  async list(projectId: string, s: Scope) {
    return (
      await this.read({
        projectId,
        OR: [{ serviceId: null }, ...(s.serviceId ? [{ serviceId: s.serviceId }] : [])],
        ...(s.environmentId ? { AND: { OR: [{ environmentId: null }, { environmentId: s.environmentId }] } } : {}),
      })
    ).map((v) => ({
      id: v.id,
      key: v.key,
      isSecret: v.isSecret,
      serviceId: v.serviceId,
      environmentId: v.environmentId,
      version: v.version,
      updatedAt: v.updatedAt,
      value: v.isSecret ? null : v.value,
    }));
  }
  async reveal(id: string) {
    const [v] = await this.read({ id });
    if (!v) throw notFound('Variable');
    return v;
  }
  /** Later scopes win: project, project + environment, service, service + environment. */
  async resolve(projectId: string, serviceId: string, environmentId: string): Promise<Resolved[]> {
    const rows = await this.read({
      projectId,
      AND: [{ OR: [{ serviceId: null }, { serviceId }] }, { OR: [{ environmentId: null }, { environmentId }] }],
    });
    const rank = (v: Scope) => (v.serviceId ? 2 : 0) + (v.environmentId ? 1 : 0);
    const merged = new Map(
      rows.sort((a, b) => rank(a) - rank(b)).map((v) => [v.key, { key: v.key, value: v.value, secret: v.isSecret }]),
    );
    const out = [...merged.values()];
    if (out.some((v) => v.value.includes('${{'))) {
      const dbs = new Map(
        (await this.db.databaseInstance.findMany({ where: { environmentId } })).map((d) => [d.alias, d]),
      );
      for (const v of out)
        v.value = v.value.replace(
          /\$\{\{\s*([\w-]+)\.(URL|HOST|PORT|USERNAME|PASSWORD|DATABASE)\s*\}\}/g,
          (_m, alias: string, field: string) => {
            const d = dbs.get(alias);
            if (!d)
              throw invalid(`${v.key} refers to the database "${alias}", which does not exist in this environment`);
            v.secret = true;
            const c = JSON.parse(this.secrets.decrypt(d.credentials, `database:${d.id}`)) as {
              username: string;
              password: string;
              database: string;
            };
            return databaseFields(d.engine, d.alias, c)[field as 'URL'];
          },
        );
    }
    return out;
  }
}
export function databaseFields(
  engine: string,
  host: string,
  c: { username: string; password: string; database: string },
) {
  const PORT = { postgres: '5432', mysql: '3306', redis: '6379' }[engine] ?? '';
  const URL =
    engine === 'redis'
      ? `redis://:${c.password}@${host}:${PORT}`
      : `${engine === 'postgres' ? 'postgresql' : 'mysql'}://${c.username}:${c.password}@${host}:${PORT}/${c.database}`;
  return { URL, HOST: host, PORT, USERNAME: c.username, PASSWORD: c.password, DATABASE: c.database };
}

@ApiTags('Variables')
@Controller('api/v1')
export class VariablesController {
  constructor(
    private variables: Variables,
    private audit: Audit,
    private db: Db,
  ) {}
  @Can('variable.read', 'project')
  @Get('projects/:id/variables')
  async list(
    @Param('id') id: string,
    @Query('serviceId') serviceId?: string,
    @Query('environmentId') environmentId?: string,
  ) {
    await this.variables.assertScope(id, { serviceId, environmentId });
    return this.variables.list(id, { serviceId, environmentId });
  }
  @Can('variable.write', 'project')
  @HttpCode(204)
  @Post('projects/:id/variables')
  async set(@Me() me: Actor, @Param('id') id: string, @ZBody(SetVariables) b: Out<typeof SetVariables>) {
    await this.variables.set(id, b, b.variables, me.user.id);
    await this.audit.record(me, 'variables.updated', 'project', id, {
      keys: b.variables.map((v) => v.key),
      serviceId: b.serviceId,
      environmentId: b.environmentId,
    });
  }
  @Can('variable.write', 'project')
  @Post('projects/:id/variables/import')
  async import(@Me() me: Actor, @Param('id') id: string, @ZBody(ImportVariables) b: Out<typeof ImportVariables>) {
    const vars = parseDotenv(b.dotenv)
      .filter((v) => VariableKey.safeParse(v.key).success)
      .map((v) => ({ ...v, isSecret: b.isSecret }));
    if (!vars.length) throw invalid('No KEY=value lines were found');
    await this.variables.set(id, b, vars, me.user.id);
    await this.audit.record(me, 'variables.imported', 'project', id, { keys: vars.map((v) => v.key) });
    return { imported: vars.length };
  }
  @Can('variable.reveal', 'project')
  @Get('projects/:id/variables/export')
  async export(
    @Me() me: Actor,
    @Param('id') id: string,
    @Query('serviceId') serviceId: string,
    @Query('environmentId') environmentId: string,
  ) {
    if (!serviceId || !environmentId) throw invalid('Choose a service and environment');
    await this.variables.assertScope(id, { serviceId, environmentId });
    await this.audit.record(me, 'variables.exported', 'service', serviceId, { environmentId });
    return { dotenv: toDotenv(await this.variables.resolve(id, serviceId, environmentId)) };
  }
  @Can('variable.reveal', 'variable')
  @Get('variables/:id/value')
  async reveal(@Me() me: Actor, @Param('id') id: string) {
    const v = await this.variables.reveal(id);
    await this.audit.record(me, 'variable.revealed', 'variable', id, { key: v.key });
    return { value: v.value };
  }
  @Can('variable.write', 'variable')
  @HttpCode(204)
  @Delete('variables/:id')
  async remove(@Me() me: Actor, @Param('id') id: string) {
    const v = await this.db.variable.delete({ where: { id } });
    await this.audit.record(me, 'variable.deleted', 'variable', id, { key: v.key });
  }
}
