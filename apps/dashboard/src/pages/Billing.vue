<script setup lang="ts">
import { computed } from 'vue';
import { date } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useGet } from '@/lib/use';
import Empty from '@/ui/Empty.vue';
import Load from '@/ui/Load.vue';
import Meter from '@/ui/Meter.vue';
const s = useSession(),
  ok = computed(() => s.can('billing.read')),
  q = useGet<any>(() => (ok.value ? `/organizations/${s.org!.id}/billing` : null), 60000),
  n = (v: number) => Math.round(v).toLocaleString();
</script>
<template>
  <h1 class="mb-6">Billing</h1>
  <Empty v-if="!ok" title="You cannot see billing">Ask an owner of this organization for access.</Empty>
  <Load v-else :q="q" v-slot="{ data: d }">
    <section class="panel mb-6 p-5">
      <h2>{{ d.plans[d.subscription?.planId ?? 'free'].name }} plan</h2>
      <p class="mt-1 text-ink-2">
        {{
          d.paymentsEnabled
            ? ''
            : 'No payment provider is connected, so nothing is charged. A platform administrator assigns plans.'
        }}
      </p>
      <div class="mt-5 grid gap-5 sm:grid-cols-2">
        <Meter
          v-for="[k, l] in [
            ['deploymentsPerMonth', 'Deployments this month'],
            ['buildMinutesPerMonth', 'Build minutes this month'],
            ['projects', 'Projects'],
            ['members', 'Team members'],
            ['databases', 'Databases'],
          ] as const"
          :key="k"
          :label="l"
          :used="d.usage[k]"
          :total="d.limits[k]"
          :text="`${n(d.usage[k])} of ${n(d.limits[k])}`"
        />
      </div>
    </section>
    <section class="panel mb-6 p-5">
      <h2>Measured this month</h2>
      <dl class="mt-4 grid gap-4 sm:grid-cols-3">
        <div>
          <dt class="text-xs text-ink-2">CPU</dt>
          <dd class="tabular-nums">{{ ((d.usage.metered.cpu_seconds ?? 0) / 3600).toFixed(1) }} core hours</dd>
        </div>
        <div>
          <dt class="text-xs text-ink-2">Memory</dt>
          <dd class="tabular-nums">{{ ((d.usage.metered.memory_mb_hours ?? 0) / 1024).toFixed(1) }} GB hours</dd>
        </div>
        <div>
          <dt class="text-xs text-ink-2">Storage</dt>
          <dd class="tabular-nums">{{ ((d.usage.metered.storage_mb_hours ?? 0) / 1024).toFixed(1) }} GB hours</dd>
        </div>
      </dl>
    </section>
    <section class="panel p-5">
      <h2>Invoices</h2>
      <p v-if="!d.invoices.length" class="mt-3 text-ink-2">No invoices.</p>
      <p v-for="i in d.invoices" :key="i.id" class="mt-2">
        {{ date(i.issuedAt) }} {{ (i.amountCents / 100).toFixed(2) }} {{ i.currency }}
      </p>
    </section>
  </Load>
</template>
