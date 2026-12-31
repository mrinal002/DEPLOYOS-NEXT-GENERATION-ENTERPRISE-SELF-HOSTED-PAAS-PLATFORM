<script setup lang="ts">
import { reactive, ref } from 'vue';
import { del, post, put } from '@/lib/api';
import { ago } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Field from '@/ui/Field.vue';
import Load from '@/ui/Load.vue';
import Modal from '@/ui/Modal.vue';
const s = useSession(),
  q = useGet<any>('/admin/administrators'),
  editing = ref<any>(null),
  permissions = ref<string[]>([]),
  search = ref(''),
  revoking = ref<any>(null),
  transfer = reactive({ open: false, userId: '', password: '' });
const users = useGet<any>(() =>
  editing.value && !editing.value.id && search.value.length > 1
    ? `/admin/users?limit=8&q=${encodeURIComponent(search.value)}`
    : null,
);
function edit(u: any) {
  editing.value = u;
  permissions.value = [...(u.adminPermissions ?? [])];
  search.value = '';
}
const save = useAction(() => put(`/admin/administrators/${editing.value.id}`, { permissions: permissions.value }), {
  done: 'Saved',
  then: () => {
    editing.value = null;
  },
});
const revoke = useAction(() => del(`/admin/administrators/${revoking.value.id}`), {
  done: 'No longer an administrator',
  then: () => {
    revoking.value = null;
  },
});
const hand = useAction(
  () => post('/admin/administrators/transfer', { userId: transfer.userId, password: transfer.password }),
  { then: () => location.reload() },
);
</script>
<template>
  <div class="mb-2 flex items-center justify-between">
    <h1>Administrators</h1>
    <Btn v-if="s.user?.isSuperAdmin" kind="primary" @click="edit({})">Add administrator</Btn>
  </div>
  <p class="mb-6 max-w-prose text-ink-2">
    There is one super administrator, who decides what the others may do. Administrators never see users' passwords,
    variables or tokens.
  </p>
  <Load :q="q" v-slot="{ data }">
    <div class="panel overflow-hidden">
      <div v-for="u in data.items" :key="u.id" class="row flex-wrap">
        <span class="min-w-0 flex-1"
          ><span class="block font-medium"
            >{{ u.name }} <span class="font-normal text-ink-2">{{ u.email }}</span></span
          ><span class="text-xs text-ink-2"
            >{{
              u.isSuperAdmin
                ? 'Super administrator'
                : u.adminPermissions.length === Object.keys(data.available).length
                  ? 'Every permission'
                  : u.adminPermissions.join(', ')
            }}
            · last signed in {{ ago(u.lastLoginAt) }}</span
          ></span
        ><template v-if="s.user?.isSuperAdmin && !u.isSuperAdmin"
          ><Btn small @click="edit(u)">Permissions</Btn
          ><Btn small kind="quiet" @click="revoking = u">Remove</Btn></template
        >
      </div>
    </div>
    <Btn
      v-if="s.user?.isSuperAdmin && data.items.length > 1"
      class="mt-4"
      small
      @click="
        transfer.open = true;
        transfer.password = '';
      "
      >Hand over the super administrator role</Btn
    >
    <Modal
      :open="!!editing"
      wide
      :title="editing?.id ? `What ${editing.name} may do` : 'Add administrator'"
      @update:open="editing = null"
    >
      <template v-if="editing && !editing.id"
        ><Field v-slot="x" label="Find a user"
          ><input :id="x.id" v-model="search" class="input" type="search" placeholder="Name or email"
        /></Field>
        <button
          v-for="u in users.data.value?.items.filter((i: any) => !i.isPlatformAdmin)"
          :key="u.id"
          type="button"
          class="mt-1 block w-full rounded-md px-3 py-2 text-left hover:bg-sunken"
          @click="edit(u)"
        >
          {{ u.name }} <span class="text-ink-2">{{ u.email }}</span>
        </button></template
      >
      <form v-else class="grid gap-2" @submit.prevent="save.mutate()">
        <label v-for="(text, k) in data.available" :key="k" class="flex gap-2"
          ><input v-model="permissions" type="checkbox" :value="k" />{{ text }}</label
        >
        <Btn
          class="mt-3 justify-self-start"
          type="submit"
          kind="primary"
          :disabled="!permissions.length"
          :busy="save.isPending.value"
          >Save</Btn
        >
      </form>
    </Modal>
    <Modal
      v-model:open="transfer.open"
      title="Hand over the super administrator role"
      description="You stay an administrator with every permission, but only they can undo this."
      ><form class="grid gap-4" @submit.prevent="hand.mutate()">
        <Field v-slot="x" label="New super administrator"
          ><select :id="x.id" v-model="transfer.userId" class="input" required>
            <option v-for="u in data.items.filter((i: any) => !i.isSuperAdmin)" :key="u.id" :value="u.id">
              {{ u.name }} ({{ u.email }})
            </option>
          </select></Field
        ><Field v-slot="x" label="Your password"
          ><input
            :id="x.id"
            v-model="transfer.password"
            class="input"
            type="password"
            required
            autocomplete="current-password" /></Field
        ><Btn type="submit" kind="danger" :busy="hand.isPending.value">Hand over</Btn>
      </form></Modal
    >
  </Load>
  <Confirm
    :open="!!revoking"
    :title="`Remove ${revoking?.name} as administrator?`"
    text="They keep their account and their own projects."
    action="Remove"
    :busy="revoke.isPending.value"
    @update:open="revoking = null"
    @yes="revoke.mutate()"
  />
</template>
