<script setup lang="ts">
import { RouterLink } from 'vue-router';
import { ago, many } from '@/lib/format';
import { useGet } from '@/lib/use';
import Load from '@/ui/Load.vue';
import Chart from '@/ui/Chart.vue';
import Health from './Health.vue';
const q = useGet<any>('/admin/overview', 15000);
</script>
<template>
  <h1 class="mb-6">Platform</h1>
  <Load :q="q" v-slot="{ data: d }">
    <dl class="panel mb-6 grid grid-cols-2 gap-px overflow-hidden bg-line sm:grid-cols-4">
      <component
        :is="to ? RouterLink : 'div'"
        v-for="[k, v, note, to] in [
          ['Users', d.users, `${d.newUsers} new this week, ${d.suspended} suspended`, '/admin/users'],
          ['Organizations', d.organizations, many(d.projects, 'project'), '/admin/organizations'],
          ['Services live', d.live, many(d.databases, 'database'), '/admin/projects'],
          ['Containers', d.containers, `${d.crashed} crashed`, '/admin/containers'],
          ['Deploying now', d.deploying, '', '/admin/deployments'],
          ['Deployments in 24 hours', d.deploymentsToday, `${d.failedToday} failed`, '/admin/deployments'],
          ['Servers', d.health.servers.length, '', '/admin/servers'],
          ['Undelivered events', d.health.outbox + d.health.deadLetters, '', '/admin/monitoring'],
        ] as const"
        :key="k"
        :to="to"
        class="bg-surface p-4 hover:bg-sunken"
      >
        <dt class="text-xs text-ink-2">{{ k }}</dt>
        <dd class="mt-1 text-lg font-semibold tabular-nums">{{ v }}</dd>
        <dd class="text-xs text-ink-2">{{ note }}</dd>
      </component>
    </dl>
    <div class="grid gap-6 lg:grid-cols-2">
      <Health :health="d.health" />
      <Chart
        title="Deployments per day"
        :series="[
          { name: 'Succeeded', points: d.daily.map((x: any) => [x.day, x.ok]) },
          { name: 'Failed', points: d.daily.map((x: any) => [x.day, x.failed]) },
        ]"
        :format="(n) => String(Math.round(n))"
      />
    </div>
    <template v-if="d.failed.length"
      ><h2 class="mt-8 mb-3">Latest failures</h2>
      <div class="panel overflow-hidden">
        <div v-for="f in d.failed" :key="f.id" class="row">
          <span class="min-w-0 flex-1"
            ><span class="font-medium">{{ f.service.name }}</span
            >{{ ' '
            }}<RouterLink class="link" :to="`/admin/organizations/${f.service.project.organization.id}`">{{
              f.service.project.organization.name
            }}</RouterLink
            ><span class="block truncate text-xs text-ink-2">{{ f.failureReason }}</span></span
          ><span class="text-xs text-ink-2">{{ ago(f.createdAt) }}</span>
        </div>
      </div></template
    >
  </Load>
</template>
