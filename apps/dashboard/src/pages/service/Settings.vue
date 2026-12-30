<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { del, patch, post } from '@/lib/api';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Field from '@/ui/Field.vue';
import BuildFields, { fromService, payload } from '../BuildFields.vue';
const p = defineProps<{ service: any }>();
const s = useSession(),
  router = useRouter(),
  name = ref(p.service.name),
  form = ref(fromService(p.service)),
  open = ref(false),
  a = reactive({ metric: 'memory_percent', threshold: 90, minutes: 5 });
const alerts = useGet<any[]>(() => `/services/${p.service.id}/alerts`);
const save = useAction(() => patch(`/services/${p.service.id}`, { name: name.value, ...payload(form.value) }), {
  done: 'Saved. Deploy again to apply it.',
});
const addAlert = useAction(() => post('/alerts', { serviceId: p.service.id, ...a }), { done: 'Alert added' }),
  dropAlert = useAction((id: string) => del(`/alerts/${id}`), { done: 'Alert removed' });
const drop = useAction(() => post(`/services/${p.service.id}/delete`, { confirm: p.service.name }), {
  done: 'Service deleted',
  then: () => router.push(`/projects/${p.service.project.id}`),
});
</script>
<template>
  <div class="grid max-w-3xl gap-6">
    <form class="panel grid gap-4 p-5" @submit.prevent="save.mutate()">
      <h2>Build and run</h2>
      <div class="grid gap-4 sm:grid-cols-3">
        <Field v-slot="x" label="Name"><input :id="x.id" v-model="name" class="input" required /></Field
        ><Field v-slot="x" label="Branch"><input :id="x.id" v-model="form.branch" class="input" required /></Field
        ><Field v-slot="x" label="Root directory"
          ><input :id="x.id" v-model="form.rootDirectory" class="input font-mono"
        /></Field>
      </div>
      <BuildFields v-model="form" /><Btn
        class="justify-self-start"
        type="submit"
        kind="primary"
        :disabled="!s.can('service.write')"
        :busy="save.isPending.value"
        >Save</Btn
      >
    </form>
    <section class="panel p-5">
      <h2>Alerts</h2>
      <ul class="my-3">
        <li v-for="r in alerts.data.value" :key="r.id" class="flex items-center justify-between border-b py-2">
          <span
            >{{ r.metric === 'cpu_percent' ? 'CPU' : 'Memory' }} above {{ r.threshold }}% for {{ r.minutes }} minutes
            <strong v-if="r.firingSince" class="text-bad">Happening now</strong></span
          ><Btn small kind="quiet" @click="dropAlert.mutate(r.id)">Remove</Btn>
        </li>
      </ul>
      <form v-if="s.can('alert.manage')" class="flex flex-wrap items-end gap-3" @submit.prevent="addAlert.mutate()">
        <Field v-slot="x" label="Measure"
          ><select :id="x.id" v-model="a.metric" class="input">
            <option value="memory_percent">Memory</option>
            <option value="cpu_percent">CPU</option>
          </select></Field
        ><Field v-slot="x" label="Above, percent of limit"
          ><input :id="x.id" v-model.number="a.threshold" class="input" type="number" min="1" max="100" /></Field
        ><Field v-slot="x" label="For minutes"
          ><input :id="x.id" v-model.number="a.minutes" class="input" type="number" min="1" max="60" /></Field
        ><Btn type="submit" :busy="addAlert.isPending.value">Add alert</Btn>
      </form>
    </section>
    <section v-if="s.can('service.delete')" class="panel p-5">
      <h2>Delete service</h2>
      <p class="my-3 text-ink-2">Stops the app and removes its domains and variables. Volumes are kept.</p>
      <Btn kind="danger" @click="open = true">Delete service</Btn>
    </section>
  </div>
  <Confirm
    v-model:open="open"
    :title="`Delete ${service.name}?`"
    text="The app goes offline. This cannot be undone."
    action="Delete service"
    :confirm="service.name"
    :busy="drop.isPending.value"
    @yes="drop.mutate()"
  />
</template>
