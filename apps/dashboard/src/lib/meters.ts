import { bytes } from './format';
const n = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 1 });
/** What is measured each month, in units people know. */
export const METERS = [
  { key: 'cpu_seconds', name: 'CPU', show: (v: number) => `${n(v / 3600)} core hours` },
  { key: 'memory_mb_hours', name: 'Memory', show: (v: number) => `${n(v / 1024)} GB hours` },
  { key: 'storage_mb_hours', name: 'Storage', show: (v: number) => `${n(v / 1024)} GB hours` },
  { key: 'network_egress_bytes', name: 'Bandwidth', show: (v: number) => bytes(v) },
  { key: 'build_seconds', name: 'Builds', show: (v: number) => `${n(v / 60)} minutes` },
  { key: 'deployments', name: 'Deployments', show: (v: number) => n(v) },
];
