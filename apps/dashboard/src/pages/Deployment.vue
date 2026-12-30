<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { post } from '@/lib/api';
import { bytes, date, label, sha } from '@/lib/format';
import { useSession } from '@/lib/session';
import { isBusy, useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Load from '@/ui/Load.vue';
import Logs from '@/ui/Logs.vue';
import Pipeline from '@/ui/Pipeline.vue';
import State from '@/ui/State.vue';
const route = useRoute(),
  router = useRouter(),
  s = useSession(),
  id = computed(() => String(route.params.id)),
  kind = ref('');
const state = ref('');
const q = useGet<any>(
  () => `/deployments/${id.value}`,
  () => (isBusy(state.value) ? 2500 : 20000),
);
watch(
  () => q.data.value?.state,
  (v) => {
    state.value = v ?? '';
  },
);
const service = useGet<any>(() => (q.data.value ? `/services/${q.data.value.service.id}` : null)),
  url = computed(
    () => service.data.value?.urls.find((u: any) => u.environmentId === q.data.value?.environment.id)?.url,
  );
const kinds = computed(
  () =>
    kind.value ||
    (q.data.value &&
    (q.data.value.sourceDeploymentId || q.data.value.containers.length) &&
    q.data.value.state === 'FAILED'
      ? 'DEPLOY'
      : 'BUILD'),
);
const open = ref(false),
  go = (d: any) => router.push(`/deployments/${d.id}`);
const cancel = useAction(() => post(`/deployments/${id.value}/cancel`), { done: 'Deployment cancelled' }),
  again = useAction(() => post(`/deployments/${id.value}/redeploy`), { then: go }),
  back = useAction(() => post(`/deployments/${id.value}/rollback`), {
    then: (d) => {
      open.value = false;
      void go(d);
    },
  });
</script>
<template>
  <Load :q="q" v-slot="{ data: d }">
    <p class="mb-1 text-ink-2">
      <RouterLink class="link" :to="`/projects/${d.service.projectId}`">{{ d.service.project.name }}</RouterLink> /
      <RouterLink class="link" :to="`/services/${d.service.id}`">{{ d.service.name }}</RouterLink>
    </p>
    <div class="mb-6 flex flex-wrap items-center gap-3">
      <h1>Deployment #{{ d.number }}</h1>
      <State :value="d.state" />
      <div v-if="s.can('deployment.create')" class="flex gap-2 sm:ml-auto">
        <Btn v-if="isBusy(d.state)" :busy="cancel.isPending.value" @click="cancel.mutate()">Cancel</Btn
        ><template v-else
          ><Btn :busy="again.isPending.value" @click="again.mutate()">Build again</Btn
          ><Btn v-if="d.state === 'STOPPED' && !d.build?.imageRemovedAt" kind="primary" @click="open = true"
            >Roll back to this</Btn
          ></template
        >
      </div>
    </div>
    <div v-if="d.failureReason" role="alert" class="mb-6 rounded-lg border border-[var(--bad-dot)] p-4">
      <p class="font-medium text-bad">Deployment failed</p>
      <p class="break-words">{{ d.failureReason }}</p>
    </div>
    <p v-if="d.state === 'ACTIVE' && url" class="mb-6 text-base">
      Live at <a :href="url" target="_blank" rel="noopener" class="link font-medium">{{ url }}</a>
    </p>
    <section class="panel mb-6 overflow-x-auto p-5">
      <Pipeline :events="d.events" :state="d.state" />
      <dl class="mt-5 grid gap-4 border-t pt-4 sm:grid-cols-2 lg:grid-cols-4">
        <div class="min-w-0">
          <dt class="text-xs text-ink-2">Commit</dt>
          <dd class="truncate">{{ d.commitMessage || '–' }}</dd>
          <dd class="text-xs text-ink-2">
            <span class="font-mono">{{ sha(d.commitSha) }}</span> {{ d.commitAuthor }}
          </dd>
        </div>
        <div>
          <dt class="text-xs text-ink-2">Branch</dt>
          <dd>{{ d.branch }}</dd>
        </div>
        <div>
          <dt class="text-xs text-ink-2">Started by</dt>
          <dd>{{ label(d.trigger) }}, {{ date(d.createdAt) }}</dd>
        </div>
        <div>
          <dt class="text-xs text-ink-2">Image</dt>
          <dd>
            {{ d.build?.imageBytes ? bytes(d.build.imageBytes) : '–'
            }}<template v-if="d.build?.plan"
              >, {{ [d.build.plan.framework, d.build.plan.language].filter(Boolean).join(' ') }}</template
            >
          </dd>
        </div>
      </dl>
    </section>
    <div class="mb-3 flex gap-1" role="group" aria-label="Log type">
      <button
        v-for="[k, n] in [
          ['BUILD', 'Build log'],
          ['DEPLOY', 'Startup log'],
          ['RUNTIME', 'App log'],
        ]"
        :key="k"
        class="rounded-md px-3 py-1.5"
        :class="kinds === k ? 'bg-sunken font-medium' : 'text-ink-2 hover:text-ink'"
        :aria-pressed="kinds === k"
        @click="kind = k!"
      >
        {{ n }}
      </button>
    </div>
    <Logs
      :key="kinds"
      :base="`/deployments/${id}`"
      :channel="`deployment:${id}`"
      :kind="kinds"
      :live="isBusy(d.state) || (kinds === 'RUNTIME' && d.state === 'ACTIVE')"
    />
    <details class="mt-6">
      <summary class="link">History</summary>
      <ol class="mt-3 grid gap-2">
        <li v-for="e in d.events" :key="e.id" class="grid grid-cols-[10rem_9rem_1fr] gap-3 text-xs">
          <time class="text-ink-2">{{ date(e.createdAt) }}</time><span>{{ label(e.toState) }}</span
          ><span class="text-ink-2">{{ e.message }}</span>
        </li>
      </ol>
    </details>
    <Confirm
      v-model:open="open"
      safe
      :title="`Roll back to #${d.number}?`"
      text="The saved image and its variables go live once healthy. The current version keeps serving until then."
      action="Roll back"
      :busy="back.isPending.value"
      @yes="back.mutate()"
    />
  </Load>
</template>
