<script setup lang="ts">
import { reactive, ref, watch } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { post } from '@/lib/api';
import { engine } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Empty from '@/ui/Empty.vue';
import Field from '@/ui/Field.vue';
import Load from '@/ui/Load.vue';
import Modal from '@/ui/Modal.vue';
import State from '@/ui/State.vue';
const s = useSession(),
  router = useRouter(),
  open = ref(false),
  f = reactive({ projectId: '', environmentId: '', name: '', engine: 'postgres', memoryMb: 512 });
const q = useGet<any[]>(() => `/organizations/${s.org!.id}/databases`, 8000),
  projects = useGet<any[]>(() => `/organizations/${s.org!.id}/projects`),
  project = useGet<any>(() => (f.projectId ? `/projects/${f.projectId}` : null));
watch(
  () => project.data.value,
  (p) => {
    if (p && !p.environments.some((e: any) => e.id === f.environmentId)) f.environmentId = p.environments[0].id;
  },
);
const create = useAction(() => post('/databases', f), { then: (d) => router.push(`/databases/${d.id}`) });
</script>
<template>
  <div class="mb-6 flex items-center justify-between">
    <h1>Databases</h1>
    <Btn v-if="s.can('database.manage')" kind="primary" @click="open = true">New database</Btn>
  </div>
  <Load :q="q" v-slot="{ data }"
    ><Empty v-if="!data.length" title="No databases"
      >Create PostgreSQL, MySQL or Redis. Apps in the same environment can reach it privately.</Empty
    >
    <div v-else class="panel overflow-hidden">
      <RouterLink v-for="d in data" :key="d.id" :to="`/databases/${d.id}`" class="row hover:bg-sunken"
        ><span class="min-w-0 flex-1"
          ><span class="block font-medium">{{ d.name }}</span
          ><span class="text-xs text-ink-2"
            >{{ engine(d.engine) }} {{ d.version }} · {{ d.project.name }}, {{ d.environment.name }} ·
            {{ d.server.name }}</span
          ></span
        ><State :value="d.status"
      /></RouterLink></div
  ></Load>
  <Modal v-model:open="open" title="New database"
    ><form class="grid gap-4" @submit.prevent="create.mutate()">
      <Field v-slot="x" label="Type"
        ><select :id="x.id" v-model="f.engine" class="input">
          <option value="postgres">PostgreSQL</option>
          <option value="mysql">MySQL</option>
          <option value="redis">Redis</option>
        </select></Field
      ><Field v-slot="x" label="Name"><input :id="x.id" v-model="f.name" class="input" required /></Field
      ><Field v-slot="x" label="Project"
        ><select :id="x.id" v-model="f.projectId" class="input" required>
          <option v-for="p in projects.data.value" :key="p.id" :value="p.id">{{ p.name }}</option>
        </select></Field
      ><Field v-if="project.data.value?.environments.length > 1" v-slot="x" label="Environment"
        ><select :id="x.id" v-model="f.environmentId" class="input">
          <option v-for="e in project.data.value.environments" :key="e.id" :value="e.id">{{ e.name }}</option>
        </select></Field
      ><Field v-slot="x" label="Memory, MB" hint="MySQL needs at least 512"
        ><input
          :id="x.id"
          v-model.number="f.memoryMb"
          class="input"
          type="number"
          min="128"
          step="64"
          required /></Field
      ><Btn type="submit" kind="primary" :busy="create.isPending.value">Create database</Btn>
    </form></Modal
  >
</template>
