<script setup lang="ts">
import { RouterLink } from 'vue-router';
import { date, label } from '@/lib/format';
import { useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Load from '@/ui/Load.vue';
const q = useGet<any>('/admin/billing', 60000);
</script>
<template>
  <div class="mb-6 flex items-center justify-between">
    <h1>Billing</h1>
    <Btn to="/admin/plans">Plans</Btn>
  </div>
  <Load :q="q" v-slot="{ data }"
    ><p v-if="!data.paymentsEnabled" class="panel mb-6 p-4">
      No payment provider is connected, so nobody is charged. Assign plans on an organization's page.
    </p>
    <section class="panel mb-6 p-5">
      <h2>Subscriptions</h2>
      <p v-for="x in data.subscriptions" :key="x.planId + x.status" class="mt-2 flex justify-between">
        <span
          >{{ data.plans.find((p: any) => p.id === x.planId)?.name ?? x.planId }}
          <span class="text-ink-2">{{ label(x.status) }}</span></span
        ><span class="tabular-nums">{{ x.count }}</span>
      </p>
    </section>
    <section class="panel p-5">
      <h2>Invoices</h2>
      <p v-if="!data.invoices.length" class="mt-3 text-ink-2">No invoices.</p>
      <p v-for="i in data.invoices" :key="i.id" class="mt-2">
        {{ date(i.issuedAt) }}
        <RouterLink class="link" :to="`/admin/organizations/${i.organization.id}`">{{
          i.organization.name
        }}</RouterLink>
        {{ (i.amountCents / 100).toFixed(2) }} {{ i.currency }}
      </p>
    </section></Load
  >
</template>
