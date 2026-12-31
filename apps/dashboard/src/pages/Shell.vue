<script setup lang="ts">
import { useQueryClient } from '@tanstack/vue-query';
import { ArrowLeft, Bell, LogOut, Menu, Moon, Search, ShieldCheck, Sun, X } from 'lucide-vue-next';
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router';
import { post } from '@/lib/api';
import { ago } from '@/lib/format';
import { useLive } from '@/lib/live';
import { ADMIN_NAV, NAV } from '@/lib/nav';
import { useSession } from '@/lib/session';
import { setTheme, themeVersion } from '@/lib/theme';
import { useAction, useGet } from '@/lib/use';
import Btn from '@/ui/Btn.vue';
import Field from '@/ui/Field.vue';
import Palette from '@/ui/Palette.vue';
const s = useSession(),
  route = useRoute(),
  router = useRouter(),
  client = useQueryClient(),
  menu = ref(false),
  palette = ref(false),
  orgName = ref('');
const admin = computed(() => route.path === '/admin' || route.path.startsWith('/admin/'));
const nav = computed(() => (admin.value ? ADMIN_NAV.filter((n) => s.admin(n.need)) : NAV));
const on = (to: string) =>
  to === '/' || to === '/admin'
    ? route.path === to
    : route.path.startsWith(to) || (to === '/projects' && route.path.startsWith('/services'));
const notes = useGet<{ items: any[]; unread: number }>('/notifications?limit=20', 30000);
const dark = computed(() => (void themeVersion.value, document.documentElement.classList.contains('dark')));
useLive(
  computed(() => (s.org ? `org:${s.org.id}` : null)),
  () => {
    void client.invalidateQueries({ queryKey: ['get'] });
  },
);
watch(
  () => route.fullPath,
  async () => {
    menu.value = false;
    // The administrator list is longer than most screens.
    await nextTick();
    document.querySelector('aside [aria-current=page]')?.scrollIntoView({ block: 'nearest' });
  },
  { immediate: true, flush: 'post' },
);
const markRead = async (open: boolean) => {
  if (!open && notes.data.value?.unread) {
    await post('/notifications/read');
    void notes.refetch();
  }
};
function pick(e: Event) {
  s.select((e.target as HTMLSelectElement).value);
  void router.push('/');
}
const create = useAction(() => post('/organizations', { name: orgName.value }), {
  then: async (o) => {
    await s.load();
    s.select(o.id);
  },
});
let pending = 0;
function keys(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    palette.value = !palette.value;
    return;
  }
  if (
    (e.target as HTMLElement).closest('input,textarea,select,[contenteditable],[role=dialog]') ||
    e.metaKey ||
    e.ctrlKey ||
    e.altKey
  )
    return;
  if (e.key === '/') {
    e.preventDefault();
    palette.value = true;
  } else if (e.key === 'g') pending = Date.now();
  else if (Date.now() - pending < 1200) {
    const n = NAV.find((x) => x.key === e.key);
    pending = 0;
    if (n) void router.push(n.to);
  }
}
onMounted(() => addEventListener('keydown', keys));
onUnmounted(() => removeEventListener('keydown', keys));
</script>
<template>
  <a
    href="#main"
    class="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:m-2 focus:rounded focus:bg-raised focus:p-2"
    >Skip to content</a
  >
  <div class="lg:grid lg:grid-cols-[14rem_1fr]">
    <div v-if="menu" class="fixed inset-0 z-30 bg-black/50 lg:hidden" @click="menu = false" />
    <aside
      class="fixed inset-y-0 left-0 z-40 flex w-56 flex-col border-r bg-surface transition-transform lg:sticky lg:top-0 lg:h-screen lg:translate-x-0"
      :class="menu ? 'translate-x-0' : '-translate-x-full max-lg:invisible'"
    >
      <div class="flex h-14 shrink-0 items-center justify-between px-4">
        <RouterLink to="/" class="flex items-center gap-2.5 font-semibold"
          ><img src="/favicon.svg" alt="" class="size-6" />DeployOS</RouterLink
        ><button class="p-2 lg:hidden" aria-label="Close menu" @click="menu = false"><X class="size-4" /></button>
      </div>
      <p v-if="admin" class="px-6 pb-3 text-xs font-medium text-ink-2">Administration</p>
      <div v-else-if="s.organizations.length" class="px-3 pb-3">
        <select class="input" aria-label="Organization" :value="s.org?.id" @change="pick">
          <option v-for="o in s.organizations" :key="o.id" :value="o.id">{{ o.name }}</option>
        </select>
      </div>
      <nav class="grid gap-0.5 overflow-y-auto px-3 pb-3" aria-label="Main">
        <RouterLink
          v-for="n in nav"
          :key="n.to"
          :to="n.to"
          class="flex items-center gap-3 rounded-md px-3 py-2"
          :class="on(n.to) ? 'bg-sunken font-medium' : 'text-ink-2 hover:bg-sunken hover:text-ink'"
          :aria-current="on(n.to) ? 'page' : undefined"
          ><component :is="n.icon" class="size-4" aria-hidden="true" />{{ n.name }}</RouterLink
        >
      </nav>
      <RouterLink
        v-if="s.user?.isPlatformAdmin"
        :to="admin ? '/' : '/admin'"
        class="mt-auto flex items-center gap-3 border-t px-6 py-3 text-ink-2 hover:text-ink"
        ><component :is="admin ? ArrowLeft : ShieldCheck" class="size-4" aria-hidden="true" />{{
          admin ? 'Back to my projects' : 'Administration'
        }}</RouterLink
      >
      <div
        class="flex items-center justify-between gap-2 border-t p-3"
        :class="{ 'mt-auto': !s.user?.isPlatformAdmin }"
      >
        <div class="min-w-0">
          <p class="truncate font-medium">{{ s.user?.name }}</p>
          <p class="truncate text-xs text-ink-2">{{ s.user?.email }}</p>
        </div>
        <button class="rounded p-2 text-ink-2 hover:text-ink" aria-label="Sign out" @click="s.logout()">
          <LogOut class="size-4" />
        </button>
      </div>
    </aside>
    <div class="min-w-0">
      <header class="sticky top-0 z-20 flex h-14 items-center gap-2 border-b bg-bg px-4 sm:px-8">
        <button class="-ml-2 p-2 lg:hidden" aria-label="Open menu" @click="menu = true"><Menu class="size-5" /></button>
        <button
          class="flex min-h-9 w-full max-w-72 items-center gap-2 rounded-md border bg-surface px-3 text-ink-2"
          @click="palette = true"
        >
          <Search class="size-4" aria-hidden="true" />Search<kbd class="ml-auto hidden font-mono text-xs sm:block"
            >Ctrl K</kbd
          >
        </button>
        <div class="ml-auto flex">
          <button
            class="rounded p-2.5 text-ink-2 hover:text-ink"
            :aria-label="dark ? 'Use light theme' : 'Use dark theme'"
            @click="setTheme(dark ? 'light' : 'dark')"
          >
            <component :is="dark ? Sun : Moon" class="size-4" />
          </button>
          <PopoverRoot @update:open="markRead"
            ><PopoverTrigger
              class="relative rounded p-2.5 text-ink-2 hover:text-ink"
              :aria-label="`Notifications, ${notes.data.value?.unread ?? 0} unread`"
              ><Bell class="size-4" /><span
                v-if="notes.data.value?.unread"
                class="absolute top-1.5 right-1.5 size-2 rounded-full bg-[var(--bad-dot)]" /></PopoverTrigger
            ><PopoverPortal
              ><PopoverContent
                align="end"
                class="z-50 max-h-96 w-80 overflow-y-auto rounded-lg border bg-raised shadow-xl"
              >
                <p v-if="!notes.data.value?.items.length" class="p-4 text-ink-2">
                  Deployment results and crashes will show up here.
                </p>
                <component
                  :is="n.link ? RouterLink : 'div'"
                  v-for="n in notes.data.value?.items"
                  :key="n.id"
                  :to="n.link"
                  class="block border-b p-3 last:border-0"
                  :class="{ 'hover:bg-sunken': n.link }"
                  ><p class="font-medium" :class="{ 'text-ink-2': n.readAt }">{{ n.title }}</p>
                  <p class="text-xs text-ink-2">{{ n.body }}</p>
                  <p class="mt-1 text-xs text-ink-3">{{ ago(n.createdAt) }}</p></component
                >
              </PopoverContent></PopoverPortal
            ></PopoverRoot
          >
        </div>
      </header>
      <main id="main" class="mx-auto max-w-6xl px-4 py-8 sm:px-8">
        <form
          v-if="!s.org && !admin && route.path !== '/invite'"
          class="panel grid max-w-md gap-4 p-6"
          @submit.prevent="create.mutate()"
        >
          <h1>Create your organization</h1>
          <p class="text-ink-2">Projects, servers and teammates belong to an organization.</p>
          <Field v-slot="x" label="Name"
            ><input :id="x.id" v-model="orgName" class="input" required maxlength="80" /></Field
          ><Btn type="submit" kind="primary" :busy="create.isPending.value">Create organization</Btn>
        </form>
        <template v-else
          ><p
            v-if="s.org?.suspended && !admin"
            role="alert"
            class="mb-6 rounded-lg border border-[var(--warn-dot)] p-4"
          >
            {{ s.org.name }} is suspended. You can look around, but not deploy or change anything. Contact the
            administrator of this server.
          </p>
          <RouterView :key="s.org?.id"
        /></template>
      </main>
    </div>
  </div>
  <Palette v-model:open="palette" />
</template>
