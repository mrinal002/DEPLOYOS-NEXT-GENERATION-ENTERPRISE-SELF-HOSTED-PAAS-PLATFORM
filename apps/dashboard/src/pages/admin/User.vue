<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { patch, post, put } from '@/lib/api';
import { ago, date, label, many } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Confirm from '@/ui/Confirm.vue';
import Field from '@/ui/Field.vue';
import Load from '@/ui/Load.vue';
import Modal from '@/ui/Modal.vue';
import State from '@/ui/State.vue';
import Invited from './Invited.vue';
import Limits from './Limits.vue';
import Suspend from './Suspend.vue';
const id = String(useRoute().params.id),
  router = useRouter(),
  s = useSession(),
  base = `/admin/users/${id}`,
  q = useGet<any>(base, 20000);
const u = computed(() => q.data.value),
  mayEdit = computed(
    () =>
      s.admin('users.manage') &&
      u.value?.id !== s.user?.id &&
      !u.value?.isSuperAdmin &&
      (!u.value?.isPlatformAdmin || s.user?.isSuperAdmin),
  );
const f = reactive({ name: '', email: '' }),
  suspending = ref(false),
  resetting = ref(false),
  deleting = ref(false),
  d = reactive({ confirm: '', deleteProjects: false }),
  result = ref<any>(null);
watch(
  () => u.value && `${u.value.name}\n${u.value.email}`,
  () => {
    if (u.value) Object.assign(f, { name: u.value.name, email: u.value.email });
  },
  { immediate: true },
);
const save = useAction(() => patch(base, f), { done: 'Saved' }),
  act = useAction((a: string) => post(`${base}/${a}`), { done: 'Done' }),
  limits = useAction((v: object) => put(`${base}/limits`, { limits: v }), { done: 'Limits saved' });
const reset = useAction(() => post(`${base}/reset-credentials`), {
  then: (r) => {
    resetting.value = false;
    result.value = r;
  },
});
const drop = useAction(() => post(`${base}/delete`, d), {
  done: 'User deleted',
  then: () => router.push('/admin/users'),
});
</script>
<template>
  <Load :q="q" v-slot="{ data }">
    <div class="mb-6 flex flex-wrap items-center gap-3">
      <div class="mr-auto min-w-0">
        <h1 class="truncate">{{ data.name }}</h1>
        <p class="text-ink-2">
          {{ data.email }}, joined {{ ago(data.createdAt) }}, last signed in {{ ago(data.lastLoginAt) }}
        </p>
      </div>
      <State :value="data.status" /><template v-if="mayEdit"
        ><Btn v-if="data.suspendedAt" small @click="act.mutate('activate')">Activate</Btn
        ><Btn v-else small kind="danger" @click="suspending = true">Suspend</Btn></template
      >
    </div>
    <p v-if="data.suspendedAt" class="panel mb-6 p-4">
      Suspended {{ date(data.suspendedAt) }}: {{ data.suspendedReason }}
    </p>
    <div class="grid gap-6">
      <div class="grid items-start gap-6 lg:grid-cols-2">
        <form v-if="mayEdit" class="panel grid gap-4 p-5" @submit.prevent="save.mutate()">
          <h2>Profile</h2>
          <Field v-slot="x" label="Name"><input :id="x.id" v-model="f.name" class="input" required /></Field
          ><Field v-slot="x" label="Email" hint="A new address has to be verified again"
            ><input
              :id="x.id"
              v-model="f.email"
              class="input"
              type="email"
              required
              :aria-describedby="x.describedby" /></Field
          ><Btn class="justify-self-start" type="submit" kind="primary" :busy="save.isPending.value">Save</Btn>
        </form>
        <section class="panel grid gap-3 p-5">
          <h2>Access</h2>
          <p>
            Email <State :value="data.emailVerified ? 'VERIFIED' : 'UNVERIFIED'" />
            <Btn v-if="mayEdit && !data.emailVerified" small class="ml-2" @click="act.mutate('verify')"
              >Mark as verified</Btn
            >
          </p>
          <p>
            {{ many(data.sessions, 'active session') }}
            <Btn v-if="mayEdit && data.sessions" small class="ml-2" @click="act.mutate('sign-out')"
              >Sign out everywhere</Btn
            >
          </p>
          <p>
            GitHub:
            {{ data.github.map((g: any) => g.login).join(', ') || 'not connected' }}
          </p>
          <p>
            {{
              data.isSuperAdmin
                ? 'Super administrator'
                : data.isPlatformAdmin
                  ? 'Administrator'
                  : 'Not an administrator'
            }}
            <RouterLink v-if="s.user?.isSuperAdmin" class="link ml-2" to="/admin/administrators">Change</RouterLink>
          </p>
          <div v-if="mayEdit" class="flex gap-2 border-t pt-4">
            <Btn small @click="resetting = true">Reset sign-in</Btn
            ><Btn small kind="danger" @click="deleting = true">Delete user</Btn>
          </div>
        </section>
      </div>
      <section class="panel p-5">
        <h2>Organizations and projects</h2>
        <p v-if="!data.organizations.length" class="mt-3 text-ink-2">None.</p>
        <div v-for="o in data.organizations" :key="o.id" class="border-b py-3 last:border-0">
          <RouterLink class="link font-medium" :to="`/admin/organizations/${o.id}`">{{ o.name }}</RouterLink>
          <span class="ml-2 text-ink-2">{{ o.owned ? 'Owner' : o.role }}, {{ label(o.planId) }} plan</span>
          <p class="text-xs text-ink-2">
            {{
              o.projects.map((p: any) => `${p.name} (${many(p._count.services, 'service')})`).join(', ') ||
              'No projects'
            }}
          </p>
        </div>
      </section>
      <section class="panel p-5">
        <h2>Limits</h2>
        <p class="mt-1 mb-4 text-ink-2">
          These cover everything the user owns, across all organizations. Leave a field empty to follow the plan.
        </p>
        <Limits
          :values="data.overrides"
          :inherited="data.limits"
          :usage="data.usage"
          :disabled="!s.admin('tenants.manage')"
          :busy="limits.isPending.value"
          @save="limits.mutate($event)"
        />
      </section>
      <section class="panel overflow-hidden">
        <h2 class="p-5 pb-3">Latest deployments</h2>
        <p v-if="!data.deployments.length" class="px-5 pb-5 text-ink-2">None.</p>
        <div v-for="x in data.deployments" :key="x.id" class="row border-t">
          <State :value="x.state" /><span class="min-w-0 flex-1 truncate"
            >{{ x.service.project.name }} / {{ x.service.name }} #{{ x.number }}
            <span class="text-ink-2">{{ x.failureReason }}</span></span
          ><span class="text-xs text-ink-2">{{ label(x.trigger) }}, {{ ago(x.createdAt) }}</span>
        </div>
      </section>
    </div>
    <Suspend v-model:open="suspending" :name="data.name" :path="`${base}/suspend`" user />
    <Confirm
      v-model:open="resetting"
      :title="`Reset how ${data.name} signs in?`"
      text="Their password, sessions and API tokens stop working at once. They get a link to choose a new password."
      action="Reset sign-in"
      :busy="reset.isPending.value"
      @yes="reset.mutate()"
    />
    <Modal
      v-model:open="deleting"
      :title="`Delete ${data.name}?`"
      description="Organizations with another owner stay. Databases and volumes have to be deleted first, so data is never lost by accident."
      ><form class="grid gap-4" @submit.prevent="drop.mutate()">
        <label class="flex gap-2"
          ><input v-model="d.deleteProjects" type="checkbox" />Also delete their projects and take those apps
          offline</label
        ><Field v-slot="x" :label="`Type ${data.email} to confirm`"
          ><input :id="x.id" v-model="d.confirm" class="input" autocomplete="off" /></Field
        ><Btn type="submit" kind="danger" :disabled="d.confirm !== data.email" :busy="drop.isPending.value"
          >Delete user</Btn
        >
      </form></Modal
    >
    <Invited :result="result" @close="result = null" />
  </Load>
</template>
