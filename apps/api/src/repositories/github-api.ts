import { Injectable } from '@nestjs/common';
import jwt from 'jsonwebtoken';
import { Config } from '../core/config.js';
import { AppError } from '../core/http.js';
import { Db, log } from '../core/infra.js';

export type UserTokens = { accessToken: string; refreshToken: string | null; expiresAt: Date | null };
type TokenResponse = { access_token?: string; refresh_token?: string; expires_in?: number };
type Installation = { id: number; account: { login: string } };
export type GithubRepo = {
  full_name: string;
  clone_url: string;
  default_branch: string;
  private: boolean;
  pushed_at: string | null;
  description: string | null;
};

@Injectable()
export class GithubApi {
  constructor(
    private config: Config,
    private db: Db,
  ) {}
  assertReady() {
    if (!this.config.githubReady)
      throw new AppError(501, 'GITHUB_NOT_CONFIGURED', 'The GitHub App is not configured on this server');
  }
  private async call<T>(
    token: string,
    path: string,
    init: { method?: string; body?: unknown; scheme?: string } = {},
  ): Promise<T> {
    const res = await fetch(path.startsWith('http') ? path : `${this.config.GITHUB_API_URL}${path}`, {
      method: init.method ?? 'GET',
      signal: AbortSignal.timeout(10000),
      body: init.body ? JSON.stringify(init.body) : undefined,
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'DeployOS',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
    }).catch(() => {
      throw new AppError(502, 'GITHUB_UNREACHABLE', 'GitHub could not be reached. Try again.');
    });
    if (!res.ok) {
      log.warn({ status: res.status, path: path.split('?')[0] }, 'github request failed');
      throw new AppError(
        res.status === 404 ? 404 : 502,
        'GITHUB_ERROR',
        res.status === 404
          ? 'GitHub could not find that, or the app has no access to it'
          : `GitHub returned an error (${res.status})`,
        { github: res.status },
      );
    }
    return (res.status === 204 ? undefined : await res.json()) as T;
  }
  private appJwt() {
    this.assertReady();
    return jwt.sign(
      {
        iss: this.config.GITHUB_APP_ID,
        iat: Math.floor(Date.now() / 1000) - 60,
        exp: Math.floor(Date.now() / 1000) + 540,
      },
      this.config.GITHUB_PRIVATE_KEY!,
      { algorithm: 'RS256' },
    );
  }
  /** Creates a token for one repository. GitHub expires it after an hour and it is never stored. */
  async repositoryToken(
    installationId: string,
    fullName?: string,
    permissions: Record<string, string> = { contents: 'read' },
  ) {
    const r = await this.call<{ token: string }>(this.appJwt(), `/app/installations/${installationId}/access_tokens`, {
      method: 'POST',
      body: { ...(fullName ? { repositories: [fullName.split('/')[1]] } : {}), permissions },
    });
    return r.token;
  }
  private async userToken(grant: Record<string, string>): Promise<UserTokens | null> {
    const res = await fetch(`${this.config.GITHUB_WEB_URL}/login/oauth/access_token`, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: this.config.GITHUB_CLIENT_ID,
        client_secret: this.config.GITHUB_CLIENT_SECRET,
        ...grant,
      }),
    }).catch(() => null);
    if (!res || res.status >= 500)
      throw new AppError(502, 'GITHUB_UNREACHABLE', 'GitHub could not be reached. Try again.');
    const b = (await res.json()) as TokenResponse;
    return b.access_token
      ? {
          accessToken: b.access_token,
          refreshToken: b.refresh_token ?? null,
          expiresAt: b.expires_in ? new Date(Date.now() + b.expires_in * 1000) : null,
        }
      : null;
  }
  async exchangeCode(code: string) {
    const t = await this.userToken({ code });
    if (!t) throw new AppError(401, 'GITHUB_DENIED', 'GitHub did not accept the sign-in');
    return t;
  }
  /** Returns null when GitHub refuses, which means the person has to connect again. */
  refreshUserToken = (refreshToken: string) =>
    this.userToken({ grant_type: 'refresh_token', refresh_token: refreshToken });
  async revokeUserToken(token: string) {
    const res = await fetch(`${this.config.GITHUB_API_URL}/applications/${this.config.GITHUB_CLIENT_ID}/token`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(10000),
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'DeployOS',
        'content-type': 'application/json',
        authorization: `Basic ${Buffer.from(`${this.config.GITHUB_CLIENT_ID}:${this.config.GITHUB_CLIENT_SECRET}`).toString('base64')}`,
      },
      body: JSON.stringify({ access_token: token }),
    });
    if (!res.ok && res.status !== 404 && res.status !== 422) throw new Error(`GitHub returned ${res.status}`);
  }
  async identity(token: string) {
    const u = await this.call<{ id: number; login: string }>(token, '/user');
    return { id: String(u.id), login: u.login };
  }
  async userProfile(token: string) {
    const [u, emails] = await Promise.all([
      this.call<{ id: number; login: string; name: string | null }>(token, '/user'),
      this.call<{ email: string; primary: boolean; verified: boolean }[]>(token, '/user/emails'),
    ]);
    const email = emails.find((e) => e.primary && e.verified)?.email;
    if (!email) throw new AppError(403, 'GITHUB_EMAIL', 'Your GitHub account needs a verified primary email');
    return { id: String(u.id), login: u.login, name: u.name ?? u.login, email: email.toLowerCase() };
  }
  userInstallations = async (token: string) =>
    (await this.call<{ installations: Installation[] }>(token, '/user/installations?per_page=100')).installations;
  /** Repositories of an installation that this person can see. The installation itself may reach many more. */
  async userRepos(token: string, installationId: string, page: number) {
    const r = await this.call<{ total_count: number; repositories: GithubRepo[] }>(
      token,
      `/user/installations/${encodeURIComponent(installationId)}/repositories?per_page=100&page=${page}`,
    );
    return { total: r.total_count, items: r.repositories };
  }
  userRepo = (token: string, fullName: string) => this.call<GithubRepo>(token, `/repos/${fullName}`);
  async repo(installationId: string, fullName: string) {
    return this.call<GithubRepo>(
      await this.repositoryToken(installationId, fullName, { metadata: 'read' }),
      `/repos/${fullName}`,
    );
  }
  async branches(installationId: string, fullName: string) {
    return (
      await this.call<{ name: string; commit: { sha: string } }[]>(
        await this.repositoryToken(installationId, fullName),
        `/repos/${fullName}/branches?per_page=100`,
      )
    ).map((b) => ({ name: b.name, sha: b.commit.sha }));
  }
  async commits(installationId: string, fullName: string, branch: string) {
    const rows = await this.call<
      { sha: string; commit: { message: string; author: { name: string; date: string } | null } }[]
    >(
      await this.repositoryToken(installationId, fullName),
      `/repos/${fullName}/commits?sha=${encodeURIComponent(branch)}&per_page=30`,
    );
    return rows.map((c) => ({
      sha: c.sha,
      message: c.commit.message.split('\n')[0],
      author: c.commit.author?.name ?? null,
      date: c.commit.author?.date ?? null,
    }));
  }
  async setStatus(
    installationId: string,
    fullName: string,
    sha: string,
    state: 'pending' | 'success' | 'failure',
    description: string,
    targetUrl: string,
    context: string,
  ) {
    const token = await this.repositoryToken(installationId, fullName, { statuses: 'write' });
    await this.call(token, `/repos/${fullName}/statuses/${sha}`, {
      method: 'POST',
      body: { state, description: description.slice(0, 140), target_url: targetUrl, context },
    });
  }
}
