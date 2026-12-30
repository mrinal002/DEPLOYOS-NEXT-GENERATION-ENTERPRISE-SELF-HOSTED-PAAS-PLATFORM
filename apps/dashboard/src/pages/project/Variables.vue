<script setup lang="ts">
import { Eye, Trash2 } from 'lucide-vue-next';
import { computed, reactive, ref } from 'vue';
import { del, get, post } from '@/lib/api';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Empty from '@/ui/Empty.vue';
import Field from '@/ui/Field.vue';
import Load from '@/ui/Load.vue';
import Modal from '@/ui/Modal.vue';
const p = defineProps<{ project: any; env: any; service?: any }>();
const s = useSession(),
  base = computed(() => `/projects/${p.project.id}/variables`);
const q = useGet<any[]>(
  () => `${base.value}?environmentId=${p.env.id}${p.service ? `&serviceId=${p.service.id}` : ''}`,
);
const f = reactive({ key: '', value: '', isSecret: true, everywhere: false }),
  dotenv = ref(''),
  adding = ref(false),
  importing = ref(false),
  shown = reactive<Record<string, string>>({}),
  doomed = ref<any>(null);
const scope = () => ({ serviceId: p.service?.id ?? null, environmentId: f.everywhere ? null : p.env.id });
const save = useAction(
  () => post(base.value, { ...scope(), variables: [{ key: f.key, value: f.value, isSecret: f.isSecret }] }),
  {
    done: 'Saved. Deploy again to use it.',
    then: () => {
      adding.value = false;
      Object.assign(f, { key: '', value: '' });
    },
  },
);
const bring = useAction(() => post(`${base.value}/import`, { ...scope(), dotenv: dotenv.value }), {
  done: (r) => `Imported ${r.imported} variables. Deploy again to use them.`,
  then: () => {
    importing.value = false;
    dotenv.value = '';
  },
});
const drop = useAction((id: string) => del(`/variables/${id}`), {
  done: 'Deleted',
  then: () => {
    doomed.value = null;
  },
});
const reveal = useAction(async (id: string) => {
  shown[id] = (await get(`/variables/${id}/value`)).value;
  setTimeout(() => delete shown[id], 20000);
});
const download = useAction(async () => {
  const r = await get(`${base.value}/export?serviceId=${p.service.id}&environmentId=${p.env.id}`);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([r.dotenv]));
  a.download = `${p.service.slug}.env`;
  a.click();
  URL.revokeObjectURL(a.href);
});
const where = (v: any) =>
  `${v.serviceId ? 'This service' : 'Whole project'}, ${v.environmentId ? p.env.name : 'all environments'}`;
</script>
<template>
  <div class="mb-4 flex flex-wrap items-center gap-2">
    <p class="mr-auto max-w-prose text-ink-2">
      Variables reach your app the next time it deploys. Use
      <code class="font-mono text-xs">${<span />{database.URL}}</code> to link a database.
    </p>
    <template v-if="s.can('variable.write')"
      ><Btn v-if="service && s.can('variable.reveal')" :busy="download.isPending.value" @click="download.mutate()"
        >Export</Btn
      ><Btn @click="importing = true">Import .env</Btn
      ><Btn kind="primary" @click="adding = true">Add variable</Btn></template
    >
  </div>
  <Load :q="q" v-slot="{ data }">
    <Empty v-if="!data.length" title="No variables"
      >Add settings and secrets your app reads from its environment.</Empty
    >
    <div v-else class="panel overflow-hidden">
      <div
        v-for="v in data"
        :key="v.id"
        class="row grid grid-cols-[1fr_auto] md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_14rem_4rem]"
      >
        <span class="truncate font-mono text-xs font-medium">{{ v.key }}</span><span
          class="truncate font-mono text-xs text-ink-2 max-md:row-start-2"
          >{{ shown[v.id] ?? v.value ?? '••••••••' }}</span
        ><span class="text-xs text-ink-2 max-md:row-start-3">{{ where(v) }}</span
        ><span class="flex justify-end max-md:row-start-1 max-md:col-start-2"
          ><button
            v-if="v.isSecret && s.can('variable.reveal') && !shown[v.id]"
            class="rounded p-2 text-ink-2 hover:text-ink"
            :aria-label="`Show ${v.key}`"
            @click="reveal.mutate(v.id)"
          >
            <Eye class="size-4" /></button
          ><button
            v-if="s.can('variable.write')"
            class="rounded p-2 text-ink-2 hover:text-bad"
            :aria-label="`Delete ${v.key}`"
            @click="doomed = v"
          >
            <Trash2 class="size-4" /></button
        ></span>
      </div>
    </div>
  </Load>
  <Modal v-model:open="adding" title="Add variable" description="Saving an existing name replaces its value."
    ><form class="grid gap-4" @submit.prevent="save.mutate()">
      <Field v-slot="x" label="Name"
        ><input
          :id="x.id"
          v-model="f.key"
          class="input font-mono"
          required
          pattern="[A-Za-z_][A-Za-z0-9_]*"
          autocomplete="off" /></Field
      ><Field v-slot="x" label="Value"><textarea :id="x.id" v-model="f.value" class="input font-mono" rows="3" /></Field
      ><label class="flex gap-2"
        ><input v-model="f.isSecret" type="checkbox" />Secret: hide the value here and in logs</label
      ><label class="flex gap-2"
        ><input v-model="f.everywhere" type="checkbox" />Use in every environment, including previews</label
      ><Btn type="submit" kind="primary" :busy="save.isPending.value">Save variable</Btn>
    </form></Modal
  >
  <Modal v-model:open="importing" title="Import .env"
    ><form class="grid gap-4" @submit.prevent="bring.mutate()">
      <Field v-slot="x" label="File contents" hint="All imported values are stored as secrets">
        <textarea
          :id="x.id"
          v-model="dotenv"
          class="input font-mono"
          rows="10"
          required
          placeholder="KEY=value"
        /></Field
      ><label class="flex gap-2"
        ><input v-model="f.everywhere" type="checkbox" />Use in every environment, including previews</label
      ><Btn type="submit" kind="primary" :busy="bring.isPending.value">Import variables</Btn>
    </form></Modal
  >
  <Confirm
    :open="!!doomed"
    :title="`Delete ${doomed?.key}?`"
    text="Running apps keep the value until they deploy again."
    action="Delete variable"
    :busy="drop.isPending.value"
    @update:open="doomed = null"
    @yes="drop.mutate(doomed.id)"
  />
</template>
