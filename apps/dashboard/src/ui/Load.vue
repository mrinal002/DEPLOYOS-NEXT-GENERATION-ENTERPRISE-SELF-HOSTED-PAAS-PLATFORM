<script setup lang="ts">
import { TriangleAlert } from 'lucide-vue-next';
import Btn from './Btn.vue';
defineProps<{
  q: { isPending: { value: boolean } | boolean; error: any; data: any; refetch: () => unknown };
  rows?: number;
}>();
const val = (x: any) => (x && typeof x === 'object' && 'value' in x ? x.value : x);
</script>
<template>
  <div v-if="val(q.error) && !val(q.data)" role="alert" class="panel flex flex-col items-start gap-3 p-6">
    <p class="flex items-center gap-2 font-medium">
      <TriangleAlert class="size-4 text-bad" aria-hidden="true" />{{ val(q.error).message }}
    </p>
    <p v-if="val(q.error).requestId" class="font-mono text-xs text-ink-2">Request {{ val(q.error).requestId }}</p>
    <Btn small @click="q.refetch()">Try again</Btn>
  </div>
  <div v-else-if="val(q.isPending)" class="grid gap-3" aria-busy="true" aria-label="Loading">
    <div v-for="i in rows ?? 3" :key="i" class="h-14 animate-pulse rounded-lg bg-sunken" />
  </div>
  <slot v-else :data="val(q.data)" />
</template>
