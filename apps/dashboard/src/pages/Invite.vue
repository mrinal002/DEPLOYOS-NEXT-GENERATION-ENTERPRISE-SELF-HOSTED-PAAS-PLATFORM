<script setup lang="ts">
import { useRoute, useRouter } from 'vue-router';
import { post } from '@/lib/api';
import { useSession } from '@/lib/session';
import { useAction } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
const route = useRoute(),
  router = useRouter(),
  s = useSession();
const accept = useAction(() => post('/invitations/accept', { token: String(route.query.token ?? '') }), {
  done: 'You joined the organization',
  then: async (r) => {
    await s.load();
    s.select(r.organizationId);
    await router.push('/');
  },
});
</script>
<template>
  <div class="panel max-w-md p-6">
    <h1>Join an organization</h1>
    <p class="my-4 text-ink-2">You are signed in as {{ s.user?.email }}.</p>
    <p v-if="accept.error.value" role="alert" class="mb-4 text-bad">{{ accept.error.value.message }}</p>
    <Btn kind="primary" :busy="accept.isPending.value" @click="accept.mutate()">Accept invitation</Btn>
  </div>
</template>
