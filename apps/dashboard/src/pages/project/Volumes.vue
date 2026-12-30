<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { post } from '@/lib/api';
import { ago, bytes, mb } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Empty from '@/ui/Empty.vue';
import Field from '@/ui/Field.vue';
import Load from '@/ui/Load.vue';
import Modal from '@/ui/Modal.vue';
import State from '@/ui/State.vue';
const p = defineProps<{ project: any; env: any }>();
const s = useSession(),
  q = useGet<any[]>(() => `/projects/${p.project.id}/volumes`, 10000),
  rows = computed(() => (q.data.value ?? []).filter((v) => v.environmentId === p.env.id));
const open = ref(false),
  attaching = ref<any>(null),
  doomed = ref<any>(null),
  restoring = ref<any>(null),
  f = reactive({ name: '', sizeMb: 1024 }),
  a = reactive({ serviceId: '', mountPath: '/data' });
const create = useAction(() => post('/volumes', { projectId: p.project.id, environmentId: p.env.id, ...f }), {
  done: 'Volume created',
  then: () => {
    open.value = false;
  },
});
const attach = useAction(() => post(`/volumes/${attaching.value.id}/attach`, a), {
  done: 'Attached. Deploy the service to use it.',
  then: () => {
    attaching.value = null;
  },
});
const act = useAction((path: string) => post(path), { done: 'Done' });
const drop = useAction(() => post(`/volumes/${doomed.value.id}/delete`, { confirm: doomed.value.name }), {
  done: 'Deleting the volume',
  then: () => {
    doomed.value = null;
  },
});
const restore = useAction(() => post(`/backups/${restoring.value.id}/restore`), {
  done: 'Restore started',
  then: () => {
    restoring.value = null;
  },
});
</script>
<template>
  <div class="mb-4 flex justify-between gap-4">
    <p class="max-w-prose text-ink-2">
      Files written elsewhere in a container are lost on every deployment. A volume keeps them.
    </p>
    <Btn v-if="s.can('volume.manage')" kind="primary" @click="open = true">New volume</Btn>
  </div>
  <Load :q="q"
    ><Empty v-if="!rows.length" title="No volumes">Create one for uploads or other files your app must keep.</Empty>
    <div class="grid gap-3">
      <section v-for="v in rows" :key="v.id" class="panel p-4">
        <div class="flex flex-wrap items-center gap-2">
          <div class="mr-auto min-w-0">
            <p class="font-medium">{{ v.name }}</p>
            <p class="text-xs text-ink-2">
              {{ mb(v.sizeMb) }} reserved on {{ v.server.name }} ·
              {{ v.service ? `${v.service.name} at ${v.mountPath}` : 'not attached' }}
            </p>
          </div>
          <template v-if="s.can('volume.manage')"
            ><Btn small :busy="act.isPending.value" @click="act.mutate(`/volumes/${v.id}/backups`)">Back up</Btn
            ><Btn v-if="v.service" small @click="act.mutate(`/volumes/${v.id}/detach`)">Detach</Btn
            ><Btn v-else small @click="attaching = v">Attach</Btn
            ><Btn v-if="!v.service" small kind="danger" @click="doomed = v">Delete</Btn></template
          >
        </div>
        <ul v-if="v.backups.length" class="mt-3 border-t pt-2">
          <li v-for="b in v.backups" :key="b.id" class="flex flex-wrap items-center gap-3 py-1.5">
            <State :value="b.status" /><span class="flex-1 text-xs text-ink-2"
              >{{ ago(b.createdAt) }} · {{ bytes(b.sizeBytes) }} {{ b.error || b.restoreError }}</span
            ><Btn v-if="b.status === 'SUCCEEDED' && s.can('database.manage')" small kind="quiet" @click="restoring = b"
              >Restore</Btn
            >
          </li>
        </ul>
      </section>
    </div></Load
  >
  <Modal v-model:open="open" title="New volume"
    ><form class="grid gap-4" @submit.prevent="create.mutate()">
      <Field v-slot="x" label="Name"><input :id="x.id" v-model="f.name" class="input" required /></Field
      ><Field v-slot="x" label="Reserved size in MB" hint="Counts toward your plan. The server disk is the hard limit."
        ><input :id="x.id" v-model.number="f.sizeMb" class="input" type="number" min="100" required /></Field
      ><Btn type="submit" kind="primary" :busy="create.isPending.value">Create volume</Btn>
    </form></Modal
  >
  <Modal
    :open="!!attaching"
    :title="`Attach ${attaching?.name}`"
    description="A service with a volume stops briefly on each deployment, so two versions never write at once."
    @update:open="attaching = null"
    ><form class="grid gap-4" @submit.prevent="attach.mutate()">
      <Field v-slot="x" label="Service"
        ><select :id="x.id" v-model="a.serviceId" class="input" required>
          <option v-for="v in project.services" :key="v.id" :value="v.id">{{ v.name }}</option>
        </select></Field
      ><Field v-slot="x" label="Path in the container"
        ><input :id="x.id" v-model="a.mountPath" class="input font-mono" required /></Field
      ><Btn type="submit" kind="primary" :busy="attach.isPending.value">Attach volume</Btn>
    </form></Modal
  >
  <Confirm
    :open="!!doomed"
    :title="`Delete ${doomed?.name}?`"
    text="All files in this volume are deleted. This cannot be undone."
    action="Delete volume"
    :confirm="doomed?.name"
    :busy="drop.isPending.value"
    @update:open="doomed = null"
    @yes="drop.mutate()"
  />
  <Confirm
    :open="!!restoring"
    title="Restore this backup?"
    text="The current files are replaced. The service stops while this runs."
    action="Restore backup"
    :busy="restore.isPending.value"
    @update:open="restoring = null"
    @yes="restore.mutate()"
  />
</template>
