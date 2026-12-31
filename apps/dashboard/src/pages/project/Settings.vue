<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { del, patch, post } from '@/lib/api';
import { useSession } from '@/lib/session';
import { useAction } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Field from '@/ui/Field.vue';
const p = defineProps<{ project: any; env: any }>();
const s = useSession(),
  router = useRouter(),
  f = reactive({ name: p.project.name, description: p.project.description }),
  envName = ref(''),
  open = ref(false),
  doomed = ref<any>(null);
const data = computed(() => {
  const n = (k: number, name: string) => (k ? [`${k} ${name}${k > 1 ? 's' : ''}`] : []);
  return [...n(p.project.databases.length, 'database'), ...n(p.project.volumes.length, 'volume')].join(' and ');
});
const save = useAction(() => patch(`/projects/${p.project.id}`, f), { done: 'Saved' });
const addEnv = useAction(() => post(`/projects/${p.project.id}/environments`, { name: envName.value }), {
  done: 'Environment created',
  then: () => {
    envName.value = '';
  },
});
const dropEnv = useAction(() => del(`/environments/${doomed.value.id}`), {
  done: 'Environment deleted',
  then: () => {
    doomed.value = null;
    void router.replace({ query: {} });
  },
});
const drop = useAction(
  () => post(`/projects/${p.project.id}/delete`, { confirm: p.project.name, deleteData: !!data.value }),
  {
    done: 'Project deleted',
    then: () => router.push('/projects'),
  },
);
</script>
<template>
  <div class="grid max-w-2xl gap-6">
    <form class="panel grid gap-4 p-5" @submit.prevent="save.mutate()">
      <h2>Project details</h2>
      <Field v-slot="x" label="Name"><input :id="x.id" v-model="f.name" class="input" required /></Field
      ><Field v-slot="x" label="Description"><input :id="x.id" v-model="f.description" class="input" /></Field
      ><Btn
        class="justify-self-start"
        type="submit"
        kind="primary"
        :disabled="!s.can('project.write')"
        :busy="save.isPending.value"
        >Save</Btn
      >
    </form>
    <section class="panel p-5">
      <h2>Environments</h2>
      <ul class="my-3">
        <li v-for="e in project.environments" :key="e.id" class="flex items-center justify-between border-b py-2">
          <span>{{ e.name }}</span><Btn
            v-if="!e.isProduction && s.can('project.delete')"
            small
            kind="quiet"
            @click="doomed = e"
            >Delete</Btn
          >
        </li>
      </ul>
      <form v-if="s.can('project.write')" class="flex gap-2" @submit.prevent="addEnv.mutate()">
        <input v-model="envName" class="input" required placeholder="Staging" aria-label="New environment name" /><Btn
          type="submit"
          :busy="addEnv.isPending.value"
          >Add environment</Btn
        >
      </form>
    </section>
    <section v-if="s.can('project.delete')" class="panel p-5">
      <h2>Delete project</h2>
      <p class="my-3 text-ink-2">
        Stops and deletes every service{{ data ? `, and its ${data} with everything in them` : '' }}.
      </p>
      <Btn kind="danger" @click="open = true">Delete project</Btn>
    </section>
  </div>
  <Confirm
    v-model:open="open"
    :title="`Delete ${project.name}?`"
    :text="
      data
        ? `Every service in it stops and is deleted. Its ${data} and all data in them are deleted for good. This cannot be undone.`
        : 'Every service in it stops and is deleted. This cannot be undone.'
    "
    action="Delete project"
    :confirm="project.name"
    :busy="drop.isPending.value"
    @yes="drop.mutate()"
  />
  <Confirm
    :open="!!doomed"
    :title="`Delete ${doomed?.name}?`"
    text="Services running in this environment stop."
    action="Delete environment"
    :busy="dropEnv.isPending.value"
    @update:open="doomed = null"
    @yes="dropEnv.mutate()"
  />
</template>
