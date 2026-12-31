<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { del, patch, post } from '@/lib/api';
import { ago, many, mb } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Chart from '@/ui/Chart.vue';
import Confirm from '@/ui/Confirm.vue';
import Copy from '@/ui/Copy.vue';
import Empty from '@/ui/Empty.vue';
import Field from '@/ui/Field.vue';
import Load from '@/ui/Load.vue';
import Meter from '@/ui/Meter.vue';
import Modal from '@/ui/Modal.vue';
import State from '@/ui/State.vue';
const p = defineProps<{ role: 'build' | 'runtime' }>();
const session = useSession(),
  manage = computed(() => session.admin('infrastructure.manage')),
  shownServers = computed(() => q.data.value?.servers.filter((s: any) => s.roles.includes(p.role)) ?? []);
const q = useGet<any>('/servers', 10000),
  adding = ref(false),
  token = ref<any>(null),
  doomed = ref<any>(null),
  shown = ref(''),
  f = reactive({ name: '', build: true, runtime: true });
const metrics = useGet<any[]>(() => (shown.value ? `/servers/${shown.value}/metrics` : null), 15000);
const create = useAction(
  () => post('/servers/tokens', { name: f.name, roles: [f.build && 'build', f.runtime && 'runtime'].filter(Boolean) }),
  {
    then: (t) => {
      token.value = t;
    },
  },
);
const drain = useAction((s: any) => patch(`/servers/${s.id}`, { draining: !s.draining }), { done: 'Updated' }),
  drop = useAction(() => del(`/servers/${doomed.value.id}`), {
    done: 'Server removed',
    then: () => {
      doomed.value = null;
    },
  });
const command = computed(
  () =>
    token.value &&
    `curl -fsSL ${token.value.controlPlaneUrl}/worker-install.sh | sudo bash -s -- --url ${token.value.controlPlaneUrl} --token ${token.value.token} --roles ${token.value.roles.join(',')}`,
);
const close = (o: boolean) => {
  adding.value = o;
  if (!o) {
    token.value = null;
    f.name = '';
  }
};
</script>
<template>
  <div class="mb-6 flex items-center justify-between">
    <h1>{{ role === 'build' ? 'Build Workers' : 'Execution Servers' }}</h1>
    <Btn v-if="manage" kind="primary" @click="adding = true">Add server</Btn>
  </div>
  <Load :q="q"
    ><Empty v-if="!shownServers.length" title="No servers connected"
      >Add a Linux server to build and run your apps.</Empty
    >
    <div class="grid gap-4">
      <section v-for="s in shownServers" :key="s.id" class="panel p-5">
        <div class="flex flex-wrap items-center gap-3">
          <div class="mr-auto">
            <p class="font-semibold">{{ s.name }}</p>
            <p class="text-xs text-ink-2">
              {{ s.roles.map((r: string) => (r === 'build' ? 'Builds' : 'Runs apps')).join(', ') }} ·
              {{ s.advertiseAddress }} · Docker {{ s.capabilities.dockerVersion }} · seen {{ ago(s.lastHeartbeatAt) }}
            </p>
          </div>
          <State :value="s.status === 'ONLINE' && s.draining ? 'DRAINING' : s.status" /><Btn
            small
            @click="shown = shown === s.id ? '' : s.id"
            >{{ shown === s.id ? 'Hide history' : 'History' }}</Btn
          ><Btn v-if="manage" small @click="drain.mutate(s)">{{ s.draining ? 'Accept work' : 'Drain' }}</Btn
          ><Btn v-if="manage" small kind="quiet" @click="doomed = s">Remove</Btn>
        </div>
        <div class="mt-4 grid gap-5 sm:grid-cols-3">
          <Meter
            label="CPU"
            :used="s.usage?.cpuPercent ?? 0"
            :total="100"
            :text="`${Math.round(s.usage?.cpuPercent ?? 0)}% of ${s.cpus} cores`"
          /><Meter
            label="Memory"
            :used="s.usage?.memoryUsedMb ?? 0"
            :total="s.memoryMb"
            :text="`${mb(s.usage?.memoryUsedMb ?? 0)} of ${mb(s.memoryMb)}`"
          /><Meter
            label="Disk"
            :used="s.usage?.diskUsedMb ?? 0"
            :total="s.diskMb"
            :text="`${mb(s.usage?.diskUsedMb ?? 0)} of ${mb(s.diskMb)}`"
          />
        </div>
        <p class="mt-3 text-xs text-ink-2">
          {{ many(s.containers, 'app container') }}, {{ many(s.databases, 'database') }}
        </p>
        <div v-if="shown === s.id && metrics.data.value" class="mt-4 grid gap-4 lg:grid-cols-2">
          <Chart
            title="CPU"
            :max="100"
            :series="[{ name: 'CPU', points: metrics.data.value.map((m) => [m.ts, m.cpuPercent]) }]"
            :format="(n) => `${Math.round(n)}%`"
          /><Chart
            title="Memory"
            :series="[{ name: 'Memory', points: metrics.data.value.map((m) => [m.ts, m.memoryUsedMb]) }]"
            :format="mb"
          />
        </div>
      </section></div
  ></Load>
  <Modal
    :open="adding"
    wide
    title="Add server"
    description="Use a clean Ubuntu or Debian server that can reach this one over a private network."
    @update:open="close"
  >
    <form v-if="!token" class="grid gap-4" @submit.prevent="create.mutate()">
      <Field v-slot="x" label="Name"><input :id="x.id" v-model="f.name" class="input" required /></Field
      ><label class="flex gap-2"><input v-model="f.build" type="checkbox" />Build apps</label
      ><label class="flex gap-2"><input v-model="f.runtime" type="checkbox" />Run apps and databases</label
      ><Btn type="submit" kind="primary" :disabled="!f.build && !f.runtime" :busy="create.isPending.value"
        >Create install command</Btn
      >
    </form>
    <div v-else class="grid gap-3">
      <p>Run this on the new server as an administrator. It works once and expires in an hour.</p>
      <Copy block :text="command" />
      <p class="text-ink-2">The server appears here when its agent connects.</p>
    </div>
  </Modal>
  <Confirm
    :open="!!doomed"
    :title="`Remove ${doomed?.name}?`"
    text="DeployOS stops managing it. Run worker-remove.sh on the server to clean it up."
    action="Remove server"
    :confirm="doomed?.name"
    :busy="drop.isPending.value"
    @update:open="doomed = null"
    @yes="drop.mutate()"
  />
</template>
