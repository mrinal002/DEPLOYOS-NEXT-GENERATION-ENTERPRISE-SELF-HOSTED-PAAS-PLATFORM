<script setup lang="ts">
import { useSession } from '@/lib/session';
import Servers from '../Servers.vue';
import Table from './Table.vue';
import { LISTS } from './lists';
const s = useSession();
</script>
<template>
  <Servers role="build" />
  <template v-if="s.admin('deployments.read')"
    ><h2 class="mt-8 mb-3">Builds</h2>
    <Table :list="LISTS.builds!"
  /></template>
</template>
