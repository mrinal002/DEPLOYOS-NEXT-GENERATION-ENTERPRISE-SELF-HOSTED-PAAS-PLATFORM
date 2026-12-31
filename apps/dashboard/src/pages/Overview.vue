<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { duration } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import DeployRow from '@/ui/DeployRow.vue';
import Empty from '@/ui/Empty.vue';
import Load from '@/ui/Load.vue';
const s = useSession(),
  id = computed(() => s.org!.id);
const o = useGet<any>(() => `/organizations/${id.value}/overview`, 20000),
  recent = useGet<any>(() => `/deployments?organizationId=${id.value}&limit=8`, 20000);
const seconds = (n: number | null) => (n === null ? '–' : duration(n * 1000));
</script>
<template>
  <h1 class="mb-6">Overview</h1>
  <Load :q="o" v-slot="{ data: d }">
    <Empty v-if="!d.projects" title="Deploy your first app"
      >Choose a repository from GitHub. DeployOS detects the framework, builds it, and gives it a public
      address.<template #action><Btn to="/new" kind="primary">Deploy from GitHub</Btn></template></Empty
    >
    <template v-else>
      <div v-if="d.crashed.length" role="alert" class="mb-6 rounded-lg border border-[var(--bad-dot)] p-4">
        <h2 class="text-bad">
          {{ d.crashed.length === 1 ? 'A service has crashed' : `${d.crashed.length} services have crashed` }}
        </h2>
        <p v-for="c in d.crashed" :key="c.serviceId" class="mt-1">
          <RouterLink class="link" :to="`/services/${c.serviceId}`">{{ c.name }}</RouterLink>
          <span class="text-ink-2">{{ c.error }}</span>
        </p>
      </div>
      <dl class="panel mb-8 grid grid-cols-2 divide-x divide-y sm:grid-cols-5 sm:divide-y-0">
        <div
          v-for="[k, v] in [
            ['Services live', `${d.live} of ${d.services}`],
            ['Databases', d.databases],
            ['Failed this week', d.deployments.FAILED ?? 0],
            ['Average build', seconds(d.averageBuildSeconds)],
            ['Commit to live', seconds(d.averageDeploySeconds)],
          ]"
          :key="k"
          class="p-4"
        >
          <dt class="text-xs text-ink-2">{{ k }}</dt>
          <dd class="mt-1 text-lg font-semibold tabular-nums">{{ v }}</dd>
        </div>
      </dl>
    </template>
    <template v-if="d.projects"
      ><div class="mb-3 flex items-center justify-between">
        <h2>Recent deployments</h2>
        <RouterLink class="link" to="/deployments">All deployments</RouterLink>
      </div>
      <Load :q="recent" v-slot="{ data: r }"
        ><div v-if="r.items.length" class="panel overflow-hidden">
          <DeployRow v-for="x in r.items" :key="x.id" :d="x" service />
        </div>
        <Empty v-else title="Nothing deployed yet"
          >Open a project and add a service to deploy it.<template #action
            ><Btn to="/projects">Open projects</Btn></template
          ></Empty
        ></Load
      ></template
    >
  </Load>
</template>
