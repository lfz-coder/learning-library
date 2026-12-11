<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { useConfirm } from '../composables/useConfirm'

const { current, answer } = useConfirm()
const dialog = ref<HTMLDialogElement>()
const confirmBtn = ref<HTMLButtonElement>()

watch(
  current,
  async next => {
    await nextTick()
    if (next) {
      if (dialog.value && !dialog.value.open) dialog.value.showModal()
      confirmBtn.value?.focus()
    } else if (dialog.value?.open) {
      dialog.value.close()
    }
  },
  { flush: 'post' },
)
</script>
<template>
  <dialog
    ref="dialog"
    class="confirm-dialog"
    role="alertdialog"
    :aria-label="current?.title || '确认操作'"
    @cancel.prevent="answer(false)"
    @click="($event.target === dialog) && answer(false)"
  >
    <div v-if="current" class="confirm-inner">
      <h3>{{ current.title }}</h3>
      <p>{{ current.message }}</p>
      <div class="confirm-actions">
        <button type="button" class="btn-ghost" @click="answer(false)">{{ current.cancelText || '取消' }}</button>
        <button
          ref="confirmBtn"
          type="button"
          :class="current.danger ? 'btn-danger' : 'btn-primary'"
          @click="answer(true)"
        >
          {{ current.confirmText || '确认' }}
        </button>
      </div>
    </div>
  </dialog>
</template>
