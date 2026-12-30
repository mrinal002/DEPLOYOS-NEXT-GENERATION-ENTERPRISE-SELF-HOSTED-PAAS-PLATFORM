<script setup lang="ts">
import { X } from 'lucide-vue-next';
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui';
const open = defineModel<boolean>('open', { required: true });
defineProps<{ title: string; description?: string; wide?: boolean }>();
</script>
<template>
  <DialogRoot v-model:open="open"
    ><DialogPortal>
      <DialogOverlay class="fixed inset-0 z-40 bg-black/50" />
      <DialogContent
        class="fixed top-[10vh] left-1/2 z-50 max-h-[80vh] w-[calc(100vw-2rem)] -translate-x-1/2 overflow-y-auto rounded-xl border bg-raised p-6 shadow-xl"
        :class="wide ? 'max-w-2xl' : 'max-w-md'"
      >
        <div class="mb-4 flex items-start justify-between gap-4">
          <div>
            <DialogTitle class="text-base font-semibold">{{ title }}</DialogTitle><DialogDescription
              class="mt-1 text-ink-2"
              :class="{ 'sr-only': !description }"
              >{{ description || title }}</DialogDescription
            >
          </div>
          <DialogClose class="-m-2 rounded p-2 text-ink-2 hover:text-ink" aria-label="Close"
            ><X class="size-4"
          /></DialogClose>
        </div>
        <slot />
      </DialogContent> </DialogPortal
  ></DialogRoot>
</template>
