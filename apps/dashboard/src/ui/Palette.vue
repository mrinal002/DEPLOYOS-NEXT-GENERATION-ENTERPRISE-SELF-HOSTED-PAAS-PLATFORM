<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useSession } from '@/lib/session';
import { useGet } from '@/lib/use';
import { ADMIN_NAV, NAV } from '@/lib/nav';
import Modal from './Modal.vue';
const open = defineModel<boolean>('open', { required: true });
const session = useSession(),
  router = useRouter(),
  text = ref(''),
  at = ref(0),
  input = ref<HTMLInputElement>();
const projects = useGet<any[]>(() => (open.value && session.org ? `/organizations/${session.org.id}/projects` : null));
const items = computed(() => {
  const all = [
    { name: 'New project from GitHub', kind: 'Action', to: '/new' },
    ...NAV.map((n) => ({ name: n.name, kind: 'Page', to: n.to })),
    ...ADMIN_NAV.filter((n) => session.admin(n.need)).map((n) => ({
      name: n.name,
      kind: 'Administration',
      to: n.to,
    })),
    ...(projects.data.value ?? []).flatMap((p) => [
      { name: p.name, kind: 'Project', to: `/projects/${p.id}` },
      ...p.services.map((s: any) => ({ name: s.name, kind: `Service in ${p.name}`, to: `/services/${s.id}` })),
      { name: `New service in ${p.name}`, kind: 'Action', to: `/projects/${p.id}/new` },
    ]),
  ];
  const q = text.value.toLowerCase().split(/\s+/).filter(Boolean);
  return all.filter((i) => q.every((w) => `${i.name} ${i.kind}`.toLowerCase().includes(w))).slice(0, 12);
});
watch(text, () => {
  at.value = 0;
});
watch(open, async (o) => {
  if (o) {
    text.value = '';
    at.value = 0;
    await nextTick();
    input.value?.focus();
  }
});
const go = (to?: string) => {
  if (to) {
    open.value = false;
    void router.push(to);
  }
};
</script>
<template>
  <Modal v-model:open="open" title="Go to">
    <input
      ref="input"
      v-model="text"
      class="input"
      placeholder="Page, project or service"
      role="combobox"
      aria-label="Search"
      aria-expanded="true"
      aria-controls="palette"
      :aria-activedescendant="`palette-${at}`"
      @keydown.down.prevent="at = Math.min(at + 1, items.length - 1)"
      @keydown.up.prevent="at = Math.max(at - 1, 0)"
      @keydown.enter.prevent="go(items[at]?.to)"
    />
    <ul id="palette" class="mt-3 grid" role="listbox">
      <li
        v-for="(i, n) in items"
        :id="`palette-${n}`"
        :key="i.to + i.name"
        role="option"
        :aria-selected="n === at"
        class="flex cursor-pointer justify-between gap-4 rounded-md px-3 py-2"
        :class="{ 'bg-sunken': n === at }"
        @mousemove="at = n"
        @click="go(i.to)"
      >
        <span class="truncate">{{ i.name }}</span><span class="shrink-0 text-xs text-ink-2">{{ i.kind }}</span>
      </li>
    </ul>
    <p v-if="!items.length" class="p-3 text-ink-2">Nothing matches “{{ text }}”.</p>
  </Modal>
</template>
