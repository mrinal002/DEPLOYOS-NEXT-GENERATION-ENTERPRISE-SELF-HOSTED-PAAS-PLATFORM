<script setup lang="ts">
const p = defineProps<{ label: string; used: number; total: number; text: string }>();
const pct = () => (p.total ? Math.min(100, (p.used / p.total) * 100) : 0);
</script>
<template>
  <div class="min-w-0">
    <div class="mb-1 flex justify-between gap-2 text-xs">
      <span class="text-ink-2">{{ label }}</span><span class="tabular-nums">{{ text }}</span>
    </div>
    <div
      class="h-1.5 overflow-hidden rounded-full bg-sunken"
      role="meter"
      :aria-label="label"
      :aria-valuenow="Math.round(pct())"
      aria-valuemin="0"
      aria-valuemax="100"
    >
      <div
        class="h-full rounded-full"
        :style="{
          width: `${pct()}%`,
          background: pct() > 90 ? 'var(--bad-dot)' : pct() > 75 ? 'var(--warn-dot)' : 'var(--s1)',
        }"
      />
    </div>
  </div>
</template>
