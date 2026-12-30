<script setup lang="ts">
import { useId } from 'vue';
defineProps<{ label: string; hint?: string; error?: string }>();
const id = useId();
</script>
<template>
  <div class="grid content-start gap-1.5">
    <label :for="id" class="text-sm font-medium">{{ label }}</label>
    <slot :id="id" :describedby="hint || error ? `${id}-d` : undefined" />
    <p v-if="error || hint" :id="`${id}-d`" class="text-xs" :class="error ? 'text-bad' : 'text-ink-2'">
      {{ error || hint }}
    </p>
  </div>
</template>
