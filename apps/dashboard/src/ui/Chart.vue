<script setup lang="ts">
import { LineChart } from 'echarts/charts';
import { AriaComponent, GridComponent, TooltipComponent } from 'echarts/components';
import { use } from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { computed, ref } from 'vue';
import VChart from 'vue-echarts';
import { themeVersion } from '@/lib/theme';
use([LineChart, GridComponent, TooltipComponent, AriaComponent, CanvasRenderer]);
const p = defineProps<{
  title: string;
  series: { name: string; points: [string, number][] }[];
  format: (n: number) => string;
  max?: number;
  empty?: string;
}>();
const table = ref(false);
const colors = ['--s1', '--s2'];
const has = computed(() => p.series.some((s) => s.points.length > 1));
const latest = (s: { points: [string, number][] }) => {
  const v = s.points.at(-1)?.[1];
  return v === undefined ? '–' : p.format(v);
};
const option = computed(() => {
  void themeVersion.value;
  const css = getComputedStyle(document.documentElement),
    v = (n: string) => css.getPropertyValue(n).trim();
  const ink = v('--ink-2');
  return {
    animation: false,
    aria: { enabled: true },
    grid: { left: 4, right: 12, top: 12, bottom: 4, containLabel: true },
    color: colors.map(v),
    tooltip: {
      trigger: 'axis',
      backgroundColor: v('--raised'),
      borderColor: v('--line-strong'),
      textStyle: { color: v('--ink'), fontSize: 12 },
      axisPointer: { type: 'line', lineStyle: { color: v('--line-strong') } },
      valueFormatter: (n: number) => p.format(n),
    },
    xAxis: {
      type: 'time',
      splitNumber: 4,
      axisLine: { lineStyle: { color: v('--line-strong') } },
      axisTick: { show: false },
      axisLabel: { color: ink, fontSize: 11, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      min: 0,
      max: p.max,
      minInterval: 1,
      splitNumber: 3,
      axisLabel: { color: ink, fontSize: 11, formatter: (n: number) => p.format(n) },
      splitLine: { lineStyle: { color: v('--grid') } },
    },
    series: p.series.map((s) => ({
      name: s.name,
      type: 'line',
      data: s.points,
      showSymbol: false,
      symbolSize: 8,
      lineStyle: { width: 2 },
      emphasis: { disabled: true },
    })),
  };
});
</script>
<template>
  <figure class="panel min-w-0 p-4">
    <figcaption class="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h2>{{ title }}</h2>
      <div class="flex flex-wrap items-center gap-x-4 text-xs text-ink-2">
        <span v-for="(s, i) in series" :key="s.name" class="inline-flex items-center gap-1.5"
          ><span
            v-if="series.length > 1"
            class="h-0.5 w-3.5"
            :style="{ background: `var(${colors[i]})` }"
            aria-hidden="true"
          />{{ series.length > 1 ? s.name : 'Now' }}
          <strong class="font-semibold text-ink tabular-nums">{{ latest(s) }}</strong></span
        ><button v-if="has" type="button" class="link" @click="table = !table">{{ table ? 'Chart' : 'Table' }}</button>
      </div>
    </figcaption>
    <p v-if="!has" class="grid h-44 place-items-center text-ink-2">{{ empty ?? 'No measurements in this period' }}</p>
    <div v-else-if="table" class="h-44 overflow-auto">
      <table class="w-full text-xs tabular-nums">
        <thead>
          <tr>
            <th class="py-1 text-left font-medium">Time</th>
            <th v-for="s in series" :key="s.name" class="py-1 text-right font-medium">{{ s.name }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(pt, i) in series[0]!.points" :key="pt[0]" class="border-t">
            <td class="py-1">{{ new Date(pt[0]).toLocaleTimeString() }}</td>
            <td v-for="s in series" :key="s.name" class="py-1 text-right">
              {{ s.points[i] ? format(s.points[i]![1]) : '–' }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="h-44"><VChart :option="option" autoresize /></div>
  </figure>
</template>
