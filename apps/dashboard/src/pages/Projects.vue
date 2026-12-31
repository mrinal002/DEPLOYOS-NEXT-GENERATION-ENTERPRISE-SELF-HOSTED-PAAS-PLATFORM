<script setup lang="ts">
import { Plus } from 'lucide-vue-next';
import { reactive, ref } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { post } from '@/lib/api';
import { ago } from '@/lib/format';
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
  f = reactive({ name: '', description: '' });
const q = useGet<any[]>(() => `/organizations/${s.org!.id}/projects`, 20000);
const create = useAction(() => post('/projects', { organizationId: s.org!.id, ...f }), {
  then: (p) => router.push(`/projects/${p.id}`),
});
const state = (x: any) =>
  x.lastDeployment && !['STOPPED', 'CANCELLED', 'ACTIVE'].includes(x.lastDeployment.state)
    ? x.lastDeployment.state
    : x.live
      ? 'ACTIVE'
      : x.lastDeployment
        ? 'STOPPED'
        : 'NEVER';
</script>
<template>
  <div class="mb-6 flex items-center justify-between">
    <h1>Projects</h1>
    <div v-if="s.can('project.write')" class="flex gap-2">
      <Btn @click="open = true">Empty project</Btn
      ><Btn kind="primary" to="/new"><Plus class="size-4" />New project</Btn>
    </div>
  </div>
  <Load :q="q" v-slot="{ data }">
    <Empty v-if="!data.length" title="No projects yet"
      >A project groups the services, databases and domains of one product.<template #action
        ><Btn v-if="s.can('project.write')" to="/new" kind="primary">Deploy from GitHub</Btn></template
      ></Empty
    >
    <div v-else class="grid gap-4 md:grid-cols-2">
      <RouterLink v-for="p in data" :key="p.id" :to="`/projects/${p.id}`" class="panel p-5 hover:border-line-strong"
        ><p class="font-semibold">{{ p.name }}</p>
        <p class="mt-1 truncate text-ink-2">{{ p.description || `Created ${ago(p.createdAt)}` }}</p>
        <ul class="mt-4 grid gap-2 border-t pt-4">
          <li v-for="x in p.services.slice(0, 5)" :key="x.id" class="flex justify-between gap-4">
            <span class="truncate">{{ x.name }}</span><State :value="state(x)" />
          </li>
          <li v-if="!p.services.length" class="text-ink-2">No services</li>
          <li v-if="p.services.length > 5" class="text-ink-2">and {{ p.services.length - 5 }} more</li>
        </ul></RouterLink
      >
    </div>
  </Load>
  <Modal v-model:open="open" title="Empty project"
    ><form class="grid gap-4" @submit.prevent="create.mutate()">
      <Field v-slot="x" label="Name"><input :id="x.id" v-model="f.name" class="input" required maxlength="80" /></Field
      ><Field v-slot="x" label="Description (optional)"
        ><input :id="x.id" v-model="f.description" class="input" maxlength="500" /></Field
      ><Btn type="submit" kind="primary" :busy="create.isPending.value">Create project</Btn>
    </form></Modal
  >
</template>
