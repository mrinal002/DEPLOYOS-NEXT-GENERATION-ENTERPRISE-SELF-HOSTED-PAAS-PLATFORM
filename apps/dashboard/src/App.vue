<script setup lang="ts">
import { RouterView } from 'vue-router';
import { Toaster } from 'vue-sonner';
import { theme } from '@/lib/theme';
</script>
<template><RouterView /><Toaster :theme="theme" position="bottom-right" close-button /></template>
