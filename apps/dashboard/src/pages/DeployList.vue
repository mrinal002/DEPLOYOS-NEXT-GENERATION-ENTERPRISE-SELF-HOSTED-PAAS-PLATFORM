<script setup lang="ts">
import { useInfiniteQuery } from '@tanstack/vue-query';
import { computed, ref } from 'vue';
import { get, query } from '@/lib/api';
import { label } from '@/lib/format';
import Btn from '@/ui/Btn.vue';
import DeployRow from '@/ui/DeployRow.vue';
import Empty from '@/ui/Empty.vue';
import Load from '@/ui/Load.vue';
const p = defineProps<{ organization: string; project?: string; service?: string; environment?: string }>();
const state = ref('');
const q = useInfiniteQuery<any>({
  queryKey: computed(() => ['get', 'deployments', p.organization, p.project, p.service, p.environment, state.value]),
  initialPageParam: '',
  refetchInterval: 15000,
  getNextPageParam: (l: any) => l.nextCursor ?? undefined,
  queryFn: ({ pageParam }) =>
    get(
      `/deployments${query({ organizationId: p.organization, projectId: p.project, serviceId: p.service, environmentId: p.environment, state: state.value, cursor: pageParam, limit: 30 })}`,
    ),
});
const items = computed(() => (q.data.value as any)?.pages.flatMap((x: any) => x.items) ?? []);
</script>
<template>
  <select v-model="state" class="input mb-4 w-auto" aria-label="Status">
    <option value="">Any status</option>
    <option v-for="s in ['ACTIVE', 'BUILDING', 'FAILED', 'CANCELLED', 'STOPPED']" :key="s" :value="s">
      {{ s === 'ACTIVE' ? 'Live' : label(s) }}
    </option>
  </select>
  <Load :q="q as any"
    ><Empty v-if="!items.length" :title="state ? 'No deployments with this status' : 'No deployments yet'">{{
      state
        ? 'Choose another status to see more.'
        : 'Deployments appear here when you deploy a service or push to its branch.'
    }}</Empty>
    <div v-else class="panel overflow-hidden">
      <DeployRow v-for="d in items" :key="d.id" :d="d" :service="!service" />
    </div>
    <Btn v-if="q.hasNextPage.value" class="mt-4" :busy="q.isFetchingNextPage.value" @click="q.fetchNextPage()"
      >Load more</Btn
    ></Load
  >
</template>
