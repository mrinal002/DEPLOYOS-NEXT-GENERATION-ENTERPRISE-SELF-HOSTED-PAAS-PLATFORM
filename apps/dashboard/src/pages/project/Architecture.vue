<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import Empty from '@/ui/Empty.vue';
import State from '@/ui/State.vue';
const p = defineProps<{ project: any; env: any }>();
const services = computed(() => p.project.services),
  databases = computed(() => p.project.databases.filter((d: any) => d.environmentId === p.env.id)),
  volumes = computed(() => p.project.volumes.filter((v: any) => v.environmentId === p.env.id));
const domains = (s: any) => s.domains.filter((d: any) => d.environmentId === p.env.id);
</script>
<template>
  <Empty v-if="!services.length && !databases.length" title="Nothing to draw yet"
    >Services, databases and volumes appear here once you add them.</Empty
  >
  <template v-else>
    <p class="mb-6 max-w-prose text-ink-2">
      Traffic enters at the left. Everything in {{ env.name }} shares one private network, where each box can be reached
      by its internal name.
    </p>
    <div class="grid gap-6 lg:grid-cols-3">
      <section
        v-for="[title, note] in [
          ['Internet', 'Public addresses'],
          ['Services', 'Your apps'],
          ['Data', 'Databases and volumes'],
        ]"
        :key="title"
      >
        <h2>{{ title }}</h2>
        <p class="mb-3 text-xs text-ink-2">{{ note }}</p>
        <div class="grid gap-3">
          <template v-if="title === 'Internet'"
            ><div v-for="s in services.filter((x: any) => domains(x).length)" :key="s.id" class="panel p-4">
              <p v-for="d in domains(s)" :key="d.hostname" class="truncate font-mono text-xs">{{ d.hostname }}</p>
              <p class="mt-2 text-xs text-ink-2">to {{ s.name }}</p>
            </div>
            <p v-if="!services.some((x: any) => domains(x).length)" class="text-ink-2">
              Nothing is public yet.
            </p></template
          >
          <RouterLink
            v-for="s in title === 'Services' ? services : []"
            :key="s.id"
            :to="`/services/${s.id}`"
            class="panel p-4 hover:border-line-strong"
            ><div class="flex justify-between gap-3">
              <span class="truncate font-medium">{{ s.name }}</span><State
                :value="
                  s.targets.find((t: any) => t.environmentId === env.id)?.activeDeploymentId ? 'ACTIVE' : 'STOPPED'
                "
              />
            </div>
            <p class="mt-1 font-mono text-xs text-ink-2">{{ s.slug }}</p>
            <p
              v-for="v in volumes.filter((x: any) => x.serviceId === s.id)"
              :key="v.id"
              class="mt-2 text-xs text-ink-2"
            >
              Stores {{ v.mountPath }} on {{ v.name }}
            </p></RouterLink
          >
          <template v-if="title === 'Data'"
            ><RouterLink
              v-for="d in databases"
              :key="d.id"
              :to="`/databases/${d.id}`"
              class="panel p-4 hover:border-line-strong"
              ><div class="flex justify-between gap-3">
                <span class="truncate font-medium">{{ d.name }}</span><State :value="d.status" />
              </div>
              <p class="mt-1 font-mono text-xs text-ink-2">{{ d.alias }} · {{ d.engine }}</p></RouterLink
            >
            <div v-for="v in volumes" :key="v.id" class="panel p-4">
              <p class="font-medium">{{ v.name }}</p>
              <p class="mt-1 text-xs text-ink-2">
                {{
                  v.serviceId
                    ? `Volume used by ${services.find((x: any) => x.id === v.serviceId)?.name}`
                    : 'Volume, not attached'
                }}
              </p>
            </div>
            <p v-if="!databases.length && !volumes.length" class="text-ink-2">No stored data.</p></template
          >
        </div>
      </section>
    </div>
  </template>
</template>
