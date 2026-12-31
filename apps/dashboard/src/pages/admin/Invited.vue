<script setup lang="ts">
import Copy from '@/ui/Copy.vue';
import Modal from '@/ui/Modal.vue';
/** Shown after an account is created or reset. The link is only shown when email is not set up. */
defineProps<{ result: { emailed: boolean; url: string | null } | null }>();
const emit = defineEmits<{ close: [] }>();
</script>
<template>
  <Modal :open="!!result" title="Sign-in link" @update:open="emit('close')"
    ><p v-if="result?.emailed">We emailed them a link to choose a password.</p>
    <template v-else-if="result?.url"
      ><p class="mb-3">
        Email is not set up, so send them this link yourself, over a private channel. It works once and lets them choose
        a password. It is not shown again.
      </p>
      <Copy block :text="result.url" /></template
  ></Modal>
</template>
