<script setup lang="ts">
import { Plus } from 'lucide-vue-next';
import { computed, defineAsyncComponent } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import { post } from '@/lib/api';
import { toast } from 'vue-sonner';
import Btn from '@/ui/Btn.vue';
import Load from '@/ui/Load.vue';
import Tabs from '@/ui/Tabs.vue';
import NotFound from './NotFound.vue';
const route = useRoute(),
  router = useRouter(),
  s = useSession(),
  id = computed(() => String(route.params.id)),
  tab = computed(() => String(route.params.tab || 'overview'));
const q = useGet<any>(() => `/projects/${id.value}`, 15000);
const deployAll = useAction(() => post(`/projects/${id.value}/deploy`), {
  then: (r) => {
    for (const e of r.errors) toast.error(e);
    if (r.deployments.length) toast.success(`${r.deployments.length} deployments started`);
  },
});
const TABS: Record<string, any> = {
  overview: ['Overview', defineAsyncComponent(() => import('./project/Services.vue'))],
  architecture: ['Architecture', defineAsyncComponent(() => import('./project/Architecture.vue'))],
  services: ['Services', defineAsyncComponent(() => import('./project/Services.vue'))],
  deployments: ['Deployments', defineAsyncComponent(() => import('./project/Deployments.vue'))],
  variables: ['Variables', defineAsyncComponent(() => import('./project/Variables.vue'))],
  domains: ['Domains', defineAsyncComponent(() => import('./project/Domains.vue'))],
  metrics: ['Metrics', defineAsyncComponent(() => import('./project/Metrics.vue'))],
  logs: ['Logs', defineAsyncComponent(() => import('./project/Logs.vue'))],
  volumes: ['Volumes', defineAsyncComponent(() => import('./project/Volumes.vue'))],
  settings: ['Settings', defineAsyncComponent(() => import('./project/Settings.vue'))],
};
const env = computed(
  () => q.data.value?.environments.find((e: any) => e.id === route.query.env) ?? q.data.value?.environments[0],
);
const pick = (e: Event) => router.replace({ query: { env: (e.target as HTMLSelectElement).value } });
const tabs = computed(() =>
  Object.entries(TABS).map(([k, [name]]) => ({
    name,
    to: k === 'overview' ? `/projects/${id.value}` : `/projects/${id.value}/${k}`,
  })),
);
</script>
<template>
  <Load :q="q" v-slot="{ data: p }">
    <div class="mb-4 flex flex-wrap items-center gap-3">
      <div class="min-w-0 flex-1">
        <h1 class="truncate">{{ p.name }}</h1>
        <p v-if="p.description" class="text-ink-2">{{ p.description }}</p>
      </div>
      <select
        v-if="p.environments.length > 1"
        class="input w-auto"
        aria-label="Environment"
        :value="env.id"
        @change="pick"
      >
        <option v-for="e in p.environments" :key="e.id" :value="e.id">{{ e.name }}</option></select
      ><Btn
        v-if="s.can('deployment.create') && env.isProduction && p.services.length > 1"
        :busy="deployAll.isPending.value"
        @click="deployAll.mutate()"
        >Deploy all</Btn
      ><Btn v-if="s.can('service.write')" kind="primary" :to="`/projects/${id}/new`"
        ><Plus class="size-4" />New service</Btn
      >
    </div>
    <p v-if="p.deploymentsPaused" role="status" class="panel mb-4 p-4 text-warn">
      New deployments are paused, so nothing here can be deployed. An administrator can turn this off under
      Administration → Platform Settings → Pause all new deployments.
    </p>
    <Tabs :tabs="tabs" label="Project" class="mb-6" />
    <component
      :is="TABS[tab][1]"
      v-if="TABS[tab]"
      :key="tab"
      :project="p"
      :env="env"
      :full="tab === 'services'"
    /><NotFound v-else />
  </Load>
</template>
