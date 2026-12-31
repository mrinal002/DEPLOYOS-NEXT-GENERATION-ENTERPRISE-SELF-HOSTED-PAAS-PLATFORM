<script setup lang="ts">
import { computed } from 'vue';
import { date } from '@/lib/format';
import { useSession } from '@/lib/session';
import { METERS } from '@/lib/meters';
import { useGet } from '@/lib/use';
import Empty from '@/ui/Empty.vue';
import Load from '@/ui/Load.vue';
import Meter from '@/ui/Meter.vue';
const s = useSession(),
  ok = computed(() => s.can('billing.read')),
  q = useGet<any>(() => (ok.value ? `/organizations/${s.org!.id}/billing` : null), 60000),
  n = (v: number) => (Math.round((v ?? 0) * 10) / 10).toLocaleString();
</script>
<template>
  <h1 class="mb-6">Usage and plan</h1>
  <Empty v-if="!ok" title="You cannot see usage">Ask an owner of this organization for access.</Empty>
  <Load v-else :q="q" v-slot="{ data: d }">
    <section class="panel mb-6 p-5">
      <h2>{{ d.subscription?.plan.name ?? 'Free' }} plan</h2>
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
            ['bandwidthMbPerMonth', 'Bandwidth this month, MB'],
            ['projects', 'Projects'],
            ['services', 'Services'],
            ['containers', 'Containers reserved'],
            ['totalCpu', 'CPU reserved, cores'],
            ['totalMemoryMb', 'Memory reserved, MB'],
            ['storageMb', 'Storage reserved, MB'],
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
        <div v-for="m in METERS" :key="m.key">
          <dt class="text-xs text-ink-2">{{ m.name }}</dt>
          <dd class="tabular-nums">{{ m.show(d.usage.metered[m.key] ?? 0) }}</dd>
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
