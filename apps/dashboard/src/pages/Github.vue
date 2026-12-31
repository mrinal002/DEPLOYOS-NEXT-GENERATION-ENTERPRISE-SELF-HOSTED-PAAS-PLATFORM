<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute } from 'vue-router';
import { del, post } from '@/lib/api';
import { ago, many } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Empty from '@/ui/Empty.vue';
import Load from '@/ui/Load.vue';
const s = useSession(),
  route = useRoute(),
  org = s.org!.id,
  mine = computed(() => s.can('repository.manage'));
const status = useGet<any>('/auth/status'),
  accounts = useGet<any[]>('/github/accounts'),
  connections = useGet<any[]>(`/organizations/${org}/git-connections`),
  repos = useGet<any[]>(`/organizations/${org}/repositories`);
const link = (kind: string) => `/api/v1/auth/github/${kind}?organizationId=${org}`;
const asked = ref<{ title: string; text: string; path: string } | null>(null);
const drop = useAction(() => del(asked.value!.path), {
  done: 'Disconnected',
  then: () => {
    asked.value = null;
  },
});
const hook = useAction(
  (r: any) => (r.webhookEnabled ? del(`/repositories/${r.id}/webhook`) : post(`/repositories/${r.id}/webhook`)),
  { done: 'Saved' },
);
</script>
<template>
  <div class="mb-6 flex items-center justify-between">
    <h1>GitHub</h1>
    <Btn v-if="status.data.value?.github && mine" kind="primary" :href="link('connect')">Connect GitHub</Btn>
  </div>
  <p v-if="route.query.error" role="alert" class="mb-6 rounded-md border border-[var(--bad-dot)] p-3 text-bad">
    {{ route.query.error }}
  </p>
  <Load :q="status" v-slot="{ data }">
    <Empty v-if="!data.github" title="GitHub is not set up on this server"
      >You can still deploy public repositories by URL. An administrator can set up the GitHub App with
      docs/GITHUB_APP.md.<template #action
        ><Btn to="/new" kind="primary">Deploy a public repository</Btn></template
      ></Empty
    >
    <div v-else class="grid gap-8">
      <section>
        <h2 class="mb-3">Your GitHub accounts</h2>
        <Load :q="accounts" v-slot="{ data: list }"
          ><Empty v-if="!list.length" title="No account connected"
            >Connect GitHub to deploy your private repositories, deploy on every push, and preview pull requests. You
            only see repositories your own GitHub account can open.</Empty
          >
          <div v-else class="panel overflow-hidden">
            <div v-for="a in list" :key="a.id" class="row">
              <span class="min-w-0 flex-1"
                ><span class="font-medium">{{ a.login }}</span
                ><span class="block text-xs text-ink-2"
                  >{{
                    a.connections.map((c: any) => `${c.accountLogin} in ${c.organization.name}`).join(', ') ||
                    'Not used anywhere'
                  }}, connected {{ ago(a.createdAt) }}</span
                ></span
              ><Btn v-if="a.needsReconnect && mine" small :href="link('connect')">Reconnect</Btn
              ><Btn
                small
                kind="quiet"
                @click="
                  asked = {
                    title: `Disconnect ${a.login}?`,
                    text: 'Repositories connected through this account stop deploying in every organization. Running apps are not affected.',
                    path: `/github/accounts/${a.id}`,
                  }
                "
                >Disconnect</Btn
              >
            </div>
          </div></Load
        >
      </section>
      <section>
        <h2 class="mb-1">Connected to {{ s.org!.name }}</h2>
        <p class="mb-3 text-ink-2">
          Something missing?
          <a v-if="mine" class="link" :href="link('install')">Add an account or change which repositories are shared</a>
        </p>
        <Load :q="connections" v-slot="{ data: list }"
          ><p v-if="!list.length" class="panel p-5 text-ink-2">Nothing connected yet.</p>
          <div v-else class="panel overflow-hidden">
            <div v-for="c in list" :key="c.id" class="row">
              <span class="min-w-0 flex-1"
                ><span class="font-medium">{{ c.accountLogin }}</span
                ><span class="block text-xs text-ink-2"
                  >{{
                    c.suspendedAt
                      ? 'Suspended at GitHub'
                      : `${many(c._count.repositories, 'repository', 'repositories')} in use, connected by ${c.connectedBy?.name ?? 'someone who has left'}`
                  }}{{ c.needsReconnect ? '. Reconnect to add more repositories.' : '' }}</span
                ></span
              ><Btn
                v-if="mine"
                small
                kind="quiet"
                @click="
                  asked = {
                    title: `Disconnect ${c.accountLogin}?`,
                    text: 'Its private repositories stop deploying in this organization. Running apps are not affected.',
                    path: `/git-connections/${c.id}`,
                  }
                "
                >Disconnect</Btn
              >
            </div>
          </div></Load
        >
      </section>
      <section v-if="repos.data.value?.length">
        <h2 class="mb-1">Repositories in use</h2>
        <p class="mb-3 text-ink-2">The webhook starts a deployment when someone pushes.</p>
        <div class="panel overflow-hidden">
          <div v-for="r in repos.data.value" :key="r.id" class="row">
            <span class="min-w-0 flex-1 truncate"
              >{{ r.fullName }} <span class="text-ink-2">{{ r.isPrivate ? 'private' : 'public' }}</span></span
            ><span class="text-xs text-ink-2">Webhook {{ r.webhookEnabled ? 'on' : 'off' }}</span
            ><Btn v-if="mine" small @click="hook.mutate(r)">{{ r.webhookEnabled ? 'Turn off' : 'Turn on' }}</Btn>
          </div>
        </div>
      </section>
    </div>
  </Load>
  <Confirm
    :open="!!asked"
    :title="asked?.title ?? ''"
    :text="asked?.text ?? ''"
    action="Disconnect"
    :busy="drop.isPending.value"
    @update:open="asked = null"
    @yes="drop.mutate()"
  />
</template>
