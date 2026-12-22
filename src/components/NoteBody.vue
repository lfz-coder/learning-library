<script setup lang="ts">
import { ref, watchPostEffect } from 'vue'
import { renderMarkdownToHtml } from '../lib/markdown'
import { typesetSnapshot } from '../lib/math'
import { copyCodeFromButton, highlightCodeBlocks } from '../lib/codeHighlight'
import { enhanceVideoTimestamps, handleTimestampBadgeClick } from '../lib/videoStudy'
import { useImageLightbox } from '../composables/useImageLightbox'

const props = defineProps<{ content: string; compact?: boolean }>()
const root = ref<HTMLElement>()
const { openFromDoubleClick } = useImageLightbox()

function handleClick(event: MouseEvent) {
  if (handleTimestampBadgeClick(event)) return
  if (!(event.target instanceof Element)) return
  const btn = event.target.closest<HTMLButtonElement>('.code-copy-button')
  if (!btn) return
  event.preventDefault()
  event.stopPropagation()
  void copyCodeFromButton(btn)
}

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
    enhanceVideoTimestamps(el)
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
  enhanceVideoTimestamps(el)
})
</script>
<template>
  <div ref="root" class="note-content" :class="{ 'note-content-compact': compact }" @click="handleClick" @dblclick="openFromDoubleClick" />
</template>
