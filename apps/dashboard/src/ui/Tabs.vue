<script setup lang="ts">
import { RouterLink, useRoute } from 'vue-router';
defineProps<{ tabs: { to: string; name: string }[]; label: string }>();
const route = useRoute();
</script>
<template>
  <nav
    :aria-label="label"
    class="-mx-4 flex gap-1 overflow-x-auto overflow-y-hidden border-b [scrollbar-width:none] px-4 sm:mx-0 sm:px-0"
  >
    <RouterLink
      v-for="t in tabs"
      :key="t.to"
      :to="{ path: t.to, query: route.query.env ? { env: route.query.env } : {} }"
      class="border-b-2 px-3 py-2.5 whitespace-nowrap"
      :class="route.path === t.to ? 'border-ink font-medium' : 'border-transparent text-ink-2 hover:text-ink'"
      :aria-current="route.path === t.to ? 'page' : undefined"
      >{{ t.name }}</RouterLink
    >
  </nav>
</template>
