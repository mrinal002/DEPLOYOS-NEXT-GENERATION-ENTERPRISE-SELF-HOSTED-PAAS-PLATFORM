<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { ago, duration, label, sha } from '@/lib/format';
import { isBusy } from '@/lib/use';
import State from './State.vue';
const p = defineProps<{ d: any; service?: boolean }>();
const took = computed(() =>
  p.d.finishedAt && ['ACTIVE', 'STOPPED', 'FAILED'].includes(p.d.state)
    ? duration(Date.parse(p.d.finishedAt) - Date.parse(p.d.createdAt))
    : isBusy(p.d.state)
      ? 'running'
      : '',
);
</script>
<template>
  <RouterLink
    :to="`/deployments/${d.id}`"
    class="row grid grid-cols-[6.5rem_1fr] hover:bg-sunken sm:grid-cols-[7.5rem_1fr_auto]"
  >
    <State :value="d.state" />
    <span class="min-w-0"
      ><span class="block truncate font-medium"
        ><template v-if="service">{{ d.service.name }}{{ ' ' }}</template
        >#{{ d.number }}
        <span class="font-normal text-ink-2">{{
          d.failureReason || d.commitMessage || 'Waiting for commit'
        }}</span></span
      ><span class="block truncate text-xs text-ink-2"
        ><template v-if="service">{{ d.service.project.name }} ·{{ ' ' }}</template
        >{{ d.environment.name }} · {{ d.branch
        }}<span v-if="d.commitSha" class="font-mono">{{ ' ' }}{{ sha(d.commitSha) }}</span> ·
        {{ label(d.trigger) }}</span
      ></span
    >
    <span class="col-start-2 text-xs text-ink-2 sm:col-start-3 sm:text-right"
      ><time :datetime="d.createdAt">{{ ago(d.createdAt) }}</time
      ><span v-if="took" class="tabular-nums sm:block">{{ ' ' }}{{ took }}</span></span
    >
  </RouterLink>
</template>
