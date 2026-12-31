<script setup lang="ts">
import { reactive, ref } from 'vue';
import { del, post, put } from '@/lib/api';
import { many } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Field from '@/ui/Field.vue';
import Load from '@/ui/Load.vue';
import Modal from '@/ui/Modal.vue';
import Limits from './Limits.vue';
const s = useSession(),
  q = useGet<any[]>('/admin/plans'),
  editing = ref<any>(null),
  doomed = ref<any>(null),
  f = reactive({ id: '', name: '', price: '' as number | '', currency: 'USD', isPublic: true });
function edit(p: any, copy = false) {
  editing.value = { ...p, copy };
  Object.assign(f, {
    id: copy ? '' : p.id,
    name: copy ? '' : p.name,
    price: p.priceCents === null ? '' : p.priceCents / 100,
    currency: p.currency,
    isPublic: p.isPublic,
  });
}
const save = useAction(
  (limits: object) => {
    const body = {
      name: f.name,
      currency: f.currency,
      isPublic: f.isPublic,
      priceCents: f.price === '' ? null : Math.round(f.price * 100),
      limits,
    };
    return editing.value.copy ? post('/admin/plans', { ...body, id: f.id }) : put(`/admin/plans/${f.id}`, body);
  },
  {
    done: 'Plan saved',
    then: () => {
      editing.value = null;
    },
  },
);
const drop = useAction(() => del(`/admin/plans/${doomed.value.id}`), {
  done: 'Plan deleted',
  then: () => {
    doomed.value = null;
  },
});
</script>
<template>
  <h1 class="mb-2">Plans</h1>
  <p class="mb-6 text-ink-2">
    A change applies at once to every organization on the plan. Running apps are not stopped.
  </p>
  <Load :q="q" v-slot="{ data }"
    ><div class="grid gap-4 md:grid-cols-3">
      <section v-for="p in data" :key="p.id" class="panel flex flex-col gap-3 p-5">
        <div>
          <h2>{{ p.name }}</h2>
          <p class="text-ink-2">
            {{ p.priceCents ? `${(p.priceCents / 100).toFixed(2)} ${p.currency} a month` : 'No price set' }}
          </p>
        </div>
        <p>
          {{ many(p.limits.projects, 'project') }}, {{ many(p.limits.services, 'service') }},
          {{ p.limits.totalCpu }} CPU, {{ Math.round(p.limits.totalMemoryMb / 1024) }} GB memory
        </p>
        <p class="text-xs text-ink-2">
          {{ many(p._count.subscriptions, 'organization') }}{{ p.isPublic ? '' : ', hidden from users' }}
        </p>
        <div v-if="s.admin('billing.manage')" class="mt-auto flex gap-2">
          <Btn small @click="edit(p)">Edit</Btn><Btn small @click="edit(p, true)">Copy</Btn
          ><Btn v-if="p.id !== 'free'" small kind="quiet" @click="doomed = p">Delete</Btn>
        </div>
      </section>
    </div></Load
  >
  <Modal
    :open="!!editing"
    wide
    :title="editing?.copy ? 'New plan' : `Edit ${editing?.name}`"
    @update:open="editing = null"
  >
    <div class="mb-4 grid gap-4 sm:grid-cols-2">
      <Field
        v-if="editing?.copy"
        v-slot="x"
        label="ID"
        hint="Lowercase letters, digits and dashes. Cannot change later."
        ><input :id="x.id" v-model="f.id" class="input font-mono" required :aria-describedby="x.describedby" /></Field
      ><Field v-slot="x" label="Name"><input :id="x.id" v-model="f.name" class="input" required /></Field
      ><Field v-slot="x" label="Price a month (optional)"
        ><input :id="x.id" v-model.number="f.price" class="input" type="number" min="0" step="0.01" /></Field
      ><Field v-slot="x" label="Currency"
        ><input :id="x.id" v-model="f.currency" class="input" maxlength="3" required /></Field
      ><label class="flex items-end gap-2"><input v-model="f.isPublic" type="checkbox" />Show this plan to users</label>
    </div>
    <Limits v-if="editing" :values="editing.limits" required :busy="save.isPending.value" @save="save.mutate($event)" />
  </Modal>
  <Confirm
    :open="!!doomed"
    :title="`Delete ${doomed?.name}?`"
    text="Only possible when no organization uses it."
    action="Delete plan"
    :busy="drop.isPending.value"
    @update:open="doomed = null"
    @yes="drop.mutate()"
  />
</template>
