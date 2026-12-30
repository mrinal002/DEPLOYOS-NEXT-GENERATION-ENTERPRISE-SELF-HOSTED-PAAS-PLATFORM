<script setup lang="ts">
import { reactive, ref } from 'vue';
import { del, patch, post } from '@/lib/api';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Copy from '@/ui/Copy.vue';
import Field from '@/ui/Field.vue';
import Load from '@/ui/Load.vue';
import Modal from '@/ui/Modal.vue';
const s = useSession(),
  base = `/organizations/${s.org!.id}`,
  members = useGet<any[]>(`${base}/members`),
  roles = useGet<any>(`${base}/roles`),
  invites = useGet<any[]>(`${base}/invitations`);
const inviting = ref(false),
  roleOpen = ref(false),
  sent = ref<any>(null),
  doomed = ref<any>(null),
  f = reactive({ email: '', roleId: '' }),
  r = reactive({ name: '', permissions: [] as string[] });
const invite = useAction(() => post(`${base}/invitations`, f), {
    then: (x) => {
      sent.value = x;
    },
  }),
  change = useAction((v: { id: string; roleId: string }) => patch(`${base}/members/${v.id}`, { roleId: v.roleId }), {
    done: 'Role changed',
  });
const drop = useAction(() => del(`${base}/members/${doomed.value.userId}`), {
    done: 'Member removed',
    then: () => {
      doomed.value = null;
    },
  }),
  cancel = useAction((id: string) => del(`/invitations/${id}`), { done: 'Invitation cancelled' });
const addRole = useAction(() => post(`${base}/roles`, r), {
    done: 'Role created',
    then: () => {
      roleOpen.value = false;
      Object.assign(r, { name: '', permissions: [] });
    },
  }),
  dropRole = useAction((id: string) => del(`/roles/${id}`), { done: 'Role deleted' });
</script>
<template>
  <div class="mb-6 flex items-center justify-between">
    <h1>Team</h1>
    <Btn
      v-if="s.can('member.manage')"
      kind="primary"
      @click="
        inviting = true;
        sent = null;
      "
      >Invite</Btn
    >
  </div>
  <Load :q="members" v-slot="{ data }"
    ><div class="panel overflow-hidden">
      <div v-for="m in data" :key="m.userId" class="row flex-wrap">
        <div class="min-w-0 flex-1">
          <p class="truncate font-medium">
            {{ m.name }}<span v-if="m.userId === s.user?.id" class="font-normal text-ink-2">{{ ' ' }}(you)</span>
          </p>
          <p class="truncate text-xs text-ink-2">{{ m.email }}</p>
        </div>
        <select
          class="input w-auto"
          :aria-label="`Role of ${m.name}`"
          :value="m.role.id"
          :disabled="!s.can('member.manage')"
          @change="change.mutate({ id: m.userId, roleId: ($event.target as HTMLSelectElement).value })"
        >
          <option v-for="x in roles.data.value?.roles ?? [m.role]" :key="x.id" :value="x.id">
            {{ x.name }}
          </option></select
        ><Btn v-if="s.can('member.manage') || m.userId === s.user?.id" small kind="quiet" @click="doomed = m">{{
          m.userId === s.user?.id ? 'Leave' : 'Remove'
        }}</Btn>
      </div>
    </div></Load
  >
  <template v-if="invites.data.value?.length"
    ><h2 class="mt-8 mb-3">Invitations</h2>
    <div class="panel">
      <div v-for="i in invites.data.value" :key="i.id" class="row">
        <span class="flex-1"
          >{{ i.email }} <span class="text-ink-2">as {{ i.role.name }}</span></span
        ><Btn v-if="s.can('member.manage')" small kind="quiet" @click="cancel.mutate(i.id)">Cancel</Btn>
      </div>
    </div></template
  >
  <div class="mt-8 mb-3 flex items-center justify-between">
    <h2>Roles</h2>
    <Btn v-if="s.can('role.manage')" small @click="roleOpen = true">New role</Btn>
  </div>
  <div class="panel">
    <details v-for="x in roles.data.value?.roles" :key="x.id" class="border-b px-4 py-3 last:border-0">
      <summary class="font-medium">
        {{ x.name }} <span class="font-normal text-ink-2">{{ x.permissions.length }} permissions</span>
      </summary>
      <p class="mt-2 font-mono text-xs text-ink-2">{{ x.permissions.join(', ') }}</p>
      <Btn v-if="!x.isSystem && s.can('role.manage')" class="mt-3" small kind="danger" @click="dropRole.mutate(x.id)"
        >Delete role</Btn
      >
    </details>
  </div>
  <Modal v-model:open="inviting" title="Invite someone"
    ><div v-if="sent" class="grid gap-3">
      <p>
        {{
          sent.emailed
            ? 'We emailed the invitation. You can also share this link:'
            : 'Email is not set up, so share this link with them:'
        }}
      </p>
      <Copy block :text="sent.url" />
    </div>
    <form v-else class="grid gap-4" @submit.prevent="invite.mutate()">
      <Field v-slot="x" label="Email"><input :id="x.id" v-model="f.email" class="input" type="email" required /></Field
      ><Field v-slot="x" label="Role"
        ><select :id="x.id" v-model="f.roleId" class="input" required>
          <option v-for="y in roles.data.value?.roles" :key="y.id" :value="y.id">{{ y.name }}</option>
        </select></Field
      ><Btn type="submit" kind="primary" :busy="invite.isPending.value">Send invitation</Btn>
    </form></Modal
  >
  <Modal v-model:open="roleOpen" title="New role"
    ><form class="grid gap-4" @submit.prevent="addRole.mutate()">
      <Field v-slot="x" label="Name"><input :id="x.id" v-model="r.name" class="input" required /></Field>
      <fieldset class="grid gap-1.5 sm:grid-cols-2">
        <legend class="mb-2 font-medium">Permissions</legend>
        <label v-for="p in roles.data.value?.available" :key="p" class="flex gap-2 font-mono text-xs"
          ><input v-model="r.permissions" type="checkbox" :value="p" />{{ p }}</label
        >
      </fieldset>
      <Btn type="submit" kind="primary" :disabled="!r.permissions.length" :busy="addRole.isPending.value"
        >Create role</Btn
      >
    </form></Modal
  >
  <Confirm
    :open="!!doomed"
    :title="doomed?.userId === s.user?.id ? 'Leave this organization?' : `Remove ${doomed?.name}?`"
    text="Access to every project here ends now."
    action="Remove"
    :busy="drop.isPending.value"
    @update:open="doomed = null"
    @yes="drop.mutate()"
  />
</template>
