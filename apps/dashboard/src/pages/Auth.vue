<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { get, post } from '@/lib/api';
import Btn from '@/ui/Btn.vue';
import Field from '@/ui/Field.vue';
const p = defineProps<{ mode: 'login' | 'register' | 'setup' | 'forgot' | 'reset' | 'verify' }>();
const route = useRoute(),
  f = reactive({ email: '', password: '', name: '', organizationName: '', setupToken: '' }),
  error = ref(''),
  note = ref(''),
  busy = ref(false),
  status = ref<any>(null);
const T = {
  login: ['Sign in', 'Sign in'],
  register: ['Create your account', 'Create account'],
  setup: ['Set up DeployOS', 'Create administrator'],
  forgot: ['Reset your password', 'Send reset link'],
  reset: ['Choose a new password', 'Save password'],
  verify: ['Verify your email', 'Verify email'],
} as const;
const next = computed(() => {
  const n = String(route.query.next ?? '/');
  return /^\/(?![/\\])/.test(n) ? n : '/';
});
onMounted(async () => {
  error.value = String(route.query.error ?? '');
  status.value = await get('/auth/status').catch(() => null);
});
async function submit() {
  error.value = '';
  note.value = '';
  busy.value = true;
  const token = String(route.query.token ?? '');
  try {
    if (p.mode === 'login') {
      await post('/auth/login', { email: f.email, password: f.password });
      location.href = next.value;
    }
    if (p.mode === 'register') {
      const r = await post('/auth/register', { email: f.email, password: f.password, name: f.name });
      if (r.verificationRequired) note.value = `We sent a link to ${f.email}. Open it to finish.`;
      else location.href = next.value;
    }
    if (p.mode === 'setup') {
      await post('/auth/setup', f);
      location.href = '/';
    }
    if (p.mode === 'forgot') {
      await post('/auth/forgot-password', { email: f.email });
      note.value = 'If that account exists, a reset link is on its way.';
    }
    if (p.mode === 'reset') {
      await post('/auth/reset-password', { token, password: f.password });
      note.value = 'Your password was changed. You can sign in now.';
    }
    if (p.mode === 'verify') {
      await post('/auth/verify-email', { token });
      note.value = 'Your email is verified. You can sign in now.';
    }
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <main class="grid min-h-screen place-items-center p-4">
    <div class="w-full max-w-sm">
      <p class="mb-8 flex items-center gap-2.5 font-semibold">
        <img src="/favicon.svg" alt="" class="size-7" />DeployOS
      </p>
      <h1>{{ T[mode][0] }}</h1>
      <p v-if="mode === 'setup'" class="mt-2 text-ink-2">
        Create the first administrator. The installer printed a setup token.
      </p>
      <p v-if="error" role="alert" class="mt-4 rounded-md border border-[var(--bad-dot)] p-3 text-bad">{{ error }}</p>
      <p v-if="note" role="status" class="mt-4 rounded-md border p-3">{{ note }}</p>
      <form v-if="!note" class="mt-6 grid gap-4" @submit.prevent="submit">
        <Field v-if="mode === 'setup'" v-slot="x" label="Setup token"
          ><input :id="x.id" v-model="f.setupToken" class="input font-mono" required autocomplete="off"
        /></Field>
        <Field v-if="mode === 'register' || mode === 'setup'" v-slot="x" label="Your name"
          ><input :id="x.id" v-model="f.name" class="input" required autocomplete="name"
        /></Field>
        <Field v-if="mode === 'setup'" v-slot="x" label="Organization name"
          ><input :id="x.id" v-model="f.organizationName" class="input" required autocomplete="organization"
        /></Field>
        <Field v-if="mode !== 'reset' && mode !== 'verify'" v-slot="x" label="Email"
          ><input :id="x.id" v-model="f.email" class="input" type="email" required autocomplete="email"
        /></Field>
        <Field
          v-if="mode !== 'forgot' && mode !== 'verify'"
          v-slot="x"
          :label="mode === 'reset' ? 'New password' : 'Password'"
          :hint="mode === 'login' ? undefined : 'At least 12 characters'"
          ><input
            :id="x.id"
            v-model="f.password"
            class="input"
            type="password"
            required
            :minlength="mode === 'login' ? 1 : 12"
            :autocomplete="mode === 'login' ? 'current-password' : 'new-password'"
            :aria-describedby="x.describedby"
        /></Field>
        <Btn type="submit" kind="primary" :busy="busy">{{ T[mode][1] }}</Btn>
        <Btn v-if="status?.github && ['login', 'register'].includes(mode)" href="/api/v1/auth/github"
          >Continue with GitHub</Btn
        >
      </form>
      <p class="mt-6 flex flex-wrap gap-x-4 gap-y-2">
        <RouterLink v-if="mode !== 'login' && mode !== 'setup'" class="link" to="/login">Sign in</RouterLink>
        <RouterLink
          v-if="mode === 'login' && (status?.registrationOpen || next.startsWith('/invite'))"
          class="link"
          :to="{ path: '/register', query: route.query }"
          >Create an account</RouterLink
        >
        <RouterLink v-if="mode === 'login' && status?.email" class="link" to="/forgot-password"
          >Forgot your password?</RouterLink
        >
      </p>
      <p v-if="status?.supportEmail" class="mt-4 text-ink-2">
        Need help? <a class="link" :href="`mailto:${status.supportEmail}`">{{ status.supportEmail }}</a>
      </p>
    </div>
  </main>
</template>
