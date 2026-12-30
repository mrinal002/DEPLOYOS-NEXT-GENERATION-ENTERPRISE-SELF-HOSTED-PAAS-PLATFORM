<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { get, post } from '@/lib/api';
import { ago, bytes, engine, mb } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Copy from '@/ui/Copy.vue';
import Load from '@/ui/Load.vue';
import State from '@/ui/State.vue';
const route = useRoute(),
  router = useRouter(),
  s = useSession(),
  id = computed(() => String(route.params.id)),
  q = useGet<any>(() => `/databases/${id.value}`, 5000),
  creds = ref<any>(null),
  open = ref(false),
  restoring = ref<any>(null);
const act = useAction((a: string) => post(`/databases/${id.value}/${a}`), { done: 'Request sent' }),
  show = useAction(async () => {
    creds.value = await get(`/databases/${id.value}/credentials`);
  });
const drop = useAction(() => post(`/databases/${id.value}/delete`, { confirm: q.data.value.name }), {
    done: 'Deleting the database',
    then: () => router.push('/databases'),
  }),
  restore = useAction(() => post(`/backups/${restoring.value.id}/restore`), {
    done: 'Restore started',
    then: () => {
      restoring.value = null;
    },
  });
</script>
<template>
  <Load :q="q" v-slot="{ data: d }">
    <div class="mb-6 flex flex-wrap items-center gap-3">
      <h1>{{ d.name }}</h1>
      <State :value="d.status" />
      <div v-if="s.can('database.manage')" class="flex gap-2 sm:ml-auto">
        <Btn v-if="d.status === 'RUNNING'" @click="act.mutate('restart')">Restart</Btn
        ><Btn v-if="d.status === 'RUNNING'" @click="act.mutate('stop')">Stop</Btn
        ><Btn v-else-if="['STOPPED', 'FAILED'].includes(d.status)" @click="act.mutate('start')">Start</Btn>
      </div>
    </div>
    <p v-if="d.error" role="alert" class="mb-6 rounded-lg border border-[var(--bad-dot)] p-4 text-bad">{{ d.error }}</p>
    <div class="grid gap-6">
      <section class="panel p-5">
        <h2>Connection</h2>
        <p class="my-2 text-ink-2">
          {{ engine(d.engine) }} {{ d.version }} with {{ mb(d.memoryMb) }} of memory. Only apps in the same environment
          can connect, at <code class="font-mono text-xs">{{ d.alias }}</code>.
        </p>
        <template v-if="creds"
          ><p class="mt-4 mb-2">Set a variable such as DATABASE_URL to this reference:</p>
          <Copy block :text="creds.reference" />
          <p class="mt-4 mb-2">Or use the full address:</p>
          <Copy block :text="creds.URL" /></template
        ><Btn v-else-if="s.can('database.credentials')" :busy="show.isPending.value" @click="show.mutate()"
          >Show connection details</Btn
        >
      </section>
      <section class="panel p-5">
        <div class="flex items-center justify-between">
          <h2>Backups</h2>
          <Btn
            v-if="s.can('database.manage')"
            small
            :disabled="d.status !== 'RUNNING'"
            :busy="act.isPending.value"
            @click="act.mutate('backups')"
            >Back up now</Btn
          >
        </div>
        <p v-if="!d.backups.length" class="mt-3 text-ink-2">No backups yet.</p>
        <ul class="mt-2">
          <li v-for="b in d.backups" :key="b.id" class="flex flex-wrap items-center gap-3 border-t py-2.5">
            <State :value="b.status" /><span class="flex-1 text-xs text-ink-2"
              >{{ ago(b.createdAt) }} · {{ bytes(b.sizeBytes) }} ·
              {{ b.objectKey ? 'object storage' : 'on the server only' }} {{ b.error || b.restoreError
              }}<template v-if="b.restoreStatus === 'PENDING'">{{ ' ' }}· restoring</template
              ><template v-if="b.restoreStatus === 'SUCCEEDED'">{{ ' ' }}· restored</template></span
            ><Btn v-if="b.status === 'SUCCEEDED' && s.can('database.manage')" small kind="quiet" @click="restoring = b"
              >Restore</Btn
            >
          </li>
        </ul>
      </section>
      <section v-if="s.can('database.manage')" class="panel p-5">
        <h2>Delete database</h2>
        <p class="my-3 text-ink-2">Deletes the data and its backup history.</p>
        <Btn kind="danger" @click="open = true">Delete database</Btn>
      </section>
    </div>
    <Confirm
      v-model:open="open"
      :title="`Delete ${d.name}?`"
      text="All data is deleted. This cannot be undone."
      action="Delete database"
      :confirm="d.name"
      :busy="drop.isPending.value"
      @yes="drop.mutate()"
    />
    <Confirm
      :open="!!restoring"
      title="Restore this backup?"
      text="Current data is replaced with the backup. Changes made since then are lost."
      action="Restore backup"
      :confirm="d.name"
      :busy="restore.isPending.value"
      @update:open="restoring = null"
      @yes="restore.mutate()"
    />
  </Load>
</template>
