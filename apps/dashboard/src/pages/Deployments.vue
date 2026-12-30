<script setup lang="ts">
import { useSession } from '@/lib/session';
import DeployList from './DeployList.vue';
const s = useSession();
</script>
<template>
  <h1 class="mb-6">Deployments</h1>
  <DeployList :organization="s.org!.id" />
</template>
