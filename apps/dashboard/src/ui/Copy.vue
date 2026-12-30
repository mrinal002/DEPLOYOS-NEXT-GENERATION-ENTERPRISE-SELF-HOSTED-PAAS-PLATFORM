<script setup lang="ts">
import { Check, Copy } from 'lucide-vue-next';
import { ref } from 'vue';
const p = defineProps<{ text: string; block?: boolean }>();
const done = ref(false);
async function copy() {
  await navigator.clipboard.writeText(p.text);
  done.value = true;
  setTimeout(() => (done.value = false), 1500);
}
</script>
<template>
  <span
    class="inline-flex max-w-full items-center gap-2 font-mono text-xs"
    :class="{ 'flex w-full justify-between rounded-md border bg-sunken p-3': block }"
    ><span class="min-w-0" :class="block ? 'break-all whitespace-pre-wrap' : 'truncate'">{{ text }}</span
    ><button
      type="button"
      class="shrink-0 rounded p-1 text-ink-2 hover:text-ink"
      :aria-label="done ? 'Copied' : 'Copy'"
      @click="copy"
    >
      <component :is="done ? Check : Copy" class="size-3.5" /></button
  ></span>
</template>
