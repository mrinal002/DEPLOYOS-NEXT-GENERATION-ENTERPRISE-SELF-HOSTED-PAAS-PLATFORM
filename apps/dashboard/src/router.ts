import { createRouter, createWebHistory } from 'vue-router';
import { get } from './lib/api';
import { ADMIN_NAV } from './lib/nav';
import { useSession } from './lib/session';
const admin = (path: string, component: () => Promise<any>, props?: object) => ({
  path: `admin${path}`,
  component,
  props,
  meta: { admin: true },
});
const auth = (path: string, mode: string) => ({
  path,
  component: () => import('./pages/Auth.vue'),
  props: { mode },
  meta: { public: true },
});
export const router = createRouter({
  history: createWebHistory(),
  scrollBehavior: (_t, _f, saved) => saved ?? { top: 0 },
  routes: [
    auth('/login', 'login'),
    auth('/register', 'register'),
    auth('/setup', 'setup'),
    auth('/forgot-password', 'forgot'),
    auth('/reset-password', 'reset'),
    auth('/verify-email', 'verify'),
    {
      path: '/',
      component: () => import('./pages/Shell.vue'),
      children: [
        { path: '', component: () => import('./pages/Overview.vue') },
        { path: 'invite', component: () => import('./pages/Invite.vue') },
        { path: 'projects', component: () => import('./pages/Projects.vue') },
        { path: 'new', component: () => import('./pages/NewService.vue') },
        { path: 'projects/:id/new', component: () => import('./pages/NewService.vue') },
        { path: 'projects/:id/:tab?', component: () => import('./pages/Project.vue') },
        { path: 'services/:id/:tab?', component: () => import('./pages/Service.vue') },
        { path: 'deployments', component: () => import('./pages/Deployments.vue') },
        { path: 'deployments/:id', component: () => import('./pages/Deployment.vue') },
        { path: 'infrastructure', redirect: '/admin/monitoring' },
        { path: 'servers', redirect: '/admin/servers' },
        { path: 'github', component: () => import('./pages/Github.vue') },
        { path: 'domains', component: () => import('./pages/Domains.vue') },
        { path: 'storage', component: () => import('./pages/Storage.vue') },
        { path: 'account/:tab?', component: () => import('./pages/Account.vue') },
        { path: 'databases', component: () => import('./pages/Databases.vue') },
        { path: 'databases/:id', component: () => import('./pages/Database.vue') },
        { path: 'monitoring', component: () => import('./pages/Monitoring.vue') },
        { path: 'team', component: () => import('./pages/Team.vue') },
        { path: 'usage', component: () => import('./pages/Usage.vue') },
        { path: 'billing', redirect: '/usage' },
        { path: 'settings/git', redirect: (to) => ({ path: '/github', query: to.query }) },
        { path: 'settings/tokens', redirect: '/account/tokens' },
        { path: 'settings/sessions', redirect: '/account/sessions' },
        { path: 'settings/:tab?', component: () => import('./pages/Settings.vue') },
        admin('', () => import('./pages/admin/Dashboard.vue')),
        admin('/users', () => import('./pages/admin/Users.vue')),
        admin('/users/:id', () => import('./pages/admin/User.vue')),
        admin('/administrators', () => import('./pages/admin/Administrators.vue')),
        admin('/organizations/:id', () => import('./pages/admin/Organization.vue')),
        admin('/workers', () => import('./pages/admin/Workers.vue')),
        admin('/servers', () => import('./pages/Servers.vue'), { role: 'runtime' }),
        admin('/monitoring', () => import('./pages/admin/Monitoring.vue')),
        admin('/logs', () => import('./pages/admin/Logs.vue')),
        admin('/usage', () => import('./pages/admin/Usage.vue')),
        admin('/plans', () => import('./pages/admin/Plans.vue')),
        admin('/billing', () => import('./pages/admin/Billing.vue')),
        admin('/notifications', () => import('./pages/admin/Notifications.vue')),
        admin('/settings', () => import('./pages/admin/Settings.vue')),
        {
          path: 'admin/:section',
          component: () => import('./pages/admin/List.vue'),
          props: true,
          meta: { admin: true },
        },
        { path: ':rest(.*)', component: () => import('./pages/NotFound.vue') },
      ],
    },
  ],
});
router.beforeEach(async (to) => {
  const s = useSession();
  if (!s.loaded) await s.load().catch(() => {});
  if (to.meta.public) return s.user && to.path !== '/verify-email' ? '/' : true;
  if (s.user && to.meta.admin) {
    // Opens the first page this administrator may see when the one asked for is closed to them.
    const page = ADMIN_NAV.filter((n) => to.path === n.to || to.path.startsWith(`${n.to}/`)).at(-1);
    if (!page || s.admin(page.need)) return s.user.isPlatformAdmin || '/';
    const first = ADMIN_NAV.find((n) => s.admin(n.need));
    return to.path === '/admin' && first ? first.to : '/';
  }
  if (s.user) return true;
  const status = await get('/auth/status').catch(() => null);
  return status?.setupRequired ? '/setup' : { path: '/login', query: to.fullPath === '/' ? {} : { next: to.fullPath } };
});
