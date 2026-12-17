<script setup lang="ts">
import { computed } from 'vue'
import type { SelectionAnchor } from '../types/library'
import { renderQuoteHtml, type QuoteRenderVariant } from '../lib/quoteRender'

const props = withDefaults(
  defineProps<{
    quote: string
    anchor?: SelectionAnchor | null
    variant?: QuoteRenderVariant
  }>(),
  {
    anchor: null,
    variant: 'default',
  },
)

const renderedHtml = computed(() =>
  renderQuoteHtml(props.quote, {
    anchor: props.anchor,
    variant: props.variant,
  }),
)
</script>
<template>
  <span class="quote-text" :class="[`quote-text-${variant}`]" v-html="renderedHtml" />
</template>
