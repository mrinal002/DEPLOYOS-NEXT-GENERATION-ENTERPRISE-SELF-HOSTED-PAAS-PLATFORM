<script setup lang="ts">
import { computed } from 'vue';
import { label } from '@/lib/format';
const p = defineProps<{ value: string }>();
const TONE: Record<string, string> = {
  ACTIVE: 'good',
  RUNNING: 'good',
  ONLINE: 'good',
  SUCCEEDED: 'good',
  ISSUED: 'good',
  VERIFIED: 'good',
  ENABLED: 'good',
  CONNECTED: 'good',
  WORKING: 'good',
  FAILED: 'bad',
  CRASHED: 'bad',
  OFFLINE: 'bad',
  EXPIRED: 'bad',
  SUSPENDED: 'bad',
  NEEDS_ATTENTION: 'bad',
  DRAINING: 'warn',
  PENDING: 'warn',
  UNVERIFIED: 'warn',
  INVITED: 'warn',
  NEEDS_RECONNECT: 'warn',
  DISABLED: 'idle',
  STOPPED: 'idle',
  CANCELLED: 'idle',
  NEVER: 'idle',
};
const NAME: Record<string, string> = { ACTIVE: 'Live', NEVER: 'Not deployed', ENABLED: 'Active' };
const tone = computed(() => TONE[p.value] ?? 'busy');
</script>
<template>
  <span
    class="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium"
    :class="{ good: 'text-good', bad: 'text-bad', warn: 'text-warn', idle: 'text-ink-2', busy: 'text-busy' }[tone]"
  >
    <span
      class="size-2 rounded-full"
      :class="{ 'animate-pulse': tone === 'busy' }"
      :style="{ background: `var(--${tone}-dot)` }"
      aria-hidden="true"
    />{{ NAME[value] ?? label(value) }}
  </span>
</template>
