<script setup lang="ts">
import { RouterLink } from 'vue-router';
import { many, mb } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useGet } from '@/lib/use';
import Empty from '@/ui/Empty.vue';
import Load from '@/ui/Load.vue';
const s = useSession(),
  q = useGet<any[]>(() => `/organizations/${s.org!.id}/volumes`, 30000);
</script>
<template>
  <h1 class="mb-6">Storage</h1>
  <Load :q="q" v-slot="{ data }"
    ><Empty v-if="!data.length" title="No volumes"
      >Files an app writes are lost on every deployment unless they are on a volume. Create one in a project's Volumes
      tab.</Empty
    >
    <template v-else
      ><p class="mb-3 text-ink-2">{{ mb(data.reduce((n: number, v: any) => n + v.sizeMb, 0)) }} reserved in total.</p>
      <div class="panel overflow-hidden">
        <RouterLink v-for="v in data" :key="v.id" :to="`/projects/${v.project.id}/volumes`" class="row hover:bg-sunken"
          ><span class="min-w-0 flex-1"
            ><span class="block font-medium">{{ v.name }}</span
            ><span class="text-xs text-ink-2"
              >{{ v.project.name }}, {{ v.environment.name }},
              {{ v.service ? `${v.service.name} at ${v.mountPath}` : 'not attached' }},
              {{ many(v._count.backups, 'backup') }}</span
            ></span
          ><span class="tabular-nums">{{ mb(v.sizeMb) }}</span></RouterLink
        >
      </div></template
    ></Load
  >
</template>
