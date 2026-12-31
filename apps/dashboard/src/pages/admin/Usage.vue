<script setup lang="ts">
import { RouterLink } from 'vue-router';
import { METERS } from '@/lib/meters';
import { date, label } from '@/lib/format';
import { useGet } from '@/lib/use';
import Load from '@/ui/Load.vue';
const q = useGet<any>('/admin/usage', 60000);
</script>
<template>
  <h1 class="mb-6">Resource Usage</h1>
  <Load :q="q" v-slot="{ data }"
    ><p class="mb-3 text-ink-2">Since {{ date(data.since) }}, heaviest CPU users first.</p>
    <div class="panel overflow-x-auto">
      <table class="w-full">
        <thead>
          <tr class="border-b">
            <th class="th">Organization</th>
            <th class="th">Plan</th>
            <th v-for="m in METERS" :key="m.key" class="th text-right">{{ m.name }}</th>
          </tr>
        </thead>
        <tbody>
          <tr class="border-b font-medium">
            <td class="td" colspan="2">Everyone</td>
            <td v-for="m in METERS" :key="m.key" class="td text-right tabular-nums">
              {{ m.show(data.totals[m.key] ?? 0) }}
            </td>
          </tr>
          <tr v-for="o in data.items" :key="o.id" class="border-b last:border-0">
            <td class="td">
              <RouterLink class="link" :to="`/admin/organizations/${o.id}`">{{ o.name }}</RouterLink><span
                class="block text-xs text-ink-2"
                >{{ o.owner }}</span
              >
            </td>
            <td class="td">{{ label(o.planId) }}</td>
            <td v-for="m in METERS" :key="m.key" class="td text-right whitespace-nowrap tabular-nums">
              {{ m.show(o.usage[m.key] ?? 0) }}
            </td>
          </tr>
        </tbody>
      </table>
    </div></Load
  >
</template>
