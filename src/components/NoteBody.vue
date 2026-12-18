<script setup lang="ts">
import { ref, watchPostEffect } from 'vue'
import { renderMarkdownToHtml } from '../lib/markdown'
import { typesetSnapshot } from '../lib/math'
import { highlightCodeBlocks } from '../lib/codeHighlight'
import { useImageLightbox } from '../composables/useImageLightbox'

const props = defineProps<{ content: string; compact?: boolean }>()
const root = ref<HTMLElement>()
const { openFromDoubleClick } = useImageLightbox()

watchPostEffect(() => {
  const el = root.value
  if (!el) return
  if (!props.content.trim()) {
    el.innerHTML = ''
    return
  }
  el.innerHTML = renderMarkdownToHtml(props.content)
  if (props.compact) {
    for (const btn of el.querySelectorAll('button')) {
      btn.remove()
    }
    for (const link of el.querySelectorAll<HTMLAnchorElement>('a')) {
      link.removeAttribute('href')
      link.removeAttribute('target')
      link.setAttribute('tabindex', '-1')
    }
    for (const img of el.querySelectorAll('img')) {
      img.classList.add('note-image', 'note-image-compact')
    }
    typesetSnapshot(el)
    return
  }
  for (const img of el.querySelectorAll('img')) {
    img.classList.add('note-image')
  }
  for (const link of el.querySelectorAll<HTMLAnchorElement>('a[href^="/content/_media/"]')) {
    link.removeAttribute('target')
    link.download = link.textContent?.trim() || 'attachment'
  }
  typesetSnapshot(el)
  highlightCodeBlocks(el)
})
</script>
<template>
  <div ref="root" class="note-content" :class="{ 'note-content-compact': compact }" @dblclick="openFromDoubleClick" />
</template>
