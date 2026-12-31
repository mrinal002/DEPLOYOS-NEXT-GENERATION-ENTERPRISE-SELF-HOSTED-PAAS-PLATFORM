<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { get, patch, post } from '@/lib/api';
import { sha } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Field from '@/ui/Field.vue';
import StackForm from './StackForm.vue';
import BuildFields, { buildOf, emptyForm, payload } from './BuildFields.vue';
const route = useRoute(),
  router = useRouter(),
  s = useSession(),
  inProject = route.params.id ? String(route.params.id) : '',
  org = s.org!.id;
const url = ref(''),
  source = ref(''),
  name = ref(''),
  form = ref(emptyForm()),
  analysis = ref<any>(null),
  analysing = ref(false),
  error = ref(''),
  dotenv = ref(''),
  projectId = ref(inProject),
  projectName = ref(''),
  serviceId = ref(''),
  search = ref(''),
  typed = ref('');
const status = useGet<any>('/auth/status'),
  projects = useGet<any[]>(() => (inProject ? null : `/organizations/${org}/projects`));
let typing: ReturnType<typeof setTimeout>;
watch(typed, (v) => {
  clearTimeout(typing);
  typing = setTimeout(() => (search.value = v.trim()), 300);
});
const connections = useGet<any[]>(`/organizations/${org}/git-connections`),
  chosen = ref('');
const repos = useGet<any>(() =>
  chosen.value ? `/git-connections/${chosen.value}/repositories?q=${encodeURIComponent(search.value)}` : null,
);
watch(
  () => connections.data.value,
  (c) => {
    if (c?.length && !chosen.value) chosen.value = c[0].id;
  },
);
const connect = `/api/v1/auth/github/connect?organizationId=${org}&next=new`;
const report = computed(() => analysis.value?.report),
  plan = computed(() => report.value?.plan);
const stackOf = (a: any) => (inProject ? null : a.report.stack);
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
    if (stackOf(a))
      offer.value = {
        ...analysis.value,
        stack: a.report.stack,
        branch: first ? (a.branches[0] ?? 'main') : form.value.branch,
      };
    if (a.report.apps?.length) apps.value = a.report.apps;
    if (first) {
      form.value.branch = a.branches[0] ?? 'main';
      name.value ||=
        (source.value || url.value)
          .replace(/\.git$/, '')
          .split('/')
          .pop() ?? '';
      projectName.value ||= name.value;
      if (a.report.plan) suggest(a.report.plan);
      else if (a.report.apps.length === 1 && !stackOf(a)) await choose(a.report.apps[0]);
    }
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    analysing.value = false;
  }
}
function suggest(p: any) {
  Object.assign(form.value, { cpu: p.recommended.cpu, memoryMb: p.recommended.memoryMb });
  dotenv.value = p.requiredVariables.map((v: string) => `${v}=`).join('\n');
}
/** Apps offered for this repository. Kept while one of them is being looked at, so another can be chosen. */
const apps = ref<any[]>([]);
async function choose(a: any) {
  Object.assign(form.value, {
    rootDirectory: a.rootDirectory,
    builder: a.dockerfilePath ? 'dockerfile' : 'auto',
    dockerfilePath: a.dockerfilePath && a.dockerfilePath !== 'Dockerfile' ? a.dockerfilePath : '',
  });
  name.value = a.path.split('/').pop();
  await analyse(false);
  if (plan.value) suggest(plan.value);
}
const isChosen = (a: any) =>
  form.value.rootDirectory === a.rootDirectory &&
  (form.value.dockerfilePath || 'Dockerfile') === (a.dockerfilePath ?? 'Dockerfile');
/** The whole project is offered first when the repository describes one. Kept while a single app is looked at. */
const offer = ref<any>(null),
  whole = ref(true);
async function again(branch: string) {
  Object.assign(form.value, { branch, rootDirectory: '', builder: 'auto', dockerfilePath: '' });
  await analyse(false);
}
const reset = () => {
  whole.value = true;
  offer.value = null;
  apps.value = [];
  Object.assign(form.value, { rootDirectory: '', builder: 'auto', dockerfilePath: '' });
  analysis.value = null;
  error.value = '';
};
const deploy = useAction(
  async () => {
    // What was already created is kept, so pressing Deploy again after an error continues instead of starting over.
    if (!projectId.value)
      projectId.value = (await post('/projects', { organizationId: org, name: projectName.value })).id;
    const settings = {
      name: name.value,
      repositoryUrl: source.value || url.value,
      repositoryId: analysis.value.repositoryId,
      ...payload(form.value),
    };
    if (serviceId.value) await patch(`/services/${serviceId.value}`, settings);
    else serviceId.value = (await post('/services', { projectId: projectId.value, ...settings })).id;
    if (/=\s*\S/.test(dotenv.value))
      await post(`/projects/${projectId.value}/variables/import`, {
        serviceId: serviceId.value,
        dotenv: dotenv.value
          .split('\n')
          .filter((l) => /=\s*\S/.test(l))
          .join('\n'),
      });
    return post('/deployments', { serviceId: serviceId.value });
  },
  { then: (d) => router.push(`/deployments/${d.id}`) },
);
</script>
<template>
  <div class="max-w-3xl">
    <h1 class="mb-6">{{ inProject ? 'New service' : 'Deploy from GitHub' }}</h1>
    <form class="panel grid gap-4 p-5" @submit.prevent="analyse()">
      <h2>Repository</h2>
      <template v-if="!analysis">
        <div v-if="connections.data.value?.length" class="grid gap-2">
          <div class="flex gap-2">
            <select
              v-if="connections.data.value.length > 1"
              v-model="chosen"
              class="input w-auto"
              aria-label="GitHub account"
            >
              <option v-for="c in connections.data.value" :key="c.id" :value="c.id">
                {{ c.accountLogin }}
              </option></select
            ><input
              v-model="typed"
              class="input"
              type="search"
              placeholder="Search repositories"
              aria-label="Search repositories"
            />
          </div>
          <div v-if="repos.error.value" role="alert" class="flex items-center justify-between gap-3 text-bad">
            {{ repos.error.value.message }}<Btn small :href="connect">Reconnect GitHub</Btn>
          </div>
          <p v-else-if="repos.isPending.value" class="p-3 text-ink-2">Loading repositories…</p>
          <p v-else-if="!repos.data.value?.items.length" class="p-3 text-ink-2">
            No repository matches.
            <a class="link" :href="`/api/v1/auth/github/install?organizationId=${org}`">Share more repositories</a>
          </p>
          <div v-else class="max-h-72 overflow-y-auto rounded-md border" role="radiogroup" aria-label="Repository">
            <label
              v-for="r in repos.data.value.items"
              :key="r.fullName"
              class="flex cursor-pointer items-center gap-3 border-b px-3 py-2 last:border-0 hover:bg-sunken"
              ><input v-model="source" type="radio" name="repository" :value="r.fullName" /><span
                class="min-w-0 flex-1 truncate"
                >{{ r.fullName }}</span
              ><span class="text-xs text-ink-2">{{ r.isPrivate ? 'Private' : 'Public' }}</span></label
            >
          </div>
          <button v-if="source" type="button" class="link justify-self-start" @click="source = ''">
            Use a public URL instead
          </button>
        </div>
        <div v-else-if="status.data.value?.github" class="flex flex-wrap items-center gap-3">
          <Btn :href="connect">Connect GitHub</Btn>
          <p class="text-ink-2">to choose from your repositories, private ones too, or paste a public URL.</p>
        </div>
        <Field
          v-if="!source"
          v-slot="x"
          label="Public repository URL"
          hint="Any public repository on a supported Git host"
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
    <div v-if="offer" class="mt-6 flex flex-wrap gap-2" role="group" aria-label="What to deploy">
      <Btn :kind="whole ? 'primary' : undefined" :aria-pressed="whole" @click="whole = true"
        >Whole project · {{ offer.stack.services.length }} services</Btn
      ><Btn :kind="whole ? undefined : 'primary'" :aria-pressed="!whole" @click="whole = false">One app only</Btn>
    </div>
    <StackForm
      v-if="offer && whole"
      :key="offer.id"
      class="mt-6"
      :analysis="offer"
      :organization-id="org"
      :suggested-name="projectName"
      @branch="again"
    />
    <form v-else-if="analysis" class="mt-6 grid gap-6" @submit.prevent="deploy.mutate()">
      <section v-if="apps.length" class="panel grid gap-3 p-5">
        <h2>{{ apps.length === 1 ? 'The app is in a subfolder' : `This repository has ${apps.length} apps` }}</h2>
        <p v-if="apps.length > 1" class="text-ink-2">
          Choose one to deploy, and add the others to the same project afterwards.
          <template v-if="!offer"
            >Apps that work together usually also need a database and settings that point at each other.</template
          >
        </p>
        <div class="flex flex-wrap gap-2">
          <Btn
            v-for="a in apps"
            :key="a.path"
            :kind="isChosen(a) ? 'primary' : undefined"
            :aria-pressed="isChosen(a)"
            :disabled="analysing"
            @click="choose(a)"
            >{{ a.path }} · {{ a.framework ?? a.language }}</Btn
          >
        </div>
      </section>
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
          <template v-if="!inProject"
            ><Field v-slot="x" label="Project"
              ><select :id="x.id" v-model="projectId" class="input" :disabled="!!serviceId">
                <option value="">New project</option>
                <option v-for="p in projects.data.value" :key="p.id" :value="p.id">{{ p.name }}</option>
              </select></Field
            ><Field v-if="!projectId" v-slot="x" label="Project name"
              ><input :id="x.id" v-model="projectName" class="input" required maxlength="80" /></Field
          ></template>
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
      <Btn
        class="justify-self-start"
        type="submit"
        kind="primary"
        :busy="deploy.isPending.value"
        :disabled="analysing || (!!apps.length && !plan)"
        >Deploy</Btn
      >
    </form>
  </div>
</template>
