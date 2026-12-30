<script setup lang="ts">
import { ExternalLink } from 'lucide-vue-next';
import { computed, ref } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { post } from '@/lib/api';
import { ago, mb, sha } from '@/lib/format';
import { useSession } from '@/lib/session';
import { isBusy, useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Copy from '@/ui/Copy.vue';
import DeployRow from '@/ui/DeployRow.vue';
import Load from '@/ui/Load.vue';
import Logs from '@/ui/Logs.vue';
import State from '@/ui/State.vue';
import Tabs from '@/ui/Tabs.vue';
import DeployList from './DeployList.vue';
import Domains from './project/Domains.vue';
import Variables from './project/Variables.vue';
import ServiceCharts from './ServiceCharts.vue';
import ServiceSettings from './service/Settings.vue';
const route = useRoute(),
  router = useRouter(),
  session = useSession(),
  id = computed(() => String(route.params.id)),
  tab = computed(() => String(route.params.tab || 'overview'));
const q = useGet<any>(() => `/services/${id.value}`, 10000),
  project = useGet<any>(() => (q.data.value ? `/projects/${q.data.value.project.id}` : null));
const env = computed(
  () =>
    project.data.value?.environments.find((e: any) => e.id === route.query.env) ?? project.data.value?.environments[0],
);
const recent = useGet<any>(
  () =>
    env.value
      ? `/deployments?organizationId=${q.data.value.project.organizationId}&serviceId=${id.value}&environmentId=${env.value.id}&limit=6`
      : null,
  10000,
);
const active = computed(() => q.data.value?.active.find((a: any) => a.environmentId === env.value?.id)),
  last = computed(() => recent.data.value?.items[0]);
const url = computed(() =>
  active.value ? q.data.value.urls.find((u: any) => u.environmentId === env.value?.id)?.url : null,
);
const crashed = computed(() => active.value?.containers.find((c: any) => c.status === 'CRASHED'));
const state = computed(() =>
  last.value && isBusy(last.value.state)
    ? last.value.state
    : crashed.value
      ? 'CRASHED'
      : active.value
        ? 'ACTIVE'
        : last.value
          ? last.value.state === 'FAILED'
            ? 'FAILED'
            : 'STOPPED'
          : 'NEVER',
);
const stopping = ref(false),
  ask = computed(() => `?environmentId=${env.value?.id}`);
const deploy = useAction(() => post('/deployments', { serviceId: id.value, environmentId: env.value.id }), {
  then: (d) => router.push(`/deployments/${d.id}`),
});
const operate = useAction((what: 'restart' | 'stop' | 'start') => post(`/services/${id.value}/${what}${ask.value}`), {
  done: 'Request sent',
  then: () => {
    stopping.value = false;
  },
});
const tabs = computed(() =>
  [
    ['', 'Overview'],
    ['deployments', 'Deployments'],
    ['logs', 'Logs'],
    ['metrics', 'Metrics'],
    ['variables', 'Variables'],
    ['domains', 'Domains'],
    ['settings', 'Settings'],
  ].map(([p, name]) => ({ name: name!, to: `/services/${id.value}${p ? `/${p}` : ''}` })),
);
</script>
<template>
  <Load :q="q" v-slot="{ data: s }"
    ><Load :q="project"
      ><template v-if="env">
        <p class="mb-1 text-ink-2">
          <RouterLink class="link" :to="`/projects/${s.project.id}`">{{ s.project.name }}</RouterLink>
        </p>
        <div class="mb-4 flex flex-wrap items-center gap-3">
          <h1 class="truncate">{{ s.name }}</h1>
          <State :value="state" /><select
            v-if="project.data.value.environments.length > 1"
            class="input w-auto"
            aria-label="Environment"
            :value="env.id"
            @change="router.replace({ query: { env: ($event.target as HTMLSelectElement).value } })"
          >
            <option v-for="e in project.data.value.environments" :key="e.id" :value="e.id">{{ e.name }}</option>
          </select>
          <div class="flex flex-wrap gap-2 sm:ml-auto">
            <template v-if="session.can('service.operate')"
              ><template v-if="active"
                ><Btn :busy="operate.isPending.value" @click="operate.mutate('restart')">Restart</Btn
                ><Btn @click="stopping = true">Stop</Btn></template
              ><Btn v-else-if="state === 'STOPPED'" :busy="operate.isPending.value" @click="operate.mutate('start')"
                >Start</Btn
              ></template
            ><Btn
              v-if="session.can('deployment.create')"
              kind="primary"
              :busy="deploy.isPending.value"
              @click="deploy.mutate()"
              >Deploy</Btn
            >
          </div>
        </div>
        <Tabs :tabs="tabs" label="Service" class="mb-6" />
        <template v-if="tab === 'overview'">
          <div v-if="crashed" role="alert" class="mb-6 rounded-lg border border-[var(--bad-dot)] p-4">
            <p class="font-medium text-bad">The app has crashed</p>
            <p>
              {{ crashed.lastError }}. <RouterLink class="link" :to="`/services/${id}/logs`">Read the logs</RouterLink>
            </p>
          </div>
          <section class="panel mb-8 p-5">
            <template v-if="active"
              ><a
                v-if="url"
                :href="url"
                target="_blank"
                rel="noopener"
                class="link inline-flex max-w-full items-center gap-1.5 text-base font-medium"
                ><span class="truncate">{{ url }}</span
                ><ExternalLink class="size-4 shrink-0" aria-label="opens in a new tab"
              /></a>
              <p v-else class="text-base font-medium">Private service</p>
              <dl class="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <dt class="text-xs text-ink-2">Version</dt>
                  <dd>
                    <RouterLink class="link" :to="`/deployments/${active.id}`">#{{ active.number }}</RouterLink>
                    <span class="font-mono text-xs">{{ sha(active.commitSha) }}</span>
                  </dd>
                  <dd class="truncate text-xs text-ink-2">{{ active.commitMessage }}</dd>
                </div>
                <div>
                  <dt class="text-xs text-ink-2">Live since</dt>
                  <dd>{{ ago(active.finishedAt) }}</dd>
                </div>
                <div>
                  <dt class="text-xs text-ink-2">Internal address</dt>
                  <dd><Copy :text="s.slug" /></dd>
                </div>
                <div>
                  <dt class="text-xs text-ink-2">Limits</dt>
                  <dd>{{ active.config.cpu }} CPU, {{ mb(active.config.memoryMb) }}</dd>
                </div>
              </dl>
              <table class="mt-5 w-full">
                <thead>
                  <tr class="border-t">
                    <th class="th pl-0">Copy</th>
                    <th class="th">Status</th>
                    <th class="th">Server</th>
                    <th class="th">Restarts</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="c in active.containers" :key="c.id" class="border-t">
                    <td class="td pl-0">{{ c.replica + 1 }}</td>
                    <td class="td"><State :value="c.status" /></td>
                    <td class="td">{{ c.server.name }}</td>
                    <td class="td tabular-nums">{{ c.restartCount }}</td>
                  </tr>
                </tbody>
              </table></template
            >
            <p v-else class="text-ink-2">
              Nothing is running in {{ env.name }}.
              {{ last ? 'Deploy or start it to bring it online.' : 'Deploy it to bring it online.' }}
            </p>
          </section>
          <h2 v-if="recent.data.value?.items.length" class="mb-3">Recent deployments</h2>
          <div v-if="recent.data.value?.items.length" class="panel overflow-hidden">
            <DeployRow v-for="d in recent.data.value.items" :key="d.id" :d="d" />
          </div>
          <p v-if="!s.pushDeploys" class="mt-4 text-ink-2">
            This repository is not connected through GitHub, so pushes do not deploy it.
            <RouterLink class="link" to="/settings/git">Connect GitHub</RouterLink>
          </p>
        </template>
        <DeployList
          v-else-if="tab === 'deployments'"
          :organization="s.project.organizationId"
          :service="id"
          :environment="env.id"
        />
        <Logs
          v-else-if="tab === 'logs'"
          :base="`/services/${id}`"
          :channel="`service:${id}`"
          kind="RUNTIME"
          live
          tall
        />
        <ServiceCharts v-else-if="tab === 'metrics'" :service="id" :environment="env.id" />
        <Variables
          v-else-if="tab === 'variables'"
          :key="env.id"
          :project="project.data.value"
          :env="env"
          :service="s"
        />
        <Domains v-else-if="tab === 'domains'" :project="project.data.value" :env="env" :service="s" />
        <ServiceSettings v-else-if="tab === 'settings'" :key="s.id" :service="s" />
        <Confirm
          v-model:open="stopping"
          :title="`Stop ${s.name}?`"
          text="It goes offline until you start it again."
          action="Stop service"
          :busy="operate.isPending.value"
          @yes="operate.mutate('stop')"
        /> </template></Load
  ></Load>
</template>
