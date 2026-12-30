<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { ago } from '@/lib/format';
import { isBusy, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import DeployRow from '@/ui/DeployRow.vue';
import Empty from '@/ui/Empty.vue';
import State from '@/ui/State.vue';
const p = defineProps<{ project: any; env: any; full?: boolean }>();
const recent = useGet<any>(
  () =>
    p.full
      ? null
      : `/deployments?organizationId=${p.project.organizationId}&projectId=${p.project.id}&environmentId=${p.env.id}&limit=5`,
  15000,
);
const rows = computed(() =>
  p.project.services.map((s: any) => {
    const live = s.targets.find((t: any) => t.environmentId === p.env.id)?.activeDeploymentId,
      last = s.deployments[0];
    return {
      ...s,
      last,
      state:
        last && isBusy(last.state)
          ? last.state
          : live
            ? 'ACTIVE'
            : last
              ? last.state === 'FAILED'
                ? 'FAILED'
                : 'STOPPED'
              : 'NEVER',
      host: s.domains
        .filter((d: any) => d.environmentId === p.env.id)
        .sort((a: any, b: any) => a.isPlatform - b.isPlatform)[0]?.hostname,
    };
  }),
);
const databases = computed(() => p.project.databases.filter((d: any) => d.environmentId === p.env.id));
</script>
<template>
  <Empty v-if="!rows.length" title="Add your first service"
    >A service is one app built from a Git repository.<template #action
      ><Btn kind="primary" :to="`/projects/${project.id}/new`">New service</Btn></template
    ></Empty
  >
  <div v-else class="panel overflow-hidden">
    <RouterLink
      v-for="s in rows"
      :key="s.id"
      :to="{ path: `/services/${s.id}`, query: { env: env.id } }"
      class="row grid grid-cols-[1fr_auto] hover:bg-sunken sm:grid-cols-[1fr_1fr_auto_7rem]"
      ><span class="min-w-0"
        ><span class="block truncate font-medium">{{ s.name }}</span
        ><span class="block truncate text-xs text-ink-2">{{ s.repositoryName }} · {{ s.branch }}</span></span
      ><span class="hidden truncate font-mono text-xs text-ink-2 sm:block">{{
        s.host ?? (s.isPublic ? '' : 'Private')
      }}</span
      ><State :value="s.state" /><span class="hidden text-right text-xs text-ink-2 sm:block">{{
        s.last ? ago(s.last.createdAt) : ''
      }}</span></RouterLink
    >
  </div>
  <template v-if="!full">
    <template v-if="databases.length"
      ><h2 class="mt-8 mb-3">Databases</h2>
      <div class="panel overflow-hidden">
        <RouterLink
          v-for="d in databases"
          :key="d.id"
          :to="`/databases/${d.id}`"
          class="row justify-between hover:bg-sunken"
          ><span class="font-medium"
            >{{ d.name }} <span class="font-normal text-ink-2">{{ d.engine }}</span></span
          ><State :value="d.status"
        /></RouterLink></div
    ></template>
    <template v-if="recent.data.value?.items.length"
      ><h2 class="mt-8 mb-3">Recent deployments</h2>
      <div class="panel overflow-hidden">
        <DeployRow v-for="d in recent.data.value.items" :key="d.id" :d="d" service /></div
    ></template>
  </template>
</template>
