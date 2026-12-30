<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { get, post } from '@/lib/api';
import { sha } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Field from '@/ui/Field.vue';
import BuildFields, { buildOf, emptyForm, payload } from './BuildFields.vue';
const route = useRoute(),
  router = useRouter(),
  s = useSession(),
  project = String(route.params.id),
  org = s.org!.id;
const url = ref(''),
  source = ref(''),
  name = ref(''),
  form = ref(emptyForm()),
  analysis = ref<any>(null),
  analysing = ref(false),
  error = ref(''),
  dotenv = ref('');
const connections = useGet<any[]>(`/organizations/${org}/git-connections`),
  chosen = ref('');
const repos = useGet<any>(() => (chosen.value ? `/git-connections/${chosen.value}/repositories` : null));
watch(
  () => connections.data.value,
  (c) => {
    if (c?.length && !chosen.value) chosen.value = c[0].id;
  },
);
const report = computed(() => analysis.value?.report),
  plan = computed(() => report.value?.plan);
let alive = true;
onUnmounted(() => {
  alive = false;
});
async function analyse(first = true) {
  error.value = '';
  analysing.value = true;
  try {
    let repositoryId: string | undefined;
    if (source.value)
      repositoryId = (
        await post('/repositories', { organizationId: org, connectionId: chosen.value, fullName: source.value })
      ).id;
    const { id } = await post('/repositories/analyze', {
      organizationId: org,
      repositoryUrl: source.value || url.value,
      repositoryId,
      rootDirectory: form.value.rootDirectory,
      build: buildOf(form.value),
      ...(first ? {} : { branch: form.value.branch }),
    });
    let a: any;
    do {
      await new Promise((r) => setTimeout(r, 1000));
      a = await get(`/analyses/${id}`);
    } while (alive && a.status === 'PENDING');
    if (a.status === 'FAILED') {
      error.value = a.error;
      if (!analysis.value)
        analysis.value =
          first && /start command|No supported|root directory/i.test(a.error) ? { branches: [], repositoryId } : null;
      return;
    }
    analysis.value = { ...a, repositoryId };
    if (first) {
      form.value.branch = a.branches[0] ?? 'main';
      name.value ||=
        (source.value || url.value)
          .replace(/\.git$/, '')
          .split('/')
          .pop() ?? '';
      Object.assign(form.value, { cpu: a.report.plan.recommended.cpu, memoryMb: a.report.plan.recommended.memoryMb });
      dotenv.value = a.report.plan.requiredVariables.map((v: string) => `${v}=`).join('\n');
    }
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    analysing.value = false;
  }
}
const reset = () => {
  analysis.value = null;
  error.value = '';
};
const deploy = useAction(
  async () => {
    const service = await post('/services', {
      projectId: project,
      name: name.value,
      repositoryUrl: source.value || url.value,
      repositoryId: analysis.value.repositoryId,
      ...payload(form.value),
    });
    if (/=\s*\S/.test(dotenv.value))
      await post(`/projects/${project}/variables/import`, {
        serviceId: service.id,
        dotenv: dotenv.value
          .split('\n')
          .filter((l) => /=\s*\S/.test(l))
          .join('\n'),
      });
    return post('/deployments', { serviceId: service.id });
  },
  { then: (d) => router.push(`/deployments/${d.id}`) },
);
</script>
<template>
  <div class="max-w-3xl">
    <h1 class="mb-6">New service</h1>
    <form class="panel grid gap-4 p-5" @submit.prevent="analyse()">
      <h2>Repository</h2>
      <template v-if="!analysis">
        <Field v-if="connections.data.value?.length" v-slot="x" label="From GitHub"
          ><div class="grid gap-2">
            <select v-if="connections.data.value.length > 1" v-model="chosen" class="input" aria-label="GitHub account">
              <option v-for="c in connections.data.value" :key="c.id" :value="c.id">
                {{ c.accountLogin }}
              </option></select
            ><select :id="x.id" v-model="source" class="input">
              <option value="">{{ repos.isPending.value ? 'Loading repositories…' : 'Use a URL instead' }}</option>
              <option v-for="r in repos.data.value?.items" :key="r.fullName" :value="r.fullName">
                {{ r.fullName }}{{ r.isPrivate ? ' (private)' : '' }}
              </option>
            </select>
          </div></Field
        >
        <Field
          v-if="!source"
          v-slot="x"
          label="Public repository URL"
          hint="Connect GitHub in Settings to use private repositories and deploy on push"
          ><input
            :id="x.id"
            v-model="url"
            class="input"
            required
            placeholder="https://github.com/owner/repository"
            :aria-describedby="x.describedby"
        /></Field>
        <Field
          v-slot="x"
          label="Root directory (optional)"
          hint="For monorepos, the folder of the app you want to deploy"
          ><input
            :id="x.id"
            v-model="form.rootDirectory"
            class="input font-mono"
            placeholder="apps/web"
            :aria-describedby="x.describedby"
        /></Field>
      </template>
      <div v-else class="flex items-center justify-between gap-4">
        <p class="truncate font-medium">{{ source || url }}</p>
        <Btn small @click="reset">Change</Btn>
      </div>
      <p v-if="error" role="alert" class="text-bad">{{ error }}</p>
      <Btn v-if="!analysis" class="justify-self-start" type="submit" kind="primary" :busy="analysing">{{
        analysing ? 'Reading repository' : 'Continue'
      }}</Btn>
    </form>
    <form v-if="analysis" class="mt-6 grid gap-6" @submit.prevent="deploy.mutate()">
      <section v-if="plan" class="panel p-5">
        <h2>What we found</h2>
        <p class="mt-2 text-base">
          {{ [plan.framework, plan.language, plan.runtimeVersion].filter(Boolean).join(' · ')
          }}<span class="font-mono text-xs text-ink-2">{{ ' ' }}at {{ sha(analysis.commitSha) }}</span>
        </p>
        <ul class="mt-3 grid gap-1 text-ink-2">
          <li v-for="e in report.evidence" :key="e.file + e.finding">
            {{ e.finding }} <span class="font-mono text-xs">{{ e.file }}</span>
          </li>
        </ul>
        <ul v-if="report.warnings.length" class="mt-3 grid gap-1 text-warn">
          <li v-for="w in report.warnings" :key="w">{{ w }}</li>
        </ul>
        <details v-if="plan.dockerfile" class="mt-3">
          <summary class="link">Show the generated Dockerfile</summary>
          <pre class="mt-2 overflow-x-auto rounded-md bg-sunken p-3 font-mono text-xs">{{ plan.dockerfile }}</pre>
        </details>
      </section>
      <section class="panel grid gap-4 p-5">
        <h2>Configuration</h2>
        <div class="grid gap-4 sm:grid-cols-2">
          <Field v-slot="x" label="Service name"
            ><input :id="x.id" v-model="name" class="input" required maxlength="80" /></Field
          ><Field v-slot="x" label="Branch"
            ><select
              v-if="analysis.branches.length"
              :id="x.id"
              v-model="form.branch"
              class="input"
              @change="analyse(false)"
            >
              <option v-for="b in analysis.branches" :key="b">{{ b }}</option></select
            ><input v-else :id="x.id" v-model="form.branch" class="input" required
          /></Field>
        </div>
        <BuildFields v-model="form" :plan="plan" /><Btn
          class="justify-self-start"
          :busy="analysing"
          @click="analyse(false)"
          >Check again</Btn
        >
      </section>
      <section class="panel p-5">
        <Field
          v-slot="x"
          label="Environment variables"
          :hint="
            plan?.requiredVariables.length
              ? 'These names came from the repository. Empty ones are skipped.'
              : 'One KEY=value per line. Stored encrypted.'
          "
        >
          <textarea
            :id="x.id"
            v-model="dotenv"
            class="input font-mono"
            rows="5"
            placeholder="KEY=value"
            :aria-describedby="x.describedby"
          />
        </Field>
      </section>
      <Btn class="justify-self-start" type="submit" kind="primary" :busy="deploy.isPending.value">Deploy</Btn>
    </form>
  </div>
</template>
