<script setup lang="ts">
import { useInfiniteQuery } from '@tanstack/vue-query';
import { computed, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { get, query } from '@/lib/api';
import { useSession } from '@/lib/session';
import { useAction } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Load from '@/ui/Load.vue';
import State from '@/ui/State.vue';
import type { List } from './lists';
const p = defineProps<{ list: List; fixed?: Record<string, string> }>();
const s = useSession(),
  typed = ref(''),
  q = ref(''),
  status = ref(''),
  chosen = ref<{ row: any; action: NonNullable<List['actions']>[number] } | null>(null);
let typing: ReturnType<typeof setTimeout>;
watch(typed, (v) => {
  clearTimeout(typing);
  typing = setTimeout(() => (q.value = v.trim()), 300);
});
const rows = useInfiniteQuery<any>({
  queryKey: computed(() => ['get', p.list.path, p.fixed, q.value, status.value]),
  initialPageParam: '',
  refetchInterval: 15000,
  getNextPageParam: (l: any) => l.nextCursor ?? undefined,
  queryFn: ({ pageParam }) =>
    get(`${p.list.path}${query({ ...p.fixed, q: q.value, status: status.value, cursor: pageParam, limit: 50 })}`),
});
const pages = computed(() => (rows.data.value as any)?.pages ?? []),
  items = computed<any[]>(() => pages.value.flatMap((x: any) => x.items));
const actions = computed(() => (p.list.actions ?? []).filter((a) => s.admin(a.need)));
const run = useAction(() => chosen.value!.action.run(chosen.value!.row), {
  done: () => chosen.value!.action.done,
  then: () => {
    chosen.value = null;
  },
});
</script>
<template>
  <div class="mb-4 flex flex-wrap gap-2">
    <input
      v-if="list.search"
      v-model="typed"
      class="input max-w-72"
      type="search"
      :placeholder="list.search"
      :aria-label="`Search ${list.title}: ${list.search}`"
    /><select v-if="list.filters" v-model="status" class="input w-auto" aria-label="Filter">
      <option value="">All</option>
      <option v-for="[v, n] in list.filters" :key="v" :value="v">{{ n }}</option></select
    ><slot name="tools" />
  </div>
  <Load :q="rows as any"
    ><p v-if="list.total && pages[0]" class="mb-3 text-ink-2">{{ list.total(pages[0]) }}</p>
    <p v-if="!items.length" class="panel p-6 text-ink-2">{{ list.empty }}</p>
    <div v-else class="panel overflow-x-auto">
      <table class="w-full">
        <thead>
          <tr class="border-b">
            <th v-for="c in list.columns" :key="c.name" class="th">{{ c.name }}</th>
            <th v-if="actions.length" class="th"><span class="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in items" :key="r.id" class="border-b last:border-0">
            <td v-for="c in list.columns" :key="c.name" class="td max-w-80">
              <State v-if="c.state" :value="c.state(r)" /><template v-else
                ><RouterLink v-if="c.to?.(r)" class="link block truncate" :to="c.to(r)!">{{ c.text!(r) }}</RouterLink
                ><span v-else class="block truncate tabular-nums" :title="String(c.text!(r) ?? '')">{{
                  c.text!(r)
                }}</span
                ><span v-if="c.sub?.(r)" class="block truncate text-xs text-ink-2">{{ c.sub(r) }}</span></template
              >
            </td>
            <td v-if="actions.length" class="td text-right whitespace-nowrap">
              <template v-for="a in actions" :key="a.name"
                ><Btn v-if="!a.show || a.show(r)" small kind="quiet" @click="chosen = { row: r, action: a }">{{
                  a.name
                }}</Btn></template
              >
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <Btn v-if="rows.hasNextPage.value" class="mt-4" :busy="rows.isFetchingNextPage.value" @click="rows.fetchNextPage()"
      >Load more</Btn
    ></Load
  >
  <Confirm
    :open="!!chosen"
    :title="chosen?.action.title(chosen.row) ?? ''"
    :text="chosen?.action.text ?? ''"
    :action="chosen?.action.name ?? ''"
    :confirm="chosen?.action.confirm?.(chosen.row)"
    :busy="run.isPending.value"
    @update:open="chosen = null"
    @yes="run.mutate()"
  />
</template>
