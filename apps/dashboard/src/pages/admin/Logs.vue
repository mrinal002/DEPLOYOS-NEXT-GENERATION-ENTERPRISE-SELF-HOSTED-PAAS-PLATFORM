<script setup lang="ts">
import { reactive, ref } from 'vue';
import { get, query } from '@/lib/api';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Field from '@/ui/Field.vue';
const f = reactive({ find: '', organizationId: '', kind: '', q: '' }),
  lines = ref<any[] | null>(null),
  more = ref(false);
const orgs = useGet<any>(() => `/admin/organizations?limit=50&q=${encodeURIComponent(f.find)}`);
const load = useAction(
  (older: boolean) =>
    get(
      `/admin/logs${query({ organizationId: f.organizationId, kind: f.kind, q: f.q, limit: 200, before: older ? lines.value?.at(-1)?.id : '' })}`,
    ),
  {
    then: (r, older) => {
      lines.value = older ? [...(lines.value ?? []), ...r.items] : r.items;
      more.value = r.hasMore;
    },
  },
);
</script>
<template>
  <h1 class="mb-2">Logs</h1>
  <p class="mb-6 max-w-prose text-ink-2">
    Logs belong to the organization. Every search is recorded in the platform's audit log and in theirs.
  </p>
  <form class="panel mb-6 grid gap-4 p-5 sm:grid-cols-4" @submit.prevent="load.mutate(false)">
    <Field v-slot="x" label="Find organization"
      ><input :id="x.id" v-model="f.find" class="input" type="search" placeholder="Name or owner email" /></Field
    ><Field v-slot="x" label="Organization"
      ><select :id="x.id" v-model="f.organizationId" class="input" required>
        <option v-for="o in orgs.data.value?.items" :key="o.id" :value="o.id">
          {{ o.name }} ({{ o.owner?.email }})
        </option>
      </select></Field
    ><Field v-slot="x" label="Type"
      ><select :id="x.id" v-model="f.kind" class="input">
        <option value="">Any</option>
        <option value="BUILD">Build</option>
        <option value="RUNTIME">Runtime</option>
      </select></Field
    ><Field v-slot="x" label="Contains"><input :id="x.id" v-model="f.q" class="input" type="search" /></Field
    ><Btn class="justify-self-start" type="submit" kind="primary" :busy="load.isPending.value">Search</Btn>
  </form>
  <p v-if="lines && !lines.length" class="panel p-6 text-ink-2">No lines match.</p>
  <div
    v-else-if="lines"
    class="overflow-x-auto rounded-lg border bg-[var(--log-bg)] p-4 font-mono text-xs leading-5 text-[var(--log-ink)]"
  >
    <div v-for="l in lines" :key="l.id" class="flex gap-4">
      <time class="shrink-0 opacity-50">{{ new Date(l.ts).toLocaleString([], { hour12: false }) }}</time><span
        class="shrink-0 opacity-70"
        >{{ l.service }}</span
      ><span class="min-w-0 break-words whitespace-pre-wrap">{{ l.message }}</span>
    </div>
  </div>
  <Btn v-if="more" class="mt-4" :busy="load.isPending.value" @click="load.mutate(true)">Load older lines</Btn>
</template>
