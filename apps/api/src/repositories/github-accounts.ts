import type { Prisma, Tx } from '@deployos/database';
import { Injectable } from '@nestjs/common';
import { AppError } from '../core/http.js';
import { Db, Secrets, log } from '../core/infra.js';
import { GithubApi, type UserTokens } from './github-api.js';

const box = (userId: string, githubId: string) => `github:${userId}:${githubId}`;
const reconnect = () =>
  new AppError(409, 'GITHUB_RECONNECT', 'GitHub no longer accepts this connection. Connect GitHub again.');

/**
 * GitHub identities of users. A token is encrypted for one user and one GitHub account, never leaves the server, and is
 * only used to ask what that person may see. Cloning uses separate short-lived tokens for a single repository.
 */
@Injectable()
export class GithubAccounts {
  constructor(
    private db: Db,
    private secrets: Secrets,
    private github: GithubApi,
  ) {}
  private sealed(userId: string, githubId: string, t: UserTokens) {
    const seal = (v: string | null) => v && this.secrets.encrypt(v, box(userId, githubId));
    return { accessToken: seal(t.accessToken), refreshToken: seal(t.refreshToken), tokenExpiresAt: t.expiresAt };
  }
  async save(userId: string, profile: { id: string; login: string }, tokens: UserTokens) {
    const data = { login: profile.login, ...this.sealed(userId, profile.id, tokens) };
    return this.db.githubAccount.upsert({
      where: { userId_githubId: { userId, githubId: profile.id } },
      create: { userId, githubId: profile.id, ...data },
      update: data,
    });
  }
  /** Refresh tokens work once, so the row is locked while one is used. */
  private async token(id: string) {
    const token = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "GithubAccount" WHERE id = ${id}::uuid FOR UPDATE`;
      const a = await tx.githubAccount.findUniqueOrThrow({ where: { id } });
      const open = (v: string) => this.secrets.decrypt(v, box(a.userId, a.githubId));
      if (!a.accessToken) return null;
      if (!a.tokenExpiresAt || a.tokenExpiresAt.getTime() > Date.now() + 60000) return open(a.accessToken);
      const next = a.refreshToken ? await this.github.refreshUserToken(open(a.refreshToken)) : null;
      await tx.githubAccount.update({
        where: { id },
        data: next ? this.sealed(a.userId, a.githubId, next) : this.forgotten,
      });
      return next?.accessToken ?? null;
    });
    if (!token) throw reconnect();
    return token;
  }
  private lending = (id: string, organizationId: string) => ({
    id,
    accessToken: { not: null },
    user: { suspendedAt: null, deletedAt: null, memberships: { some: { organizationId } } },
  });
  private forgotten = { accessToken: null, refreshToken: null, tokenExpiresAt: null };
  /** Runs a request as the GitHub user. When GitHub has withdrawn the token, it is forgotten and the user is told. */
  async as<T>(
    connection: { organizationId: string; githubAccountId: string | null },
    fn: (token: string) => Promise<T>,
  ): Promise<T> {
    const accountId = connection.githubAccountId;
    // Someone who left the organization, or was suspended, no longer lends it their view of GitHub.
    if (
      !accountId ||
      !(await this.db.githubAccount.count({ where: this.lending(accountId, connection.organizationId) }))
    )
      throw reconnect();
    const token = await this.token(accountId);
    try {
      return await fn(token);
    } catch (e) {
      if (!(e instanceof AppError) || (e.details as { github?: number } | undefined)?.github !== 401) throw e;
      await this.db.githubAccount.update({ where: { id: accountId }, data: this.forgotten });
      throw reconnect();
    }
  }
  /** Uses an installation for an organization. A working connection made by someone else is left as it is. */
  async connect(
    organizationId: string,
    accountId: string,
    installation: { id: number; account: { login: string } },
    replace: boolean,
  ) {
    const where = { organizationId_installationId: { organizationId, installationId: String(installation.id) } };
    const current = await this.db.repositoryConnection.findUnique({ where });
    const keep =
      !replace &&
      !!current?.githubAccountId &&
      !!(await this.db.githubAccount.count({ where: this.lending(current.githubAccountId, organizationId) }));
    return this.db.repositoryConnection.upsert({
      where,
      create: {
        organizationId,
        installationId: String(installation.id),
        accountLogin: installation.account.login,
        githubAccountId: accountId,
      },
      update: {
        accountLogin: installation.account.login,
        suspendedAt: null,
        ...(keep ? {} : { githubAccountId: accountId }),
      },
    });
  }
  /** Removes the account with every connection made through it, and withdraws the token at GitHub. */
  async disconnect(id: string) {
    const token = await this.token(id).catch(() => null);
    await this.db.githubAccount.delete({ where: { id } });
    if (token) await this.withdraw([token]);
  }
  /** Tokens to withdraw once a user is really gone. */
  async tokensOf(userId: string) {
    const accounts = await this.db.githubAccount.findMany({ where: { userId }, select: { id: true } });
    const tokens = await Promise.all(accounts.map((a) => this.token(a.id).catch(() => null)));
    return tokens.filter((t) => t !== null);
  }
  async withdraw(tokens: string[]) {
    for (const t of tokens)
      await this.github
        .revokeUserToken(t)
        .catch((e: Error) => log.warn({ err: e.message }, 'could not withdraw a GitHub token'));
  }
  /**
   * Removes a deleted user's accounts. Organizations that carry on keep their connections, so their repositories still
   * deploy, but somebody has to connect GitHub again before adding more.
   */
  async forget(tx: Tx, userId: string) {
    const mine = { githubAccount: { userId } };
    await tx.repositoryConnection.deleteMany({ where: { ...mine, organization: { deletedAt: { not: null } } } });
    await tx.repositoryConnection.updateMany({ where: mine, data: { githubAccountId: null } });
    await tx.githubAccount.deleteMany({ where: { userId } });
  }
  /** Sent by GitHub when a person withdraws access in their GitHub settings. */
  revoked = (githubId: string) =>
    this.db.githubAccount.updateMany({
      where: { githubId },
      data: this.forgotten satisfies Prisma.GithubAccountUpdateManyMutationInput,
    });
}
