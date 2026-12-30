<script setup lang="ts">
import { LoaderCircle } from 'lucide-vue-next';
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
const p = withDefaults(
  defineProps<{
    kind?: 'primary' | 'plain' | 'quiet' | 'danger';
    to?: string;
    href?: string;
    busy?: boolean;
    disabled?: boolean;
    type?: 'button' | 'submit';
    small?: boolean;
  }>(),
  { kind: 'plain', type: 'button' },
);
const cls = computed(() => [
  'inline-flex shrink-0 items-center justify-center gap-2 rounded-md font-medium whitespace-nowrap transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
  p.small ? 'min-h-8 px-2.5 text-xs' : 'min-h-9 px-3.5 text-sm',
  {
    primary: 'bg-action text-on-action hover:opacity-85',
    plain: 'border border-line-strong bg-surface hover:bg-sunken',
    quiet: 'text-ink-2 hover:bg-sunken hover:text-ink',
    danger: 'border border-[var(--bad-dot)] text-bad hover:bg-[var(--bad-dot)] hover:text-white',
  }[p.kind],
]);
</script>
<template>
  <RouterLink v-if="to" :to="to" :class="cls"><slot /></RouterLink>
  <a v-else-if="href" :href="href" :class="cls"><slot /></a>
  <button v-else :type="type" :disabled="disabled || busy" :aria-busy="busy" :class="cls">
    <LoaderCircle v-if="busy" class="size-4 animate-spin" aria-hidden="true" /><slot />
  </button>
</template>
