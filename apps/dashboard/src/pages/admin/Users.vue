<script setup lang="ts">
import { reactive, ref } from 'vue';
import { post } from '@/lib/api';
import { ago, many } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Field from '@/ui/Field.vue';
import Modal from '@/ui/Modal.vue';
import Invited from './Invited.vue';
import Table from './Table.vue';
import type { List } from './lists';
const s = useSession(),
  open = ref(false),
  result = ref<any>(null),
  f = reactive({ name: '', email: '', planId: '' });
const plans = useGet<any[]>(() => (open.value && s.admin('billing.read') ? '/admin/plans' : null));
const list: List = {
  title: 'Users',
  path: '/admin/users',
  search: 'Name, email or GitHub login',
  filters: [
    ['ENABLED', 'Active'],
    ['SUSPENDED', 'Suspended'],
    ['UNVERIFIED', 'Not verified'],
    ['ADMIN', 'Administrators'],
  ],
  empty: 'No users match.',
  total: (p) => many(p.total, 'user'),
  columns: [
    { name: 'User', text: (r) => r.name, sub: (r) => r.email, to: (r) => `/admin/users/${r.id}` },
    { name: 'Status', state: (r) => r.status },
    { name: 'Email', state: (r) => (r.emailVerified ? 'VERIFIED' : 'UNVERIFIED') },
    {
      name: 'Role',
      text: (r) => (r.isSuperAdmin ? 'Super administrator' : r.isPlatformAdmin ? 'Administrator' : 'User'),
    },
    { name: 'Organizations', text: (r) => r.organizations },
    { name: 'GitHub', text: (r) => (r.githubAccounts ? `${r.githubAccounts} connected` : 'Not connected') },
    { name: 'Last sign-in', text: (r) => ago(r.lastLoginAt) },
    { name: 'Joined', text: (r) => ago(r.createdAt) },
  ],
};
const create = useAction(
  () => post('/admin/users', { name: f.name, email: f.email, ...(f.planId ? { planId: f.planId } : {}) }),
  {
    done: 'User created',
    then: (r) => {
      open.value = false;
      Object.assign(f, { name: '', email: '', planId: '' });
      result.value = r;
    },
  },
);
</script>
<template>
  <div class="mb-6 flex items-center justify-between">
    <h1>Users</h1>
    <Btn v-if="s.admin('users.manage')" kind="primary" @click="open = true">New user</Btn>
  </div>
  <Table :list="list" />
  <Modal v-model:open="open" title="New user" description="They get their own workspace and choose their own password."
    ><form class="grid gap-4" @submit.prevent="create.mutate()">
      <Field v-slot="x" label="Name"><input :id="x.id" v-model="f.name" class="input" required maxlength="80" /></Field
      ><Field v-slot="x" label="Email"><input :id="x.id" v-model="f.email" class="input" type="email" required /></Field
      ><Field v-if="plans.data.value" v-slot="x" label="Plan"
        ><select :id="x.id" v-model="f.planId" class="input">
          <option value="">Default</option>
          <option v-for="p in plans.data.value" :key="p.id" :value="p.id">{{ p.name }}</option>
        </select></Field
      ><Btn type="submit" kind="primary" :busy="create.isPending.value">Create user</Btn>
    </form></Modal
  >
  <Invited :result="result" @close="result = null" />
</template>
