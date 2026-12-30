<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { duration } from '@/lib/format';
import { isBusy } from '@/lib/use';
/** Shows where a deployment spent its time. Each segment is as wide as the time it took. */
const p = defineProps<{ events: { toState: string; createdAt: string }[]; state: string }>();
const now = ref(Date.now()),
  timer = setInterval(() => (now.value = Date.now()), 1000);
onUnmounted(() => clearInterval(timer));
const GROUPS = [
  ['Wait', ['QUEUED', 'PREPARING']],
  ['Clone', ['CLONING', 'DETECTING']],
  ['Build', ['BUILDING', 'PUSHING']],
  ['Start', ['ROLLING_BACK', 'SCHEDULING', 'STARTING']],
  ['Health', ['HEALTH_CHECKING']],
] as const;
const steps = computed(() => {
  const spent = new Map<string, number>();
  let current = '',
    failedIn = '';
  p.events.forEach((e, i) => {
    const g = GROUPS.find(([, s]) => (s as readonly string[]).includes(e.toState))?.[0];
    if (!g) {
      if (['FAILED', 'CANCELLED'].includes(e.toState)) failedIn = current;
      return;
    }
    current = g;
    const next = p.events[i + 1];
    spent.set(
      g,
      (spent.get(g) ?? 0) +
        (next ? Date.parse(next.createdAt) : isBusy(p.state) ? now.value : Date.parse(e.createdAt)) -
        Date.parse(e.createdAt),
    );
  });
  return GROUPS.map(([name]) => ({
    name,
    ms: spent.get(name) ?? null,
    tone: failedIn === name ? 'bad' : isBusy(p.state) && current === name ? 'busy' : spent.has(name) ? 'good' : 'idle',
  }));
});
const total = computed(() =>
  Math.max(
    1,
    steps.value.reduce((n, s) => n + (s.ms ?? 0), 0),
  ),
);
</script>
<template>
  <ol class="flex gap-0.5" aria-label="Deployment steps">
    <li
      v-for="s in steps"
      :key="s.name"
      class="min-w-14 basis-0"
      :style="{ flexGrow: s.ms === null ? 0.05 : Math.max(0.12, s.ms / total) }"
    >
      <div
        class="h-1.5 rounded-sm"
        :class="{ 'animate-pulse': s.tone === 'busy', 'opacity-30': s.tone === 'idle' }"
        :style="{ background: `var(--${s.tone}-dot)` }"
      />
      <p class="mt-2 text-xs font-medium" :class="{ 'text-bad': s.tone === 'bad', 'text-ink-3': s.tone === 'idle' }">
        {{ s.name
        }}<span class="sr-only">{{
          { good: ' finished', bad: ' failed', busy: ' running', idle: ' not run' }[s.tone]
        }}</span>
      </p>
      <p class="text-xs text-ink-2 tabular-nums">{{ s.ms === null ? '–' : duration(s.ms) }}</p>
    </li>
  </ol>
</template>
