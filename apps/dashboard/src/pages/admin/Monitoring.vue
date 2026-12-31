<script setup lang="ts">
import { label } from '@/lib/format';
import { useGet } from '@/lib/use';
import Load from '@/ui/Load.vue';
import Infrastructure from '../Infrastructure.vue';
import Health from './Health.vue';
const q = useGet<any>('/admin/health', 10000);
</script>
<template>
  <Infrastructure title="Monitoring" />
  <Load :q="q" v-slot="{ data }"
    ><div class="mt-6 grid items-start gap-6 lg:grid-cols-2">
      <Health :health="data" />
      <section class="panel p-5">
        <h2>Work queue</h2>
        <p v-if="!data.queue.length" class="mt-3 text-ink-2">Nothing is waiting.</p>
        <p v-for="x in data.queue" :key="x.role + x.status" class="mt-2">
          {{ x.role === 'build' ? 'Builds' : 'App and database tasks' }}, {{ label(x.status).toLowerCase() }}:
          {{ x.count }}
        </p>
        <p class="mt-3 text-ink-2">
          {{ data.outbox }} events waiting to be delivered, {{ data.deadLetters }} failed for good.
        </p>
      </section>
    </div></Load
  >
</template>
