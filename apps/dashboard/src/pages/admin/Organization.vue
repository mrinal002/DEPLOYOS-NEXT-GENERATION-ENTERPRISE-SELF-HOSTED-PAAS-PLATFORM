<script setup lang="ts">
import { ref } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { post, put } from '@/lib/api';
import { ago, date } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Field from '@/ui/Field.vue';
import Load from '@/ui/Load.vue';
import State from '@/ui/State.vue';
import Limits from './Limits.vue';
import Suspend from './Suspend.vue';
import Table from './Table.vue';
import { LISTS } from './lists';
const id = String(useRoute().params.id),
  base = `/admin/organizations/${id}`,
  s = useSession(),
  q = useGet<any>(base, 20000),
  plans = useGet<any[]>(() => (s.admin('billing.read') ? '/admin/plans' : null)),
  suspending = ref(false);
const activate = useAction(() => post(`${base}/activate`), { done: 'Active again' }),
  assign = useAction((planId: string) => put(`${base}/plan`, { planId }), { done: 'Plan changed' }),
  limits = useAction((v: object) => put(`${base}/limits`, { limits: v }), { done: 'Limits saved' });
</script>
<template>
  <Load :q="q" v-slot="{ data: o }">
    <div class="mb-6 flex flex-wrap items-center gap-3">
      <div class="mr-auto">
        <h1>{{ o.name }}</h1>
        <p class="text-ink-2">
          Created {{ ago(o.createdAt)
          }}<template v-if="o.owner"
            >, owned by
            <RouterLink class="link" :to="`/admin/users/${o.owner.id}`">{{ o.owner.email }}</RouterLink></template
          >
        </p>
      </div>
      <State :value="o.suspendedAt ? 'SUSPENDED' : 'ENABLED'" /><template v-if="s.admin('tenants.manage')"
        ><Btn v-if="o.suspendedAt" small :busy="activate.isPending.value" @click="activate.mutate()">Activate</Btn
        ><Btn v-else small kind="danger" @click="suspending = true">Suspend</Btn></template
      >
    </div>
    <p v-if="o.suspendedAt" class="panel mb-6 p-4">Suspended {{ date(o.suspendedAt) }}: {{ o.suspendedReason }}</p>
    <div class="grid gap-6">
      <div class="grid items-start gap-6 lg:grid-cols-2">
        <section class="panel p-5">
          <h2>Members</h2>
          <ul class="mt-3">
            <li v-for="m in o.members" :key="m.id" class="flex justify-between gap-3 border-b py-2 last:border-0">
              <RouterLink class="link truncate" :to="`/admin/users/${m.id}`">{{ m.email }}</RouterLink><span
                class="text-ink-2"
                >{{ m.role }}</span
              >
            </li>
          </ul>
        </section>
        <section class="panel p-5">
          <h2>Plan</h2>
          <p class="mt-2">{{ o.subscription?.plan.name ?? 'Free' }}</p>
          <Field v-if="plans.data.value && s.admin('billing.manage')" v-slot="x" label="Move to" class="mt-3"
            ><select
              :id="x.id"
              class="input w-auto"
              :value="o.subscription?.plan.id ?? 'free'"
              @change="assign.mutate(($event.target as HTMLSelectElement).value)"
            >
              <option v-for="p in plans.data.value" :key="p.id" :value="p.id">{{ p.name }}</option>
            </select></Field
          >
        </section>
      </div>
      <section class="panel p-5">
        <h2>Limits for this organization</h2>
        <p class="mt-1 mb-4 text-ink-2">
          Leave a field empty to follow the plan. The owner's own limits, across all their organizations, also apply.
        </p>
        <Limits
          :values="o.overrides"
          :inherited="o.limits"
          :usage="o.usage"
          :disabled="!s.admin('tenants.manage')"
          :busy="limits.isPending.value"
          @save="limits.mutate($event)"
        />
      </section>
      <section>
        <h2 class="mb-3">Projects</h2>
        <Table :list="LISTS.projects!" :fixed="{ organizationId: id }" />
      </section>
      <section v-if="s.admin('deployments.read')">
        <h2 class="mb-3">Deployments</h2>
        <Table :list="LISTS.deployments!" :fixed="{ organizationId: id }" />
      </section>
    </div>
    <Suspend v-model:open="suspending" :name="o.name" :path="`${base}/suspend`" />
  </Load>
</template>
