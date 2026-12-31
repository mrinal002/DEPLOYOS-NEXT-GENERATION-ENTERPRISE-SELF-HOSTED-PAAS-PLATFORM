<script setup lang="ts">
import State from '@/ui/State.vue';
defineProps<{ health: any }>();
const SETUP = {
  github: ['GitHub App', 'Users can only deploy public repositories'],
  email: ['Email', 'Links and notifications are only shown in the app'],
  backups: ['Backup storage', 'Backups cannot be made'],
  registry: ['Image registry', 'Apps run on the server that built them'],
} as const;
</script>
<template>
  <section class="panel p-5">
    <h2>Health</h2>
    <ul class="mt-3">
      <li v-for="c in health.checks" :key="c.name" class="flex justify-between border-b py-2 last:border-0">
        {{ c.name }}<State :value="c.ok ? 'WORKING' : 'NEEDS_ATTENTION'" />
      </li>
    </ul>
    <template v-for="(s, k) in SETUP" :key="k"
      ><p v-if="!health.configured[k]" class="mt-2 text-xs text-ink-2">{{ s[0] }} is not set up. {{ s[1] }}.</p>
    </template>
  </section>
</template>
