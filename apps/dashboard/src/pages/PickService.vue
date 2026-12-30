<script setup lang="ts">
import { ref } from 'vue';
import Empty from '@/ui/Empty.vue';
const p = defineProps<{ services: any[]; what: string }>();
const id = ref(p.services[0]?.id);
</script>
<template>
  <Empty v-if="!services.length" title="No services">Add a service to see its {{ what }}.</Empty
  ><template v-else
    ><select v-if="services.length > 1" v-model="id" class="input mb-4 w-auto" aria-label="Service">
      <option v-for="s in services" :key="s.id" :value="s.id">
        {{ s.project ? `${s.project} / ` : '' }}{{ s.name }}
      </option></select
    ><slot :id="id"
  /></template>
</template>
