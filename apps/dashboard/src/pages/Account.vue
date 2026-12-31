<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { del, patch, post, put } from '@/lib/api';
import { ago, date, device } from '@/lib/format';
import { useSession } from '@/lib/session';
import { setTheme, theme, type Theme } from '@/lib/theme';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Copy from '@/ui/Copy.vue';
import Field from '@/ui/Field.vue';
import Load from '@/ui/Load.vue';
import Tabs from '@/ui/Tabs.vue';
const s = useSession(),
  route = useRoute(),
  tab = computed(() => String(route.params.tab || 'profile')),
  on = (t: string, p: string) => () => (tab.value === t ? p : null);
const tabs = [
  ['', 'Profile'],
  ['notifications', 'Notifications'],
  ['sessions', 'Sessions'],
  ['tokens', 'API tokens'],
].map(([p, name]) => ({ name: name!, to: `/account${p ? `/${p}` : ''}` }));
const status = useGet<any>('/auth/status'),
  preferences = useGet<any[]>(on('notifications', '/notifications/preferences')),
  tokens = useGet<any[]>(on('tokens', '/auth/tokens')),
  sessions = useGet<any[]>(on('sessions', '/auth/sessions'));
const name = ref(s.user!.name),
  pw = reactive({ currentPassword: '', password: '' }),
  t = reactive({ name: '', expiresInDays: 90 }),
  secret = ref(''),
  choices = ref<any[]>([]);
watch(
  () => preferences.data.value,
  (p) => {
    if (p) choices.value = p.map((x) => ({ ...x }));
  },
  { immediate: true },
);
const rename = useAction(() => patch('/auth/me', { name: name.value }), { done: 'Saved', then: () => s.load() }),
  password = useAction(() => post('/auth/password', pw), {
    done: 'Password changed. Your other devices were signed out.',
    then: () => {
      Object.assign(pw, { currentPassword: '', password: '' });
      void s.load();
    },
  }),
  savePreferences = useAction(
    () =>
      put('/notifications/preferences', {
        preferences: choices.value.map(({ event, inApp, email }) => ({ event, inApp, email })),
      }),
    { done: 'Saved' },
  ),
  remove = useAction((p: string) => del(p), { done: 'Removed' }),
  addToken = useAction(() => post('/auth/tokens', { ...t, organizationId: s.org!.id }), {
    then: (r) => {
      secret.value = r.token;
      t.name = '';
    },
  });
</script>
<template>
  <h1 class="mb-4">Account</h1>
  <Tabs :tabs="tabs" label="Account" class="mb-6" />
  <div class="grid max-w-2xl gap-6">
    <template v-if="tab === 'profile'"
      ><form class="panel grid gap-4 p-5" @submit.prevent="rename.mutate()">
        <h2>Profile</h2>
        <Field v-slot="x" label="Name"
          ><input :id="x.id" v-model="name" class="input" required maxlength="80" autocomplete="name" /></Field
        ><Field v-slot="x" label="Email" hint="Ask an administrator to change it"
          ><input :id="x.id" :value="s.user!.email" class="input" disabled :aria-describedby="x.describedby" /></Field
        ><Btn class="justify-self-start" type="submit" kind="primary" :busy="rename.isPending.value">Save</Btn>
      </form>
      <form class="panel grid gap-4 p-5" @submit.prevent="password.mutate()">
        <h2>{{ s.user!.hasPassword ? 'Change password' : 'Set a password' }}</h2>
        <Field v-if="s.user!.hasPassword" v-slot="x" label="Current password"
          ><input
            :id="x.id"
            v-model="pw.currentPassword"
            class="input"
            type="password"
            required
            autocomplete="current-password" /></Field
        ><Field v-slot="x" label="New password" hint="At least 12 characters"
          ><input
            :id="x.id"
            v-model="pw.password"
            class="input"
            type="password"
            required
            minlength="12"
            autocomplete="new-password"
            :aria-describedby="x.describedby" /></Field
        ><Btn class="justify-self-start" type="submit" kind="primary" :busy="password.isPending.value"
          >Save password</Btn
        >
      </form>
      <section class="panel p-5">
        <Field v-slot="x" label="Theme"
          ><select
            :id="x.id"
            class="input w-auto"
            :value="theme"
            @change="setTheme(($event.target as HTMLSelectElement).value as Theme)"
          >
            <option value="system">Match my device</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select></Field
        >
      </section></template
    >
    <Load v-else-if="tab === 'notifications'" :q="preferences"
      ><form class="panel grid gap-4 p-5" @submit.prevent="savePreferences.mutate()">
        <h2>What to tell you about</h2>
        <p v-if="!status.data.value?.email" class="text-ink-2">
          Email is not set up on this server, so notifications only appear here.
        </p>
        <table class="w-full">
          <thead>
            <tr class="border-b">
              <th class="th pl-0">Event</th>
              <th class="th">In the app</th>
              <th class="th">Email</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in choices" :key="c.event" class="border-b last:border-0">
              <td class="py-2">{{ c.label }}</td>
              <td class="px-4"><input v-model="c.inApp" type="checkbox" :aria-label="`${c.label} in the app`" /></td>
              <td class="px-4"><input v-model="c.email" type="checkbox" :aria-label="`${c.label} by email`" /></td>
            </tr>
          </tbody>
        </table>
        <Btn class="justify-self-start" type="submit" kind="primary" :busy="savePreferences.isPending.value">Save</Btn>
      </form></Load
    >
    <section v-else-if="tab === 'tokens'" class="panel p-5">
      <h2>API tokens</h2>
      <p class="my-3 text-ink-2">
        A token acts as you, in {{ s.org!.name }} only. See the <a class="link" href="/api/docs">API reference</a>.
      </p>
      <div v-if="secret" class="mb-4">
        <p class="mb-2">Copy this now. It is not shown again.</p>
        <Copy block :text="secret" />
      </div>
      <ul class="mb-4">
        <li v-for="x in tokens.data.value" :key="x.id" class="flex items-center justify-between border-b py-2">
          <span
            >{{ x.name }} <span class="font-mono text-xs text-ink-2">{{ x.prefix }}…</span
            ><span class="block text-xs text-ink-2"
              >Used {{ ago(x.lastUsedAt) }}, expires {{ date(x.expiresAt) }}</span
            ></span
          ><Btn small kind="quiet" @click="remove.mutate(`/auth/tokens/${x.id}`)">Revoke</Btn>
        </li>
      </ul>
      <form class="flex flex-wrap items-end gap-3" @submit.prevent="addToken.mutate()">
        <Field v-slot="x" label="Name"><input :id="x.id" v-model="t.name" class="input" required /></Field
        ><Field v-slot="x" label="Valid for days"
          ><input :id="x.id" v-model.number="t.expiresInDays" class="input" type="number" min="1" max="365" /></Field
        ><Btn type="submit" kind="primary" :busy="addToken.isPending.value">Create token</Btn>
      </form>
    </section>
    <section v-else-if="tab === 'sessions'" class="panel p-5">
      <h2>Where you are signed in</h2>
      <ul class="mt-3">
        <li v-for="x in sessions.data.value" :key="x.id" class="flex items-center justify-between gap-4 border-b py-2">
          <span class="min-w-0"
            ><span class="block truncate">{{ device(x.userAgent) }}</span
            ><span class="text-xs text-ink-2">{{ x.ip }}, active {{ ago(x.lastUsedAt) }}</span></span
          ><span v-if="x.current" class="text-xs text-ink-2">This device</span
          ><Btn v-else small @click="remove.mutate(`/auth/sessions/${x.id}`)">Sign out</Btn>
        </li>
      </ul>
    </section>
  </div>
</template>
