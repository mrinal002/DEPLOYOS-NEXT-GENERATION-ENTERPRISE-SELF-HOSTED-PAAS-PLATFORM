<script setup lang="ts">
import { reactive } from 'vue';
import { post } from '@/lib/api';
import { date, many } from '@/lib/format';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Field from '@/ui/Field.vue';
import Load from '@/ui/Load.vue';
const f = reactive({ title: '', body: '', email: false }),
  sent = useGet<any[]>('/admin/announcements'),
  status = useGet<any>('/auth/status');
const send = useAction(() => post('/admin/announcements', f), {
  done: (r) => `Sent to ${many(r.recipients, 'user')}`,
  then: () => {
    Object.assign(f, { title: '', body: '', email: false });
  },
});
</script>
<template>
  <h1 class="mb-6">Notifications</h1>
  <form class="panel mb-6 grid max-w-2xl gap-4 p-5" @submit.prevent="send.mutate()">
    <h2>Announce to every user</h2>
    <Field v-slot="x" label="Title"><input :id="x.id" v-model="f.title" class="input" required maxlength="120" /></Field
    ><Field v-slot="x" label="Message">
      <textarea :id="x.id" v-model="f.body" class="input" rows="4" required maxlength="2000" /></Field
    ><label v-if="status.data.value?.email" class="flex gap-2"
      ><input v-model="f.email" type="checkbox" />Also send it by email</label
    ><Btn class="justify-self-start" type="submit" kind="primary" :busy="send.isPending.value">Send</Btn>
  </form>
  <h2 class="mb-3">Sent</h2>
  <Load :q="sent" v-slot="{ data }"
    ><p v-if="!data.length" class="panel p-6 text-ink-2">Nothing has been sent yet.</p>
    <div v-else class="panel overflow-hidden">
      <div v-for="a in data" :key="a.id" class="row">
        <span class="min-w-0 flex-1"
          ><span class="block font-medium">{{ a.metadata.title }}</span
          ><span class="text-ink-2">{{ a.metadata.body }}</span></span
        ><span class="text-right text-xs text-ink-2"
          >{{ many(a.metadata.recipients, 'user') }}<br />{{ date(a.createdAt) }}<br />{{ a.actorEmail }}</span
        >
      </div>
    </div></Load
  >
</template>
