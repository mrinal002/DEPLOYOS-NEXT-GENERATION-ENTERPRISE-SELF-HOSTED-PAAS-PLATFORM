<script setup lang="ts">
import PickService from '../PickService.vue';
import ServiceCharts from '../ServiceCharts.vue';
defineProps<{ project: any; env: any }>();
</script>
<template>
  <PickService v-slot="{ id }" :services="project.services" what="metrics"
    ><ServiceCharts :service="id" :environment="env.id"
  /></PickService>
</template>
