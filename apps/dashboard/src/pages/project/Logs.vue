<script setup lang="ts">
import Logs from '@/ui/Logs.vue';
import PickService from '../PickService.vue';
defineProps<{ project: any; env: any }>();
</script>
<template>
  <PickService v-slot="{ id }" :services="project.services" what="logs"
    ><Logs :key="id" :base="`/services/${id}`" :channel="`service:${id}`" kind="RUNTIME" live tall
  /></PickService>
</template>
