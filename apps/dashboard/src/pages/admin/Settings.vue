<script setup lang="ts">
import { reactive, watch } from 'vue';
import { put } from '@/lib/api';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Field from '@/ui/Field.vue';
import Load from '@/ui/Load.vue';
const s = useSession(),
  q = useGet<any>('/admin/settings'),
  plans = useGet<any[]>(() => (s.admin('billing.read') ? '/admin/plans' : null)),
  f = reactive({ allowRegistration: false, defaultPlanId: 'free', deploymentsPaused: false, supportEmail: '' });
watch(
  () => q.data.value,
  (d) => {
    if (d) Object.assign(f, d);
  },
  { immediate: true },
);
const save = useAction(() => put('/admin/settings', f), { done: 'Saved' });
</script>
<template>
  <h1 class="mb-6">Platform Settings</h1>
  <Load :q="q"
    ><form class="panel grid max-w-2xl gap-5 p-5" @submit.prevent="save.mutate()">
      <label class="flex gap-2"
        ><input v-model="f.allowRegistration" type="checkbox" /><span
          >Anyone can create an account<span class="block text-xs text-ink-2"
            >When off, only administrators and invitations add people.</span
          ></span
        ></label
      ><label class="flex gap-2"
        ><input v-model="f.deploymentsPaused" type="checkbox" /><span
          >Pause all new deployments<span class="block text-xs text-ink-2"
            >For maintenance. Running apps are not affected.</span
          ></span
        ></label
      ><Field v-if="plans.data.value" v-slot="x" label="Plan for new users"
        ><select :id="x.id" v-model="f.defaultPlanId" class="input w-auto">
          <option v-for="p in plans.data.value" :key="p.id" :value="p.id">{{ p.name }}</option>
        </select></Field
      ><Field v-slot="x" label="Support email (optional)" hint="Shown on the sign-in page"
        ><input
          :id="x.id"
          v-model="f.supportEmail"
          class="input"
          type="email"
          :aria-describedby="x.describedby" /></Field
      ><Btn class="justify-self-start" type="submit" kind="primary" :busy="save.isPending.value">Save</Btn>
    </form></Load
  >
</template>
