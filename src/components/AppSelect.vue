<script setup lang="ts" generic="T extends string | number | boolean | null | undefined">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, useSlots, watch } from 'vue'
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui'
import AppIcon, { type IconName } from './AppIcon.vue'

export interface SelectOption<V = string> {
  value: V
  label: string
  description?: string
  icon?: IconName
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
const listboxId = `app-select-list-${useId()}`
const rootRef = ref<HTMLElement>()
const triggerRef = ref<HTMLButtonElement>()
const listRef = ref<HTMLElement>()
const open = ref(false)
const activeIndex = ref(0)
const hoveredIndex = ref(-1)
const magnet = ref({ top: 0, height: 0, visible: false, instant: true })
const triggerWidth = ref(136)
const portalTarget = ref<HTMLElement | string>('body')
const isMobile = ref(false)

let mediaQuery: MediaQueryList | null = null

function updateIsMobile() {
  if (typeof window === 'undefined') return
  isMobile.value = window.matchMedia('(max-width: 768px)').matches
}

function onWindowKeydown(event: KeyboardEvent) {
  if (!open.value || !isMobile.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    void onOpenChange(false)
    triggerRef.value?.focus()
  }
}

onMounted(() => {
  if (typeof window === 'undefined') return
  mediaQuery = window.matchMedia('(max-width: 768px)')
  isMobile.value = mediaQuery.matches
  mediaQuery.addEventListener('change', updateIsMobile)
  window.addEventListener('keydown', onWindowKeydown, true)
})

onBeforeUnmount(() => {
  mediaQuery?.removeEventListener('change', updateIsMobile)
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onWindowKeydown, true)
  }
})

const selectedIndex = computed(() => props.options.findIndex(o => o.value === props.modelValue))
const selectedOption = computed(() => (selectedIndex.value >= 0 ? props.options[selectedIndex.value] : null))
const hoveredOption = computed(() => (hoveredIndex.value >= 0 ? (props.options[hoveredIndex.value] ?? null) : null))
const hasPreviewSlot = computed(() => !!slots.preview)
const activeOptionId = computed(() =>
  open.value && activeIndex.value >= 0 && activeIndex.value < props.options.length
    ? `${listboxId}-opt-${activeIndex.value}`
    : undefined,
)

const menuStyle = computed<Record<string, string>>(() => ({
  minWidth: `${Math.round(Math.max(triggerWidth.value, 136))}px`,
  maxWidth: 'min(360px, calc(100vw - 20px))',
}))

function firstEnabledIndex(): number {
  return props.options.findIndex(o => !o.disabled)
}

function lastEnabledIndex(): number {
  for (let i = props.options.length - 1; i >= 0; i--) {
    if (!props.options[i]?.disabled) return i
  }
  return -1
}

function syncTriggerMetrics() {
  const el = triggerRef.value
  if (!el) return
  triggerWidth.value = el.getBoundingClientRect().width
  const parentDialog = el.closest('dialog')
  portalTarget.value = parentDialog || 'body'
}

function moveMagnet(index: number, instant = false) {
  if (isMobile.value) return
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

async function onOpenChange(next: boolean) {
  if (props.disabled && next) return
  open.value = next
  if (next) {
    syncTriggerMetrics()
    const initial = selectedIndex.value >= 0 && !props.options[selectedIndex.value]?.disabled
      ? selectedIndex.value
      : Math.max(0, firstEnabledIndex())
    activeIndex.value = initial
    hoveredIndex.value = initial
    emit('hover-option', props.options[initial] ?? null)
    await nextTick()
    scrollOptionIntoView(initial)
    if (!isMobile.value) {
      moveMagnet(initial, true)
      requestAnimationFrame(() => {
        magnet.value = { ...magnet.value, instant: false }
      })
    }
  } else {
    hoveredIndex.value = -1
    emit('hover-option', null)
    magnet.value = { ...magnet.value, visible: false, instant: true }
  }
}

function toggleMobileSheet() {
  void onOpenChange(!open.value)
}

function closeSheet() {
  void onOpenChange(false)
  triggerRef.value?.focus()
}

function selectOption(opt: SelectOption<T>) {
  if (opt.disabled) return
  emit('update:modelValue', opt.value)
  emit('change', opt.value)
  void onOpenChange(false)
  triggerRef.value?.focus()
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

function moveToIndex(target: number) {
  if (target < 0 || target >= props.options.length || props.options[target]?.disabled) return
  activeIndex.value = target
  hoveredIndex.value = target
  emit('hover-option', props.options[target] ?? null)
  moveMagnet(target, false)
  scrollOptionIntoView(target)
}

function moveStep(delta: number) {
  if (!props.options.length) return
  let next = activeIndex.value
  for (let i = 0; i < props.options.length; i++) {
    next = (next + delta + props.options.length) % props.options.length
    if (!props.options[next]?.disabled) {
      moveToIndex(next)
      return
    }
  }
}

function onKeydown(event: KeyboardEvent) {
  if (props.disabled) return
  if (!open.value) {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault()
      void onOpenChange(true)
    }
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    void onOpenChange(false)
    triggerRef.value?.focus()
  } else if (event.key === 'ArrowDown') {
    event.preventDefault()
    moveStep(1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    moveStep(-1)
  } else if (event.key === 'Home') {
    event.preventDefault()
    moveToIndex(firstEnabledIndex())
  } else if (event.key === 'End') {
    event.preventDefault()
    moveToIndex(lastEnabledIndex())
  } else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    const opt = props.options[activeIndex.value]
    if (opt) selectOption(opt)
  } else if (event.key === 'Tab') {
    void onOpenChange(false)
  }
}

watch(
  () => props.options,
  () => {
    if (open.value && !isMobile.value) {
      void nextTick(() => moveMagnet(activeIndex.value, true))
    }
  },
)

watch(isMobile, () => {
  if (open.value) {
    void onOpenChange(false)
  }
})
</script>
<template>
  <div ref="rootRef" class="app-select" :class="{ open, 'is-sm': size === 'sm', 'is-disabled': disabled }">
    <!-- Desktop: Reka UI Popover with collision flipping & magnetic highlight -->
    <PopoverRoot v-if="!isMobile" :open="open" @update:open="onOpenChange">
      <PopoverTrigger as-child>
        <button
          ref="triggerRef"
          type="button"
          role="combobox"
          class="app-select-trigger"
          :aria-label="ariaLabel"
          :aria-expanded="open"
          :aria-controls="open ? listboxId : undefined"
          :aria-activedescendant="activeOptionId"
          aria-haspopup="listbox"
          :disabled="disabled"
          @keydown="onKeydown"
        >
          <span class="app-select-value" :class="{ placeholder: !selectedOption, 'has-icon': !!selectedOption?.icon }">
            <AppIcon v-if="selectedOption?.icon" :name="selectedOption.icon" :size="14" class="app-select-trigger-icon" />
            <span class="app-select-value-text">{{ selectedOption ? selectedOption.label : placeholder }}</span>
          </span>
          <AppIcon name="chevron-down" :size="14" class="app-select-chevron" />
        </button>
      </PopoverTrigger>

      <PopoverPortal :to="portalTarget">
        <PopoverContent
          class="app-select-popover visible"
          :side="'bottom'"
          :align="hasPreviewSlot ? 'end' : 'start'"
          :side-offset="6"
          :collision-padding="10"
          :avoid-collisions="true"
          @open-auto-focus.prevent
          @escape-key-down="(ev) => { ev.stopPropagation(); ev.preventDefault(); void onOpenChange(false); triggerRef?.focus() }"
          @keydown="onKeydown"
        >
          <div v-if="hasPreviewSlot && hoveredOption" class="app-select-preview-dock" aria-live="polite">
            <slot name="preview" :hovered="hoveredOption" :selected="selectedOption" />
          </div>

          <div
            :id="listboxId"
            role="listbox"
            class="app-select-menu visible"
            :aria-label="ariaLabel"
            :style="menuStyle"
          >
            <div ref="listRef" class="app-select-list" @mouseleave="onListLeave">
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
                :id="`${listboxId}-opt-${idx}`"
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
                <AppIcon v-if="opt.icon" :name="opt.icon" :size="15" class="app-select-option-icon" />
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
        </PopoverContent>
      </PopoverPortal>
    </PopoverRoot>

    <!-- Mobile / Android: Touch-friendly bottom sheet -->
    <template v-else>
      <button
        ref="triggerRef"
        type="button"
        role="combobox"
        class="app-select-trigger"
        :aria-label="ariaLabel"
        :aria-expanded="open"
        :aria-controls="open ? listboxId : undefined"
        :aria-activedescendant="activeOptionId"
        aria-haspopup="listbox"
        :disabled="disabled"
        @click="toggleMobileSheet"
        @keydown="onKeydown"
      >
        <span class="app-select-value" :class="{ placeholder: !selectedOption, 'has-icon': !!selectedOption?.icon }">
          <AppIcon v-if="selectedOption?.icon" :name="selectedOption.icon" :size="14" class="app-select-trigger-icon" />
          <span class="app-select-value-text">{{ selectedOption ? selectedOption.label : placeholder }}</span>
        </span>
        <AppIcon name="chevron-down" :size="14" class="app-select-chevron" />
      </button>

      <Teleport :to="portalTarget">
        <Transition name="app-select-sheet">
          <div
            v-if="open"
            class="app-select-sheet-backdrop app-select-popover"
            data-testid="app-select-sheet-backdrop"
            @click.self="closeSheet"
          >
            <div
              class="app-select-sheet"
              role="dialog"
              aria-modal="true"
              :aria-label="ariaLabel || placeholder"
              data-testid="app-select-sheet"
              @keydown="onKeydown"
            >
              <div class="app-select-sheet-handle-wrap" aria-hidden="true">
                <span class="app-select-sheet-handle" />
              </div>
              <div class="app-select-sheet-head">
                <span class="app-select-sheet-title">{{ ariaLabel || placeholder }}</span>
                <button
                  type="button"
                  class="app-select-sheet-close"
                  aria-label="关闭选择"
                  @click="closeSheet"
                >
                  <AppIcon name="close" :size="16" />
                </button>
              </div>
              <div
                ref="listRef"
                :id="listboxId"
                role="listbox"
                class="app-select-sheet-list"
                :aria-label="ariaLabel || placeholder"
              >
                <button
                  v-for="(opt, idx) in options"
                  :id="`${listboxId}-opt-${idx}`"
                  :key="String(opt.value) + '-' + idx"
                  type="button"
                  role="option"
                  class="app-select-sheet-option"
                  :data-index="idx"
                  :class="{ selected: opt.value === modelValue, active: idx === activeIndex }"
                  :aria-selected="opt.value === modelValue"
                  :disabled="opt.disabled"
                  :style="opt.depth ? { paddingLeft: `${16 + opt.depth * 14}px` } : undefined"
                  @click="selectOption(opt)"
                >
                  <AppIcon v-if="opt.icon" :name="opt.icon" :size="16" class="app-select-option-icon" />
                  <span class="app-select-option-body">
                    <span
                      class="app-select-option-label"
                      :style="opt.previewFont ? { fontFamily: opt.previewFont } : undefined"
                    >
                      {{ opt.label }}
                    </span>
                    <span v-if="opt.description" class="app-select-option-desc">{{ opt.description }}</span>
                  </span>
                  <span v-if="opt.value === modelValue" class="app-select-sheet-check-wrap" aria-hidden="true">
                    <AppIcon name="check" :size="15" class="app-select-check" />
                  </span>
                </button>
              </div>
            </div>
          </div>
        </Transition>
      </Teleport>
    </template>
  </div>
</template>
