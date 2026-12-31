<script setup lang="ts">
import { reactive } from 'vue';
import { post } from '@/lib/api';
import { useAction } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Field from '@/ui/Field.vue';
import Modal from '@/ui/Modal.vue';
const open = defineModel<boolean>('open', { required: true });
const p = defineProps<{ name: string; path: string; user?: boolean }>();
const f = reactive({ reason: '', stopApps: false });
const run = useAction(() => post(p.path, f), {
  done: 'Suspended',
  then: () => {
    open.value = false;
  },
});
</script>
<template>
  <Modal
    v-model:open="open"
    :title="`Suspend ${name}?`"
    :description="
      user
        ? 'They are signed out everywhere, and nobody can deploy or change anything in organizations they own.'
        : 'Members can still look, but nobody can deploy or change anything.'
    "
    ><form class="grid gap-4" @submit.prevent="run.mutate()">
      <Field v-slot="x" label="Reason" :hint="user ? 'They see this' : 'Recorded in the audit log'"
        ><input
          :id="x.id"
          v-model="f.reason"
          class="input"
          required
          maxlength="500"
          :aria-describedby="x.describedby" /></Field
      ><label class="flex gap-2"><input v-model="f.stopApps" type="checkbox" />Also stop the apps running now</label
      ><Btn type="submit" kind="danger" :busy="run.isPending.value">Suspend</Btn>
    </form></Modal
  >
</template>
