<script setup lang="ts">
import { ref } from 'vue';
import { bytes } from '@/lib/format';
import { useGet } from '@/lib/use';
import Chart from '@/ui/Chart.vue';
import Load from '@/ui/Load.vue';
const p = defineProps<{ service: string; environment: string }>();
const minutes = ref(60),
  q = useGet<any[]>(
    () =>
      `/services/${p.service}/metrics?minutes=${minutes.value}${p.environment ? `&environmentId=${p.environment}` : ''}`,
    15000,
  );
const pick = (d: any[], k: string) => d.map((x) => [x.ts, x[k]] as [string, number]);
</script>
<template>
  <select v-model="minutes" class="input mb-4 w-auto" aria-label="Time range">
    <option :value="60">Last hour</option>
    <option :value="360">Last 6 hours</option>
    <option :value="1440">Last day</option>
    <option :value="10080">Last week</option>
  </select>
  <Load :q="q" v-slot="{ data }"
    ><div class="grid gap-4 lg:grid-cols-2">
      <Chart
        title="CPU, percent of one core"
        :series="[{ name: 'CPU', points: pick(data, 'cpuPercent') }]"
        :format="(n) => `${n.toFixed(n < 10 ? 1 : 0)}%`"
      /><Chart
        title="Memory"
        :series="[{ name: 'Memory', points: pick(data, 'memoryMb') }]"
        :format="(n) => bytes(n * 1048576)"
      /><Chart
        title="Network"
        :series="[
          { name: 'In', points: pick(data, 'rxBytesPerSecond') },
          { name: 'Out', points: pick(data, 'txBytesPerSecond') },
        ]"
        :format="(n) => `${bytes(n)}/s`"
        class="lg:col-span-2"
      /></div
  ></Load>
</template>
