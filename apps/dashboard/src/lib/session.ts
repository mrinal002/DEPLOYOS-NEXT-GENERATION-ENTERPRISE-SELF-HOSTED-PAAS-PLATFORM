import { defineStore } from 'pinia';
import type { Permission } from '@deployos/contracts';
import { get, post } from './api';
type Org = { id: string; name: string; slug: string; role: string; permissions: Permission[] };
export type Me = {
  id: string;
  email: string;
  name: string;
  isPlatformAdmin: boolean;
  emailVerified: boolean;
  githubLogin: string | null;
};
export const useSession = defineStore('session', {
  state: () => ({
    user: null as Me | null,
    organizations: [] as Org[],
    orgId: localStorage.getItem('org') ?? '',
    loaded: false,
  }),
  getters: { org: (s) => s.organizations.find((o) => o.id === s.orgId) ?? s.organizations[0] ?? null },
  actions: {
    async load() {
      try {
        const r = await get<{ user: Me; organizations: Org[] }>('/auth/me');
        this.user = r.user;
        this.organizations = r.organizations;
      } catch (e) {
        if ((e as { status?: number }).status !== 401) throw e;
        this.user = null;
      }
      this.loaded = true;
    },
    select(id: string) {
      this.orgId = id;
      localStorage.setItem('org', id);
    },
    can(p: Permission) {
      return !!this.org?.permissions.includes(p);
    },
    async logout() {
      await post('/auth/logout').catch(() => {});
      location.href = '/login';
    },
  },
});
