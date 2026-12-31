<script setup lang="ts">
import { reactive, watch } from 'vue';
import { LIMITS, type LimitKey } from '@deployos/contracts';
import Btn from '@/ui/Btn.vue';
import Field from '@/ui/Field.vue';
/** Empty means "use the plan's value", except on a plan itself, where every limit is needed. */
const p = defineProps<{
  values: Partial<Record<LimitKey, number>>;
  inherited?: Record<string, number> | null;
  usage?: Record<string, number>;
  required?: boolean;
  busy?: boolean;
  disabled?: boolean;
}>();
const emit = defineEmits<{ save: [Partial<Record<LimitKey, number>>] }>();
const f = reactive<Record<string, number | ''>>({});
watch(
  () => JSON.stringify(p.values),
  () => {
    for (const k of Object.keys(LIMITS)) f[k] = p.values[k as LimitKey] ?? '';
  },
  { immediate: true },
);
const hint = (k: string) => {
  const used = p.usage?.[k];
  return used === undefined ? undefined : `Using ${Math.round(used * 100) / 100}`;
};
const save = () =>
  emit(
    'save',
    Object.fromEntries(Object.entries(f).filter(([, v]) => typeof v === 'number')) as Record<string, number>,
  );
</script>
<template>
  <form class="grid gap-4" @submit.prevent="save">
    <div class="grid gap-4 sm:grid-cols-3">
      <Field v-for="(l, k) in LIMITS" :key="k" v-slot="x" :label="l" :hint="hint(k)"
        ><input
          :id="x.id"
          v-model.number="f[k]"
          class="input"
          type="number"
          min="0"
          step="any"
          :required="required"
          :disabled="disabled"
          :placeholder="inherited ? String(inherited[k]) : ''"
          :aria-describedby="x.describedby"
      /></Field>
    </div>
    <Btn v-if="!disabled" class="justify-self-start" type="submit" kind="primary" :busy="busy">Save limits</Btn>
  </form>
</template>
