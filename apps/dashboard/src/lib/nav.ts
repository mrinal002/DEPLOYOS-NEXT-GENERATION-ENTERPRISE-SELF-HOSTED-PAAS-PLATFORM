import {
  Activity,
  Boxes,
  CreditCard,
  Database,
  Gauge,
  LayoutDashboard,
  Rocket,
  Server,
  Settings,
  Users,
} from 'lucide-vue-next';
/** `g` then this key opens the page. */
export const NAV = [
  { name: 'Overview', to: '/', icon: LayoutDashboard, key: 'o' },
  { name: 'Projects', to: '/projects', icon: Boxes, key: 'p' },
  { name: 'Deployments', to: '/deployments', icon: Rocket, key: 'd' },
  { name: 'Databases', to: '/databases', icon: Database, key: 'b' },
  { name: 'Monitoring', to: '/monitoring', icon: Activity, key: 'm' },
  { name: 'Infrastructure', to: '/infrastructure', icon: Gauge, key: 'i', admin: true },
  { name: 'Servers', to: '/servers', icon: Server, key: 's', admin: true },
  { name: 'Team', to: '/team', icon: Users, key: 't' },
  { name: 'Billing', to: '/billing', icon: CreditCard, key: 'l' },
  { name: 'Settings', to: '/settings', icon: Settings, key: 'e' },
] as { name: string; to: string; icon: typeof Activity; key: string; admin?: boolean }[];
