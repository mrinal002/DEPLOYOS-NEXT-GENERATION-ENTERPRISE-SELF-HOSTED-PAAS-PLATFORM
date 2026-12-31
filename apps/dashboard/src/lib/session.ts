import { defineStore } from 'pinia';
import type { AdminPermission, Permission } from '@deployos/contracts';
import { get, post, signedIn } from './api';
type Org = { id: string; name: string; slug: string; role: string; suspended: boolean; permissions: Permission[] };
export type Me = {
  id: string;
  email: string;
  name: string;
  isPlatformAdmin: boolean;
  isSuperAdmin: boolean;
  adminPermissions: AdminPermission[];
  hasPassword: boolean;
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
        signedIn.value = true;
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
    admin(p: AdminPermission) {
      return !!this.user?.isPlatformAdmin && this.user.adminPermissions.includes(p);
    },
    async logout() {
      signedIn.value = false;
      await post('/auth/logout').catch(() => {});
      location.href = '/login';
    },
  },
});
