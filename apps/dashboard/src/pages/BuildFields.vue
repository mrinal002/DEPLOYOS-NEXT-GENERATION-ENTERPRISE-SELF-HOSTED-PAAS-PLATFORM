<script setup lang="ts">
import Field from '@/ui/Field.vue';
/** Empty fields fall back to what DeployOS detects. */
export type Form = {
  branch: string;
  rootDirectory: string;
  builder: string;
  dockerfilePath: string;
  installCommand: string;
  buildCommand: string;
  startCommand: string;
  outputDirectory: string;
  port: string | number;
  healthPath: string;
  healthTimeout: number;
  strategy: string;
  replicas: number;
  cpu: number;
  memoryMb: number;
  autoDeploy: boolean;
  previews: boolean;
  autoRollback: boolean;
  isPublic: boolean;
};
const f = defineModel<Form>({ required: true });
defineProps<{ plan?: any }>();
</script>
<script lang="ts">
export const emptyForm = () => ({
  branch: 'main',
  rootDirectory: '',
  builder: 'auto',
  dockerfilePath: '',
  installCommand: '',
  buildCommand: '',
  startCommand: '',
  outputDirectory: '',
  workspace: '',
  port: '' as string | number,
  healthPath: '',
  healthTimeout: 120,
  strategy: 'BLUE_GREEN',
  replicas: 1,
  cpu: 0.5,
  memoryMb: 512,
  autoDeploy: true,
  previews: false,
  autoRollback: false,
  isPublic: true,
});
export const fromService = (s: any) => ({
  ...emptyForm(),
  ...Object.fromEntries(
    [
      'branch',
      'rootDirectory',
      'strategy',
      'replicas',
      'cpu',
      'memoryMb',
      'autoDeploy',
      'previews',
      'autoRollback',
      'isPublic',
    ].map((k) => [k, s[k]]),
  ),
  ...s.build,
  port: s.build.port ?? '',
  healthPath: s.healthCheck.path ?? '',
  healthTimeout: s.healthCheck.timeoutSeconds,
});
export const buildOf = (f: ReturnType<typeof emptyForm>) => ({
  builder: f.builder,
  ...Object.fromEntries(
    (['dockerfilePath', 'installCommand', 'buildCommand', 'startCommand', 'outputDirectory'] as const)
      .filter((k) => f[k])
      .map((k) => [k, f[k]]),
  ),
  ...(f.port ? { port: Number(f.port) } : {}),
  ...(f.workspace ? { workspace: f.workspace } : {}),
});
export const payload = (f: ReturnType<typeof emptyForm>) => ({
  branch: f.branch,
  rootDirectory: f.rootDirectory,
  build: buildOf(f),
  healthCheck: { path: f.healthPath || null, timeoutSeconds: f.healthTimeout },
  strategy: f.strategy,
  replicas: f.replicas,
  cpu: f.cpu,
  memoryMb: f.memoryMb,
  autoDeploy: f.autoDeploy,
  previews: f.previews,
  autoRollback: f.autoRollback,
  isPublic: f.isPublic,
});
</script>
<template>
  <div class="grid gap-4 sm:grid-cols-2">
    <Field v-slot="x" label="Builder"
      ><select :id="x.id" v-model="f.builder" class="input">
        <option value="auto">Automatic</option>
        <option value="dockerfile">Dockerfile</option>
      </select></Field
    >
    <Field
      v-slot="x"
      label="Port"
      :hint="plan ? `Detected ${plan.port} (${plan.portSource})` : 'Leave empty to detect it'"
      ><input
        :id="x.id"
        v-model="f.port"
        class="input"
        type="number"
        min="1"
        max="65535"
        :placeholder="plan ? String(plan.port) : ''"
        :aria-describedby="x.describedby"
    /></Field>
    <Field v-if="f.builder === 'dockerfile'" v-slot="x" label="Dockerfile path"
      ><input :id="x.id" v-model="f.dockerfilePath" class="input font-mono" placeholder="Dockerfile"
    /></Field>
    <template v-else
      ><Field
        v-for="[k, l] in [
          ['installCommand', 'Install command'],
          ['buildCommand', 'Build command'],
          ['outputDirectory', 'Output directory'],
        ] as const"
        :key="k"
        v-slot="x"
        :label="l"
        ><input :id="x.id" v-model="f[k]" class="input font-mono" :placeholder="plan?.[k] ?? 'None detected'" /></Field
    ></template>
    <Field v-slot="x" label="Start command"
      ><input
        :id="x.id"
        v-model="f.startCommand"
        class="input font-mono"
        :placeholder="plan?.startCommand ?? 'From the image'"
    /></Field>
    <Field v-slot="x" label="Health check path" hint="Empty means the app only has to respond"
      ><input
        :id="x.id"
        v-model="f.healthPath"
        class="input font-mono"
        placeholder="/health"
        pattern="/.*"
        :aria-describedby="x.describedby"
    /></Field>
    <Field v-slot="x" label="Health check timeout, seconds"
      ><input :id="x.id" v-model.number="f.healthTimeout" class="input" type="number" min="5" max="900" required
    /></Field>
    <Field v-slot="x" label="CPU cores"
      ><input :id="x.id" v-model.number="f.cpu" class="input" type="number" min="0.1" max="32" step="0.1" required
    /></Field>
    <Field v-slot="x" label="Memory, MB"
      ><input :id="x.id" v-model.number="f.memoryMb" class="input" type="number" min="64" step="64" required
    /></Field>
    <Field v-slot="x" label="Copies"
      ><input :id="x.id" v-model.number="f.replicas" class="input" type="number" min="1" max="10" required
    /></Field>
    <Field v-slot="x" label="How updates replace the old version"
      ><select :id="x.id" v-model="f.strategy" class="input">
        <option value="BLUE_GREEN">All at once, no downtime</option>
        <option value="ROLLING">One copy at a time, no downtime</option>
        <option value="RECREATE">Stop the old version first</option>
      </select></Field
    >
    <fieldset class="grid gap-2 sm:col-span-2">
      <legend class="sr-only">Options</legend>
      <label class="flex gap-2"><input v-model="f.isPublic" type="checkbox" />Give it a public address</label
      ><label class="flex gap-2"
        ><input v-model="f.autoDeploy" type="checkbox" />Deploy when someone pushes to this branch</label
      ><label class="flex gap-2"
        ><input v-model="f.previews" type="checkbox" />Create a preview for each pull request</label
      ><label class="flex gap-2"
        ><input v-model="f.autoRollback" type="checkbox" />Go back to the last version if a new one crashes within 10
        minutes</label
      >
    </fieldset>
  </div>
</template>
