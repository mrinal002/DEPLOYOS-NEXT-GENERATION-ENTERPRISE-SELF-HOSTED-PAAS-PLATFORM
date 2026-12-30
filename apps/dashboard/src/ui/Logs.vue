<script setup lang="ts">
import { ArrowDown, Search } from 'lucide-vue-next';
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import { get, query } from '@/lib/api';
import { connected, useLive } from '@/lib/live';
import Btn from './Btn.vue';
type Line = { id: string; ts: string; stream: string; message: string; kind: string };
const p = defineProps<{ base: string; channel: string; kind?: string; live?: boolean; tall?: boolean }>();
const lines = ref<Line[]>([]),
  older = ref(false),
  error = ref(''),
  loading = ref(true),
  search = ref(''),
  stream = ref(''),
  minutes = ref(''),
  box = ref<HTMLElement>(),
  follow = ref(true);
let run = 0;
const filters = () => ({
  kind: p.kind,
  search: search.value,
  stream: stream.value,
  since: minutes.value ? new Date(Date.now() - Number(minutes.value) * 60000).toISOString() : '',
});
const bottom = () =>
  nextTick(() => {
    if (follow.value && box.value) box.value.scrollTop = box.value.scrollHeight;
  });
function add(more: Line[]) {
  const last = BigInt(lines.value.at(-1)?.id ?? 0);
  const fresh = more.filter((l) => BigInt(l.id) > last);
  if (!fresh.length) return;
  lines.value = [...lines.value, ...fresh].slice(-5000);
  void bottom();
}
async function load() {
  const mine = ++run;
  loading.value = true;
  error.value = '';
  try {
    const r = await get(`${p.base}/logs${query({ ...filters(), limit: 500 })}`);
    if (mine !== run) return;
    lines.value = r.items;
    older.value = r.hasMore;
    follow.value = true;
    void bottom();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    if (mine === run) loading.value = false;
  }
}
async function catchUp() {
  if (loading.value) return;
  const mine = run;
  try {
    const r = await get(`${p.base}/logs${query({ ...filters(), after: lines.value.at(-1)?.id ?? '0', limit: 1000 })}`);
    if (mine === run) add(r.items);
  } catch {
    /* the next poll retries */
  }
}
async function loadOlder() {
  const el = box.value!,
    h = el.scrollHeight;
  const r = await get(`${p.base}/logs${query({ ...filters(), before: lines.value[0]!.id, limit: 500 })}`);
  lines.value = [...r.items, ...lines.value];
  older.value = r.hasMore;
  await nextTick();
  el.scrollTop = el.scrollHeight - h;
}
watch(() => [p.base, p.kind, stream.value, minutes.value], load, { immediate: true });
let typing: ReturnType<typeof setTimeout>;
watch(search, () => {
  clearTimeout(typing);
  typing = setTimeout(load, 300);
});
useLive(
  computed(() => p.channel),
  (d) => {
    if (d.type !== 'logs') return;
    const e = (d.entries as Line[]).filter(
      (l) =>
        (!p.kind || l.kind === p.kind) &&
        (!stream.value || l.stream === stream.value) &&
        (!search.value || l.message.toLowerCase().includes(search.value.toLowerCase())),
    );
    if (e.length && !loading.value) add(e);
  },
);
// Live updates can be missed during a reconnect, so running logs are also topped up from the API.
const timer = setInterval(
  () => {
    if (p.live) void catchUp();
  },
  connected.value ? 5000 : 2500,
);
onUnmounted(() => clearInterval(timer));
watch(
  () => p.live,
  (now, was) => {
    if (was && !now) setTimeout(catchUp, 1500);
  },
);
const onScroll = () => {
  const e = box.value!;
  follow.value = e.scrollHeight - e.scrollTop - e.clientHeight < 40;
};
// Colour codes are for terminals. They are removed instead of being rendered.
const clean = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
</script>
<template>
  <div class="grid gap-3">
    <div class="flex flex-wrap gap-2">
      <div class="relative min-w-48 flex-1">
        <Search class="absolute top-2.5 left-3 size-4 text-ink-3" aria-hidden="true" /><input
          v-model="search"
          class="input pl-9"
          type="search"
          placeholder="Search logs"
          aria-label="Search logs"
        />
      </div>
      <select v-model="stream" class="input w-auto" aria-label="Output">
        <option value="">All output</option>
        <option value="stdout">Standard output</option>
        <option value="stderr">Errors</option>
      </select>
      <select v-model="minutes" class="input w-auto" aria-label="Time range">
        <option value="">Any time</option>
        <option value="15">Last 15 minutes</option>
        <option value="60">Last hour</option>
        <option value="1440">Last day</option>
      </select>
    </div>
    <div class="relative overflow-hidden rounded-lg border bg-[var(--log-bg)] text-[var(--log-ink)]">
      <div
        ref="box"
        class="overflow-auto p-4 font-mono text-xs leading-5"
        :class="tall ? 'h-[65vh]' : 'h-96'"
        tabindex="0"
        role="log"
        aria-label="Log output"
        @scroll="onScroll"
      >
        <button v-if="older" type="button" class="mb-2 underline" @click="loadOlder">Load earlier lines</button>
        <p v-if="error">{{ error }}</p>
        <p v-else-if="!lines.length" class="opacity-70">
          {{
            loading
              ? 'Loading…'
              : search || stream || minutes
                ? 'No lines match these filters.'
                : live
                  ? 'Waiting for output…'
                  : 'No output was recorded.'
          }}
        </p>
        <div
          v-for="l in lines"
          :key="l.id"
          class="flex gap-4"
          :class="{
            'text-[#ff9c9c]': l.stream === 'stderr' && l.kind !== 'BUILD',
            'opacity-70': l.stream === 'system',
          }"
        >
          <time class="shrink-0 opacity-50 select-none" :datetime="l.ts">{{
            new Date(l.ts).toLocaleTimeString([], { hour12: false })
          }}</time><span class="min-w-0 break-words whitespace-pre-wrap">{{ clean(l.message) }}</span>
        </div>
      </div>
      <Btn
        v-if="!follow"
        small
        class="absolute right-4 bottom-4 text-ink shadow"
        @click="
          follow = true;
          bottom();
        "
        ><ArrowDown class="size-3.5" />Latest</Btn
      >
    </div>
  </div>
</template>
