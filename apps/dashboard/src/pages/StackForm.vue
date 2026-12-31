<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { toast } from 'vue-sonner';
import { post } from '@/lib/api';
import { sha } from '@/lib/format';
import { useAction } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Field from '@/ui/Field.vue';
/** Creates one project with every service of the repository's Compose files. */
const p = defineProps<{ analysis: any; organizationId: string; suggestedName: string }>();
const emit = defineEmits<{ branch: [name: string] }>();
const router = useRouter(),
  stack = p.analysis.stack,
  name = ref(p.suggestedName),
  services = reactive<any[]>(
    stack.services.map((s: any) => ({ ...s, include: true, published: s.published ?? '', offered: s.published })),
  ),
  values = reactive<Record<string, string>>(
    Object.fromEntries(stack.variables.map((v: any) => [v.key, v.generate ? '' : v.value])),
  );
const accepted = ref(false);
const offers = services.some((s) => s.published),
  usesOffers = computed(() => services.every((s) => !s.offered || s.published));
const useOffers = (on: boolean) => services.forEach((s) => s.offered && (s.published = on ? s.offered : ''));
const blank = (v: any) => v.required && !v.value && !v.generate;
const groups = computed(() => ({
  needed: stack.variables.filter(blank),
  generated: stack.variables.filter((v: any) => v.generate),
  rest: stack.variables.filter((v: any) => !v.generate && !blank(v)),
}));
const memory = computed(() => services.filter((s) => s.include).reduce((n, s) => n + s.memoryMb, 0));
const addresses = computed(() => {
  const named = stack.hosts.filter((h: any) => !h.example.startsWith('localhost:'));
  return services
    .filter((s) => s.include && s.isPublic)
    .reduce((n, s) => n + Math.max(1, named.filter((h: any) => h.service === s.name).length), 0);
});
const deploy = useAction(
  () =>
    post('/stacks', {
      organizationId: p.organizationId,
      analysisId: p.analysis.id,
      repositoryId: p.analysis.repositoryId,
      name: name.value,
      accepted: accepted.value,
      branch: p.analysis.branch,
      variables: Object.fromEntries(
        stack.variables
          .filter((v: any) => values[v.key] && values[v.key] !== v.value)
          .map((v: any) => [v.key, values[v.key]]),
      ),
      services: services.map((s) => ({
        name: s.name,
        include: s.include,
        isPublic: s.isPublic,
        cpu: s.cpu,
        memoryMb: s.memoryMb,
        ...(s.published.trim() ? { image: s.published.trim() } : {}),
      })),
    }),
  {
    then: (r) => {
      for (const e of r.errors) toast.error(e);
      void router.push(`/projects/${r.projectId}`);
    },
  },
);
</script>
<template>
  <form class="grid gap-6" @submit.prevent="deploy.mutate()">
    <section class="panel grid gap-4 p-5">
      <div>
        <h2>One project, {{ services.length }} services</h2>
        <p class="mt-1 text-ink-2">
          <template v-if="stack.files.length"
            >Read from <span class="font-mono text-xs">{{ stack.files.join(', ') }}</span></template
          ><template v-else>Put together from the apps in this repository</template> at
          <span class="font-mono text-xs">{{ sha(analysis.commitSha) }}</span>. They start in the right order and reach
          each other by name.
        </p>
      </div>
      <div class="grid gap-4 sm:grid-cols-2">
        <Field v-slot="x" label="Project name"
          ><input :id="x.id" v-model="name" class="input" required maxlength="80" /></Field
        ><Field v-slot="x" label="Branch"
          ><select
            :id="x.id"
            class="input"
            :value="analysis.branch"
            @change="emit('branch', ($event.target as HTMLSelectElement).value)"
          >
            <option v-for="b in analysis.branches" :key="b">{{ b }}</option>
          </select></Field
        >
      </div>
      <label v-if="offers" class="flex gap-2"
        ><input
          type="checkbox"
          :checked="usesOffers"
          @change="useOffers(($event.target as HTMLInputElement).checked)"
        /><span
          >Use the project's ready-made images<span class="block text-xs text-ink-2"
            >Starts in minutes and needs no memory for building. Turn this off to build your own changes from the
            branch.</span
          ></span
        ></label
      >
      <ul v-if="stack.warnings.length" class="grid gap-1 text-warn">
        <li v-for="w in stack.warnings" :key="w">{{ w }}</li>
      </ul>
    </section>
    <section class="panel overflow-hidden">
      <h2 class="p-5 pb-3">Services</h2>
      <div v-for="s in services" :key="s.name" class="flex flex-wrap items-center gap-3 border-t px-5 py-3">
        <label class="flex min-w-0 flex-1 basis-60 items-center gap-3"
          ><input v-model="s.include" type="checkbox" /><span class="min-w-0"
            ><span class="block truncate font-medium">{{ s.name }}</span
            ><span class="block truncate text-xs text-ink-2"
              >{{ s.image || s.published ? 'Published image' : `Built from ${s.rootDirectory || 'the repository'}`
              }}{{ s.volumes.length ? ` · ${s.volumes.length} volume${s.volumes.length > 1 ? 's' : ''}` : ''
              }}{{ s.once ? ' · Runs once' : '' }}</span
            ></span
          ></label
        >
        <label v-if="!s.once && !s.portless" class="flex items-center gap-2 text-xs text-ink-2"
          ><input v-model="s.isPublic" type="checkbox" :disabled="!s.include" />Public address</label
        >
        <label class="flex items-center gap-2 text-xs text-ink-2"
          >Memory, MB<input
            v-model.number="s.memoryMb"
            class="input w-24"
            type="number"
            min="64"
            required
            :disabled="!s.include"
        /></label>
        <label v-if="!s.image && s.include" class="flex basis-full items-center gap-2 pl-7 text-xs text-ink-2"
          >Published image<input
            v-model="s.published"
            class="input min-w-0 flex-1 font-mono"
            placeholder="Empty builds it from the repository"
        /></label>
      </div>
      <p class="border-t px-5 py-3 text-xs text-ink-2">
        {{ memory }} MB of memory in total · {{ addresses }} public address{{ addresses === 1 ? '' : 'es' }}. Large
        builds can need 4 GB of free memory. A published image needs none.
      </p>
    </section>
    <section class="panel grid gap-4 p-5">
      <h2>Settings</h2>
      <template v-if="groups.needed.length"
        ><p class="text-ink-2">The repository gives no value for these.</p>
        <Field v-for="v in groups.needed" :key="v.key" v-slot="x" :label="v.key"
          ><input
            :id="x.id"
            v-model="values[v.key]"
            class="input font-mono"
            :type="v.secret ? 'password' : 'text'"
            autocomplete="off"
            required /></Field
      ></template>
      <p v-if="groups.generated.length" class="text-ink-2">
        {{ groups.generated.length }} passwords and keys are created for you and stored encrypted. Example addresses are
        replaced with the project's own.
      </p>
      <details v-if="groups.generated.length">
        <summary class="link">Use my own passwords and keys</summary>
        <div class="mt-3 grid gap-3">
          <Field v-for="v in groups.generated" :key="v.key" v-slot="x" :label="v.key"
            ><input
              :id="x.id"
              v-model="values[v.key]"
              class="input font-mono"
              type="password"
              autocomplete="new-password"
              placeholder="Created for you"
          /></Field>
        </div>
      </details>
      <details v-if="groups.rest.length">
        <summary class="link">Change {{ groups.rest.length }} other settings</summary>
        <div class="mt-3 grid gap-3 sm:grid-cols-2">
          <Field v-for="v in groups.rest" :key="v.key" v-slot="x" :label="v.key"
            ><input
              :id="x.id"
              v-model="values[v.key]"
              class="input font-mono"
              :placeholder="v.required ? '' : 'Empty'"
              autocomplete="off"
          /></Field>
        </div>
      </details>
    </section>
    <section v-if="stack.confirm?.length" class="panel grid gap-3 p-5">
      <h2>Before you deploy</h2>
      <p v-for="c in stack.confirm" :key="c" class="text-warn">{{ c }}</p>
      <label class="flex gap-2"
        ><input v-model="accepted" type="checkbox" required />I understand, deploy it anyway</label
      >
    </section>
    <Btn class="justify-self-start" type="submit" kind="primary" :busy="deploy.isPending.value">Deploy project</Btn>
  </form>
</template>
