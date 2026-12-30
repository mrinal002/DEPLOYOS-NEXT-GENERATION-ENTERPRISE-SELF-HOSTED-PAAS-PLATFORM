<script setup lang="ts">
import { computed } from 'vue';
import { useSession } from '@/lib/session';
import { useGet } from '@/lib/use';
import Load from '@/ui/Load.vue';
import Logs from '@/ui/Logs.vue';
import PickService from './PickService.vue';
import ServiceCharts from './ServiceCharts.vue';
const s = useSession(),
  q = useGet<any[]>(() => `/organizations/${s.org!.id}/projects`),
  services = computed(() =>
    (q.data.value ?? []).flatMap((p) => p.services.map((x: any) => ({ ...x, project: p.name }))),
  );
</script>
<template>
  <h1 class="mb-6">Monitoring</h1>
  <Load :q="q"
    ><PickService v-slot="{ id }" :services="services" what="metrics and logs"
      ><ServiceCharts :key="id" :service="id" environment="" />
      <h2 class="mt-8 mb-3">Logs</h2>
      <Logs :key="`l${id}`" :base="`/services/${id}`" :channel="`service:${id}`" kind="RUNTIME" live /></PickService
  ></Load>
</template>
