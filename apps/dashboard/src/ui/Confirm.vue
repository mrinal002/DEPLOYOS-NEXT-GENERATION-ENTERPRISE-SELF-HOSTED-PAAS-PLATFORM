<script setup lang="ts">
import { ref, watch } from 'vue';
import Btn from './Btn.vue';
import Field from './Field.vue';
import Modal from './Modal.vue';
const open = defineModel<boolean>('open', { required: true });
defineProps<{ title: string; text: string; action: string; confirm?: string; busy?: boolean; safe?: boolean }>();
const emit = defineEmits<{ yes: [] }>();
const typed = ref('');
watch(open, () => {
  typed.value = '';
});
</script>
<template>
  <Modal v-model:open="open" :title="title" :description="text">
    <form class="grid gap-4" @submit.prevent="emit('yes')">
      <Field v-if="confirm" v-slot="f" :label="`Type ${confirm} to confirm`"
        ><input :id="f.id" v-model="typed" class="input" autocomplete="off"
      /></Field>
      <div class="flex justify-end gap-2">
        <Btn @click="open = false">Keep it</Btn
        ><Btn
          type="submit"
          :kind="safe ? 'primary' : 'danger'"
          :busy="busy"
          :disabled="!!confirm && typed !== confirm"
          >{{ action }}</Btn
        >
      </div>
    </form>
  </Modal>
</template>
