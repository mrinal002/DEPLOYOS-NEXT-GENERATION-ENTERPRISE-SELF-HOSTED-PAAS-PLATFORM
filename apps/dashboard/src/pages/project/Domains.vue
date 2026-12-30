<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { del, post } from '@/lib/api';
import { date } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Copy from '@/ui/Copy.vue';
import Empty from '@/ui/Empty.vue';
import Field from '@/ui/Field.vue';
import Load from '@/ui/Load.vue';
import Modal from '@/ui/Modal.vue';
import State from '@/ui/State.vue';
const p = defineProps<{ project: any; env: any; service?: any }>();
const s = useSession(),
  q = useGet<any[]>(() => `/projects/${p.project.id}/domains`, 30000);
const rows = computed(() =>
  (q.data.value ?? []).filter((d) => d.environmentId === p.env.id && (!p.service || d.serviceId === p.service.id)),
);
const open = ref(false),
  doomed = ref<any>(null),
  f = reactive({ hostname: '', serviceId: '' });
const add = useAction(
  () =>
    post('/domains', { hostname: f.hostname.trim(), serviceId: p.service?.id ?? f.serviceId, environmentId: p.env.id }),
  {
    done: 'Added. Create the DNS records next.',
    then: () => {
      open.value = false;
      f.hostname = '';
    },
  },
);
const verify = useAction((id: string) => post(`/domains/${id}/verify`), { done: 'Domain verified' });
const drop = useAction((id: string) => del(`/domains/${id}`), {
  done: 'Domain removed',
  then: () => {
    doomed.value = null;
  },
});
</script>
<template>
  <div class="mb-4 flex justify-between gap-4">
    <p class="text-ink-2">Every public service gets an address. Add your own domain and point it here.</p>
    <Btn v-if="s.can('domain.manage')" kind="primary" @click="open = true">Add domain</Btn>
  </div>
  <Load :q="q">
    <Empty v-if="!rows.length" title="No domains">A public service gets its first address when you deploy it.</Empty>
    <div v-else class="grid gap-3">
      <section v-for="d in rows" :key="d.id" class="panel p-4">
        <div class="flex flex-wrap items-center gap-3">
          <p class="min-w-0 flex-1 truncate font-mono text-xs font-medium">
            {{ d.hostname
            }}<span v-if="!service" class="font-sans font-normal text-ink-2">{{ ' ' }}to {{ d.service.name }}</span>
          </p>
          <State :value="d.verifiedAt ? 'VERIFIED' : 'UNVERIFIED'" /><template v-if="s.can('domain.manage')"
            ><Btn v-if="!d.verifiedAt" small :busy="verify.isPending.value" @click="verify.mutate(d.id)">Check DNS</Btn
            ><Btn v-if="!d.isPlatform" small kind="quiet" @click="doomed = d">Remove</Btn></template
          >
        </div>
        <p v-if="d.certificate" class="mt-2 text-xs text-ink-2">
          {{
            d.certificate.status === 'ISSUED'
              ? `HTTPS certificate from ${d.certificate.issuer}, renews before ${date(d.certificate.notAfter)}`
              : `Waiting for the HTTPS certificate. ${d.certificate.lastError ?? ''}`
          }}
        </p>
        <div v-if="!d.verifiedAt" class="mt-4 overflow-x-auto">
          <p class="mb-2">Add these records where you manage DNS for this domain:</p>
          <table class="w-full">
            <thead>
              <tr>
                <th class="th pl-0">Type</th>
                <th class="th">Name</th>
                <th class="th">Value</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in d.records" :key="r.type" class="border-t">
                <td class="td pl-0 font-mono text-xs">{{ r.type }}</td>
                <td class="td"><Copy :text="r.name" /></td>
                <td class="td"><Copy :text="r.value" /></td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  </Load>
  <Modal v-model:open="open" title="Add domain"
    ><form class="grid gap-4" @submit.prevent="add.mutate()">
      <Field v-slot="x" label="Domain"
        ><input :id="x.id" v-model="f.hostname" class="input" required placeholder="www.example.com" /></Field
      ><Field v-if="!service" v-slot="x" label="Service"
        ><select :id="x.id" v-model="f.serviceId" class="input" required>
          <option v-for="v in project.services" :key="v.id" :value="v.id">{{ v.name }}</option>
        </select></Field
      ><Btn type="submit" kind="primary" :busy="add.isPending.value">Add domain</Btn>
    </form></Modal
  >
  <Confirm
    :open="!!doomed"
    :title="`Remove ${doomed?.hostname}?`"
    text="Visitors to this domain will get an error straight away."
    action="Remove domain"
    :busy="drop.isPending.value"
    @update:open="doomed = null"
    @yes="drop.mutate(doomed.id)"
  />
</template>
