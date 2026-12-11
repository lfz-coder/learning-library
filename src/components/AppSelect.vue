<script setup lang="ts" generic="T extends string | number | boolean | null | undefined">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useSlots, watch } from 'vue'
import AppIcon from './AppIcon.vue'

export interface SelectOption<V = string> {
  value: V
  label: string
  description?: string
  depth?: number
  disabled?: boolean
  previewFont?: string
}

const props = withDefaults(
  defineProps<{
    modelValue: T
    options: Array<SelectOption<T>>
    placeholder?: string
    ariaLabel?: string
    size?: 'md' | 'sm'
    disabled?: boolean
  }>(),
  {
    placeholder: '请选择…',
    size: 'md',
    disabled: false,
  },
)

const emit = defineEmits<{
  'update:modelValue': [value: T]
  change: [value: T]
  'hover-option': [option: SelectOption<T> | null]
}>()

const slots = useSlots()
const rootRef = ref<HTMLElement>()
const triggerRef = ref<HTMLButtonElement>()
const menuRef = ref<HTMLElement>()
const listRef = ref<HTMLElement>()
const open = ref(false)
const activeIndex = ref(0)
const hoveredIndex = ref(-1)
const placement = ref<'below' | 'above'>('below')
const menuStyle = ref<Record<string, string>>({})
const popoverStyle = ref<Record<string, string>>({})
const magnet = ref({ top: 0, height: 0, visible: false, instant: true })

const selectedIndex = computed(() => props.options.findIndex(o => o.value === props.modelValue))
const selectedOption = computed(() => (selectedIndex.value >= 0 ? props.options[selectedIndex.value] : null))
const hoveredOption = computed(() => (hoveredIndex.value >= 0 ? (props.options[hoveredIndex.value] ?? null) : null))
const hasPreviewSlot = computed(() => !!slots.preview)

function updateMenuPosition() {
  const trigger = triggerRef.value
  if (!trigger) return
  const rect = trigger.getBoundingClientRect()
  const margin = 8
  const gap = 6
  const spaceBelow = window.innerHeight - rect.bottom - margin - gap
  const spaceAbove = rect.top - margin - gap
  const estimatedH = Math.min(290, props.options.length * 42 + 12)
  const openAbove = spaceBelow < Math.min(estimatedH, 160) && spaceAbove > spaceBelow

  placement.value = openAbove ? 'above' : 'below'
  const maxHeight = Math.max(120, Math.min(300, openAbove ? spaceAbove : spaceBelow))
  const width = Math.max(rect.width, 136)

  menuStyle.value = {
    minWidth: `${Math.round(width)}px`,
    maxWidth: `min(360px, calc(100vw - ${margin * 2}px))`,
    maxHeight: `${Math.round(maxHeight)}px`,
  }

  const pStyle: Record<string, string> = {}
  if (hasPreviewSlot.value) {
    // Anchor right edge to trigger's right edge so the comparison card opens leftward into wide space
    const rightOffset = Math.max(margin, window.innerWidth - rect.right)
    pStyle.right = `${Math.round(rightOffset)}px`
    pStyle.left = 'auto'
  } else {
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin))
    pStyle.left = `${Math.round(left)}px`
    pStyle.right = 'auto'
  }
  if (openAbove) {
    pStyle.bottom = `${Math.round(window.innerHeight - rect.top + gap)}px`
    pStyle.top = 'auto'
  } else {
    pStyle.top = `${Math.round(rect.bottom + gap)}px`
    pStyle.bottom = 'auto'
  }
  popoverStyle.value = pStyle
}

function moveMagnet(index: number, instant = false) {
  const list = listRef.value
  if (!list || index < 0 || index >= props.options.length) {
    magnet.value = { ...magnet.value, visible: false }
    return
  }
  const el = list.querySelector<HTMLElement>(`[data-index="${index}"]`)
  if (!el) return
  magnet.value = {
    top: el.offsetTop,
    height: el.offsetHeight,
    visible: true,
    instant,
  }
}

function scrollOptionIntoView(index: number) {
  const el = listRef.value?.querySelector<HTMLElement>(`[data-index="${index}"]`)
  el?.scrollIntoView({ block: 'nearest' })
}

async function openMenu() {
  if (props.disabled || open.value) return
  activeIndex.value = selectedIndex.value >= 0 ? selectedIndex.value : 0
  hoveredIndex.value = activeIndex.value
  emit('hover-option', props.options[activeIndex.value] ?? null)
  updateMenuPosition()
  open.value = true
  await nextTick()
  const menu = menuRef.value as (HTMLElement & { showPopover?: () => void }) | undefined
  if (menu) {
    try {
      menu.showPopover?.()
    } catch {
      // Already open or popover API unavailable
    }
  }
  updateMenuPosition()
  scrollOptionIntoView(activeIndex.value)
  moveMagnet(activeIndex.value, true)
  requestAnimationFrame(() => {
    magnet.value = { ...magnet.value, instant: false }
  })
}

function closeMenu(restoreFocus = false) {
  if (!open.value) return
  const menu = menuRef.value as (HTMLElement & { hidePopover?: () => void }) | undefined
  if (menu) {
    try {
      menu.hidePopover?.()
    } catch {
      // Ignore if already hidden
    }
  }
  open.value = false
  hoveredIndex.value = -1
  emit('hover-option', null)
  magnet.value = { ...magnet.value, visible: false, instant: true }
  if (restoreFocus) triggerRef.value?.focus()
}

function toggleMenu() {
  if (open.value) closeMenu(true)
  else void openMenu()
}

function selectOption(opt: SelectOption<T>) {
  if (opt.disabled) return
  emit('update:modelValue', opt.value)
  emit('change', opt.value)
  closeMenu(true)
}

function onOptionEnter(index: number) {
  if (props.options[index]?.disabled) return
  activeIndex.value = index
  hoveredIndex.value = index
  emit('hover-option', props.options[index] ?? null)
  moveMagnet(index, false)
}

function onListLeave() {
  if (selectedIndex.value >= 0) {
    activeIndex.value = selectedIndex.value
    hoveredIndex.value = selectedIndex.value
    emit('hover-option', props.options[selectedIndex.value] ?? null)
    moveMagnet(selectedIndex.value, false)
  }
}

function moveStep(delta: number) {
  if (!props.options.length) return
  let next = activeIndex.value
  for (let i = 0; i < props.options.length; i++) {
    next = (next + delta + props.options.length) % props.options.length
    if (!props.options[next]?.disabled) break
  }
  activeIndex.value = next
  hoveredIndex.value = next
  emit('hover-option', props.options[next] ?? null)
  moveMagnet(next, false)
  scrollOptionIntoView(next)
}

function onKeydown(event: KeyboardEvent) {
  if (props.disabled) return
  if (!open.value) {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault()
      void openMenu()
    }
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeMenu(true)
  } else if (event.key === 'ArrowDown') {
    event.preventDefault()
    moveStep(1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    moveStep(-1)
  } else if (event.key === 'Home') {
    event.preventDefault()
    activeIndex.value = 0
    hoveredIndex.value = 0
    emit('hover-option', props.options[0] ?? null)
    moveMagnet(0, false)
    scrollOptionIntoView(0)
  } else if (event.key === 'End') {
    event.preventDefault()
    const last = props.options.length - 1
    activeIndex.value = last
    hoveredIndex.value = last
    emit('hover-option', props.options[last] ?? null)
    moveMagnet(last, false)
    scrollOptionIntoView(last)
  } else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    const opt = props.options[activeIndex.value]
    if (opt) selectOption(opt)
  } else if (event.key === 'Tab') {
    closeMenu(false)
  }
}

function onOutsidePointerDown(event: PointerEvent) {
  if (!open.value) return
  const target = event.target as Node | null
  if (target && rootRef.value?.contains(target)) return
  closeMenu(false)
}

function onWindowReposition() {
  if (open.value) updateMenuPosition()
}

watch(
  () => props.options,
  () => {
    if (open.value) {
      void nextTick(() => {
        updateMenuPosition()
        moveMagnet(activeIndex.value, true)
      })
    }
  },
)

onMounted(() => {
  document.addEventListener('pointerdown', onOutsidePointerDown, true)
  window.addEventListener('resize', onWindowReposition)
  window.addEventListener('scroll', onWindowReposition, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onOutsidePointerDown, true)
  window.removeEventListener('resize', onWindowReposition)
  window.removeEventListener('scroll', onWindowReposition, true)
})
</script>
<template>
  <div ref="rootRef" class="app-select" :class="{ open, 'is-sm': size === 'sm', 'is-disabled': disabled }">
    <button
      ref="triggerRef"
      type="button"
      role="combobox"
      class="app-select-trigger"
      :aria-label="ariaLabel"
      :aria-expanded="open"
      aria-haspopup="listbox"
      :disabled="disabled"
      @click="toggleMenu"
      @keydown="onKeydown"
    >
      <span class="app-select-value" :class="{ placeholder: !selectedOption }">
        {{ selectedOption ? selectedOption.label : placeholder }}
      </span>
      <AppIcon name="chevron-down" :size="14" class="app-select-chevron" />
    </button>

    <div
      ref="menuRef"
      popover="manual"
      class="app-select-popover"
      :class="{ visible: open }"
      :data-placement="placement"
      :style="popoverStyle"
      @keydown="onKeydown"
    >
      <div v-if="open && hasPreviewSlot && hoveredOption" class="app-select-preview-dock" aria-live="polite">
        <slot name="preview" :hovered="hoveredOption" :selected="selectedOption" />
      </div>

      <div
        role="listbox"
        class="app-select-menu"
        :class="{ visible: open }"
        :data-placement="placement"
        :aria-label="ariaLabel"
        :style="menuStyle"
      >
        <div v-if="open" ref="listRef" class="app-select-list" @mouseleave="onListLeave">
          <div
            class="app-select-magnet"
            :class="{ instant: magnet.instant }"
            aria-hidden="true"
            :style="{
              transform: `translate3d(0, ${magnet.top}px, 0)`,
              height: `${magnet.height}px`,
              opacity: magnet.visible ? 1 : 0,
            }"
          />
          <button
            v-for="(opt, idx) in options"
            :key="String(opt.value) + '-' + idx"
            type="button"
            role="option"
            class="app-select-option"
            :data-index="idx"
            :class="{ selected: opt.value === modelValue, active: idx === activeIndex }"
            :aria-selected="opt.value === modelValue"
            :disabled="opt.disabled"
            :style="opt.depth ? { paddingLeft: `${10 + opt.depth * 14}px` } : undefined"
            @mouseenter="onOptionEnter(idx)"
            @click="selectOption(opt)"
          >
            <span class="app-select-option-body">
              <span
                class="app-select-option-label"
                :style="opt.previewFont ? { fontFamily: opt.previewFont } : undefined"
              >
                {{ opt.label }}
              </span>
              <span v-if="opt.description" class="app-select-option-desc">{{ opt.description }}</span>
            </span>
            <AppIcon v-if="opt.value === modelValue" name="check" :size="14" class="app-select-check" />
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
