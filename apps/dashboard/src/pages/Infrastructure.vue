<script setup lang="ts">
import { computed } from 'vue';
import { mb } from '@/lib/format';
import { useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Empty from '@/ui/Empty.vue';
import Load from '@/ui/Load.vue';
import Meter from '@/ui/Meter.vue';
defineProps<{ title: string }>();
const q = useGet<any>('/servers', 10000);
const up = computed(() => q.data.value?.servers.filter((s: any) => s.status === 'ONLINE') ?? []);
const sum = (f: (s: any) => number) => up.value.reduce((n: number, s: any) => n + (f(s) || 0), 0);
const queue = (status: string, role?: string) =>
  q.data.value?.queue
    .filter((x: any) => x.status === status && (!role || x.role === role))
    .reduce((n: number, x: any) => n + x.count, 0) ?? 0;
const alerts = computed(() => {
  const out: string[] = [];
  for (const s of q.data.value?.servers ?? []) {
    if (s.status === 'OFFLINE') out.push(`${s.name} is offline.`);
    else {
      if (s.usage?.diskUsedMb / s.diskMb > 0.9) out.push(`${s.name} is almost out of disk space.`);
      if (s.usage?.memoryUsedMb / s.memoryMb > 0.9) out.push(`${s.name} is almost out of memory.`);
    }
  }
  if (q.data.value && !up.value.some((s: any) => s.roles.includes('build') && !s.draining))
    out.push('No server can build, so new deployments will wait.');
  if (q.data.value && !up.value.some((s: any) => s.roles.includes('runtime') && !s.draining))
    out.push('No server can run apps, so new deployments will fail.');
  return out;
});
</script>
<template>
  <div class="mb-6 flex items-center justify-between">
    <h1>{{ title }}</h1>
    <Btn to="/admin/servers">Manage servers</Btn>
  </div>
  <Load :q="q" v-slot="{ data }"
    ><Empty v-if="!data.servers.length" title="No servers connected"
      >DeployOS needs at least one server to build and run apps.<template #action
        ><Btn kind="primary" to="/admin/servers">Add a server</Btn></template
      ></Empty
    >
    <template v-else>
      <ul v-if="alerts.length" role="alert" class="mb-6 grid gap-1 rounded-lg border border-[var(--warn-dot)] p-4">
        <li v-for="a in alerts" :key="a">{{ a }}</li>
      </ul>
      <section class="panel mb-6 grid gap-6 p-5 sm:grid-cols-3">
        <Meter
          label="CPU"
          :used="sum((s) => (s.usage?.cpuPercent * s.cpus) / 100)"
          :total="sum((s) => s.cpus)"
          :text="`${sum((s) => (s.usage?.cpuPercent * s.cpus) / 100).toFixed(1)} of ${sum((s) => s.cpus)} cores`"
        /><Meter
          label="Memory"
          :used="sum((s) => s.usage?.memoryUsedMb)"
          :total="sum((s) => s.memoryMb)"
          :text="`${mb(sum((s) => s.usage?.memoryUsedMb))} of ${mb(sum((s) => s.memoryMb))}`"
        /><Meter
          label="Disk"
          :used="sum((s) => s.usage?.diskUsedMb)"
          :total="sum((s) => s.diskMb)"
          :text="`${mb(sum((s) => s.usage?.diskUsedMb))} of ${mb(sum((s) => s.diskMb))}`"
        />
      </section>
      <dl class="panel grid grid-cols-2 divide-x divide-y sm:grid-cols-4 sm:divide-y-0">
        <div
          v-for="[k, v] in [
            ['Servers online', `${up.length} of ${data.servers.length}`],
            ['App containers', sum((s) => s.containers)],
            ['Tasks running', queue('LEASED')],
            ['Builds waiting', queue('PENDING', 'build')],
          ]"
          :key="k"
          class="p-4"
        >
          <dt class="text-xs text-ink-2">{{ k }}</dt>
          <dd class="mt-1 text-lg font-semibold tabular-nums">{{ v }}</dd>
        </div>
      </dl>
    </template></Load
  >
</template>
