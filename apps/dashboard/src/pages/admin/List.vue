<script setup lang="ts">
import { computed } from 'vue';
import NotFound from '../NotFound.vue';
import Table from './Table.vue';
import { LISTS } from './lists';
const p = defineProps<{ section: string }>();
const list = computed(() => (Object.hasOwn(LISTS, p.section) ? LISTS[p.section] : undefined));
</script>
<template>
  <NotFound v-if="!list" />
  <div v-else :key="section">
    <h1 class="mb-6">{{ list.title }}</h1>
    <Table :list="list" />
  </div>
</template>
