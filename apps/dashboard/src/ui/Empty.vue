<script setup lang="ts">
defineProps<{ title: string }>();
</script>
<template>
  <div class="panel flex flex-col items-start gap-3 border-dashed p-8">
    <p class="font-medium">{{ title }}</p>
    <p class="max-w-prose text-ink-2"><slot /></p>
    <slot name="action" />
  </div>
</template>
