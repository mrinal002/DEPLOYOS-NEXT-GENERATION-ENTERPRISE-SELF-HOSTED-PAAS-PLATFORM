<script setup lang="ts">
import DeployList from '../DeployList.vue';
defineProps<{ project: any; env: any }>();
</script>
<template><DeployList :organization="project.organizationId" :project="project.id" :environment="env.id" /></template>
