<script setup lang="ts">
import { RouterLink } from 'vue-router';
import { date } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useGet } from '@/lib/use';
import Empty from '@/ui/Empty.vue';
import Load from '@/ui/Load.vue';
import State from '@/ui/State.vue';
const s = useSession(),
  q = useGet<any[]>(() => `/organizations/${s.org!.id}/domains`, 30000);
</script>
<template>
  <h1 class="mb-6">Domains</h1>
  <Load :q="q" v-slot="{ data }"
    ><Empty v-if="!data.length" title="No domains"
      >Every public service gets an address when you deploy it. Add your own domain in the project's Domains tab.</Empty
    >
    <div v-else class="panel overflow-hidden">
      <RouterLink
        v-for="d in data"
        :key="d.id"
        :to="`/projects/${d.service.project.id}/domains`"
        class="row hover:bg-sunken"
        ><span class="min-w-0 flex-1"
          ><span class="block truncate font-medium">{{ d.hostname }}</span
          ><span class="text-xs text-ink-2"
            >{{ d.service.project.name }} / {{ d.service.name }}, {{ d.environment.name
            }}{{ d.certificate?.status === 'ISSUED' ? `, HTTPS until ${date(d.certificate.notAfter)}` : '' }}</span
          ></span
        ><State :value="d.verifiedAt ? 'VERIFIED' : 'UNVERIFIED'"
      /></RouterLink></div
  ></Load>
</template>
