<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { del, get, patch, post } from '@/lib/api';
import { ago, date, device } from '@/lib/format';
import { useSession } from '@/lib/session';
import { setTheme, theme, type Theme } from '@/lib/theme';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Copy from '@/ui/Copy.vue';
import Field from '@/ui/Field.vue';
import Tabs from '@/ui/Tabs.vue';
const s = useSession(),
  route = useRoute(),
  tab = computed(() => String(route.params.tab || 'general')),
  base = `/organizations/${s.org!.id}`,
  on = (t: string, p: string) => () => (tab.value === t ? p : null);
const tabs = [
  ['', 'General'],
  ['git', 'Git'],
  ['notifications', 'Notifications'],
  ['tokens', 'API tokens'],
  ['sessions', 'Sessions'],
  ['audit', 'Audit log'],
].map(([p, name]) => ({ name: name!, to: `/settings${p ? `/${p}` : ''}` }));
const status = useGet<any>('/auth/status'),
  connections = useGet<any[]>(on('git', `${base}/git-connections`)),
  channels = useGet<any[]>(on('notifications', `${base}/channels`)),
  tokens = useGet<any[]>(on('tokens', '/auth/tokens')),
  sessions = useGet<any[]>(on('sessions', '/auth/sessions'));
const audit = ref<any[]>([]),
  cursor = ref(''),
  more = useAction(async () => {
    const r = await get(`${base}/audit?limit=50${cursor.value ? `&cursor=${cursor.value}` : ''}`);
    audit.value.push(...r.items);
    cursor.value = r.nextCursor ?? '';
  });
if (s.can('audit.read')) more.mutate();
const name = ref(s.org!.name),
  c = reactive({ kind: 'WEBHOOK', target: '', events: ['deployment.failed', 'container.crashed'] }),
  t = reactive({ name: '', expiresInDays: 90 }),
  secret = ref('');
const EVENTS = {
  'deployment.completed': 'Deployment is live',
  'deployment.failed': 'Deployment failed',
  'deployment.rolled_back': 'Rolled back',
  'container.crashed': 'App crashed',
  'resource.limit.exceeded': 'CPU or memory alert',
  'domain.verified': 'Domain verified',
};
const rename = useAction(() => patch(base, { name: name.value }), { done: 'Saved', then: () => s.load() }),
  remove = useAction((p: string) => del(p), { done: 'Removed' });
const addChannel = useAction(() => post(`${base}/channels`, c), {
    done: 'Channel added',
    then: () => {
      c.target = '';
    },
  }),
  addToken = useAction(() => post('/auth/tokens', { ...t, organizationId: s.org!.id }), {
    then: (r) => {
      secret.value = r.token;
      t.name = '';
    },
  });
</script>
<template>
  <h1 class="mb-4">Settings</h1>
  <Tabs :tabs="tabs" label="Settings" class="mb-6" />
  <div class="grid max-w-2xl gap-6">
    <template v-if="tab === 'general'"
      ><form class="panel grid gap-4 p-5" @submit.prevent="rename.mutate()">
        <h2>Organization</h2>
        <Field v-slot="x" label="Name"
          ><input :id="x.id" v-model="name" class="input" required :disabled="!s.can('org.manage')" /></Field
        ><Btn
          v-if="s.can('org.manage')"
          class="justify-self-start"
          type="submit"
          kind="primary"
          :busy="rename.isPending.value"
          >Save</Btn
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
      </section>
      <section class="panel p-5">
        <h2>Keyboard shortcuts</h2>
        <p class="mt-2 text-ink-2">
          Press / or Ctrl K to search. Press G and then a letter to open a page: O overview, P projects, D deployments,
          B databases, M monitoring.
        </p>
      </section></template
    >
    <section v-else-if="tab === 'git'" class="panel p-5">
      <h2>GitHub</h2>
      <p v-if="route.query.error" role="alert" class="mt-3 text-bad">{{ route.query.error }}</p>
      <template v-if="status.data.value?.github"
        ><p class="my-3 text-ink-2">
          Connect an account to deploy private repositories, deploy on push and preview pull requests.
        </p>
        <ul>
          <li v-for="x in connections.data.value" :key="x.id" class="flex items-center justify-between border-b py-2">
            <span
              >{{ x.accountLogin }}
              <span class="text-ink-2">{{
                x.suspendedAt ? 'suspended' : `${x._count.repositories} repositories in use`
              }}</span></span
            ><Btn
              v-if="s.can('repository.manage')"
              small
              kind="quiet"
              @click="remove.mutate(`/git-connections/${x.id}`)"
              >Disconnect</Btn
            >
          </li>
        </ul>
        <Btn
          v-if="s.can('repository.manage')"
          class="mt-4"
          kind="primary"
          :href="`/api/v1/auth/github/install?organizationId=${s.org!.id}`"
          >Connect GitHub</Btn
        ></template
      >
      <p v-else class="mt-3 text-ink-2">
        The GitHub App is not set up on this server. An administrator can follow docs/GITHUB_APP.md. Public repositories
        work without it.
      </p>
    </section>
    <section v-else-if="tab === 'notifications'" class="panel p-5">
      <h2>Notification channels</h2>
      <ul class="my-3">
        <li v-for="x in channels.data.value" :key="x.id" class="flex items-center justify-between gap-4 border-b py-2">
          <span
            >{{ x.kind === 'EMAIL' ? 'Email' : 'Webhook' }}
            <span class="text-ink-2">{{
              x.events.map((e: string) => EVENTS[e as keyof typeof EVENTS] ?? e).join(', ')
            }}</span><span v-if="x.lastError" class="block text-bad"
              >Last delivery failed: {{ x.lastError }}</span
            ></span
          ><Btn small kind="quiet" @click="remove.mutate(`/channels/${x.id}`)">Remove</Btn>
        </li>
      </ul>
      <form v-if="s.can('alert.manage')" class="grid gap-4" @submit.prevent="addChannel.mutate()">
        <Field v-slot="x" label="Type"
          ><select :id="x.id" v-model="c.kind" class="input">
            <option value="WEBHOOK">Webhook (Slack and Discord work too)</option>
            <option v-if="status.data.value?.email" value="EMAIL">Email</option>
          </select></Field
        ><Field v-slot="x" :label="c.kind === 'EMAIL' ? 'Address' : 'URL'"
          ><input :id="x.id" v-model="c.target" class="input" required :type="c.kind === 'EMAIL' ? 'email' : 'url'"
        /></Field>
        <fieldset class="grid gap-1.5">
          <legend class="mb-2 font-medium">Send when</legend>
          <label v-for="(l, k) in EVENTS" :key="k" class="flex gap-2"
            ><input v-model="c.events" type="checkbox" :value="k" />{{ l }}</label
          >
        </fieldset>
        <Btn
          class="justify-self-start"
          type="submit"
          kind="primary"
          :disabled="!c.events.length"
          :busy="addChannel.isPending.value"
          >Add channel</Btn
        >
      </form>
    </section>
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
    <section v-else-if="tab === 'audit'" class="panel p-5">
      <h2>Audit log</h2>
      <p v-if="!s.can('audit.read')" class="mt-3 text-ink-2">Your role cannot read the audit log.</p>
      <ul class="mt-3">
        <li v-for="x in audit" :key="x.id" class="border-b py-2">
          <span class="font-mono text-xs">{{ x.action }}</span>
          <span class="text-ink-2">{{ x.actorEmail ?? 'system' }}</span><span class="block text-xs text-ink-2"
            >{{ date(x.createdAt) }} from {{ x.ip }}</span
          >
        </li>
      </ul>
      <Btn v-if="cursor" class="mt-4" :busy="more.isPending.value" @click="more.mutate()">Load more</Btn>
    </section>
  </div>
</template>
