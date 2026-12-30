import { createRouter, createWebHistory } from 'vue-router';
import { get } from './lib/api';
import { useSession } from './lib/session';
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
        { path: 'projects/:id/new', component: () => import('./pages/NewService.vue') },
        { path: 'projects/:id/:tab?', component: () => import('./pages/Project.vue') },
        { path: 'services/:id/:tab?', component: () => import('./pages/Service.vue') },
        { path: 'deployments', component: () => import('./pages/Deployments.vue') },
        { path: 'deployments/:id', component: () => import('./pages/Deployment.vue') },
        { path: 'infrastructure', component: () => import('./pages/Infrastructure.vue') },
        { path: 'servers', component: () => import('./pages/Servers.vue') },
        { path: 'databases', component: () => import('./pages/Databases.vue') },
        { path: 'databases/:id', component: () => import('./pages/Database.vue') },
        { path: 'monitoring', component: () => import('./pages/Monitoring.vue') },
        { path: 'team', component: () => import('./pages/Team.vue') },
        { path: 'billing', component: () => import('./pages/Billing.vue') },
        { path: 'settings/:tab?', component: () => import('./pages/Settings.vue') },
        { path: ':rest(.*)', component: () => import('./pages/NotFound.vue') },
      ],
    },
  ],
});
router.beforeEach(async (to) => {
  const s = useSession();
  if (!s.loaded) await s.load().catch(() => {});
  if (to.meta.public) return s.user && to.path !== '/verify-email' ? '/' : true;
  if (s.user) return true;
  const status = await get('/auth/status').catch(() => null);
  return status?.setupRequired ? '/setup' : { path: '/login', query: to.fullPath === '/' ? {} : { next: to.fullPath } };
});
