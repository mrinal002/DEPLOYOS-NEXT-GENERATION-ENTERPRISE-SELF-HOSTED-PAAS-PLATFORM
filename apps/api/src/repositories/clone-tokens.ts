import { Injectable } from '@nestjs/common';
import { Config } from '../core/config.js';
import { Db } from '../core/infra.js';
import { GithubApi } from './github-api.js';

/** Issues short-lived clone tokens. Separate from Repositories so the deployment module does not depend on it. */
@Injectable()
export class CloneTokens {
  constructor(
    private db: Db,
    private config: Config,
    private github: GithubApi,
  ) {}
  /** Only for repositories the organization connected itself. Everything else is cloned anonymously. */
  async forUrl(organizationId: string, cloneUrl: string) {
    const r = await this.db.repository.findFirst({
      where: { organizationId, cloneUrl },
      include: { connection: true },
    });
    if (!r || r.connection.suspendedAt || !this.config.githubReady) return null;
    return this.github.repositoryToken(r.connection.installationId, r.fullName);
  }
}
