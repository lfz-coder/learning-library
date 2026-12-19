<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import AppIcon from './AppIcon.vue'

export interface ActionMenuItem {
  id: string
  label: string
  description?: string
  icon?: InstanceType<typeof AppIcon>['$props']['name']
  danger?: boolean
  disabled?: boolean
  checked?: boolean
  dividerBefore?: boolean
  sectionLabel?: string
  onSelect: () => void
}

const props = withDefaults(
  defineProps<{
    items: ActionMenuItem[]
    label?: string
    ariaLabel?: string
    title?: string
    icon?: InstanceType<typeof AppIcon>['$props']['name']
    align?: 'left' | 'right'
    variant?: 'ghost' | 'icon' | 'default' | 'primary'
    size?: 'sm' | 'md'
    menuWidth?: number
    showChevron?: boolean
    disabled?: boolean
  }>(),
  {
    icon: 'more',
    align: 'right',
    variant: 'ghost',
    size: 'sm',
    menuWidth: 224,
    showChevron: false,
    disabled: false,
  },
)

const rootRef = ref<HTMLElement>()
const triggerRef = ref<HTMLButtonElement>()
const menuRef = ref<HTMLElement>()
const listRef = ref<HTMLElement>()
const open = ref(false)
const activeIndex = ref(-1)
const placement = ref<'below' | 'above'>('below')
const menuStyle = ref<Record<string, string>>({})
const magnet = ref({ top: 0, height: 0, visible: false, instant: true })

function updatePosition() {
  const trigger = triggerRef.value
  if (!trigger) return
  const rect = trigger.getBoundingClientRect()
  const margin = 10
  const gap = 6
  const estWidth = props.menuWidth
  const estHeight = Math.min(320, props.items.length * 56 + 16)
  const spaceBelow = window.innerHeight - rect.bottom - margin - gap
  const spaceAbove = rect.top - margin - gap
  const openAbove = spaceBelow < Math.min(estHeight, 160) && spaceAbove > spaceBelow
  placement.value = openAbove ? 'above' : 'below'

  const idealLeft = props.align === 'right' ? rect.right - estWidth : rect.left
  const left = Math.max(margin, Math.min(idealLeft, window.innerWidth - estWidth - margin))

  const style: Record<string, string> = {
    left: `${Math.round(left)}px`,
    minWidth: `${estWidth}px`,
    maxWidth: `min(${Math.max(280, estWidth + 24)}px, calc(100vw - ${margin * 2}px))`,
    maxHeight: `${Math.max(120, Math.min(340, openAbove ? spaceAbove : spaceBelow))}px`,
  }
  if (openAbove) {
    style.bottom = `${Math.round(window.innerHeight - rect.top + gap)}px`
    style.top = 'auto'
  } else {
    style.top = `${Math.round(rect.bottom + gap)}px`
    style.bottom = 'auto'
  }
  menuStyle.value = style
}

function moveMagnet(index: number, instant = false) {
  const list = listRef.value
  if (!list || index < 0 || index >= props.items.length) {
    magnet.value = { ...magnet.value, visible: false }
    return
  }
  const el = list.querySelector<HTMLElement>(`[data-menu-idx="${index}"]`)
  if (!el) return
  magnet.value = {
    top: el.offsetTop,
    height: el.offsetHeight,
    visible: true,
    instant,
  }
}

async function openMenu() {
  if (props.disabled || open.value || !props.items.length) return
  activeIndex.value = -1
  updatePosition()
  open.value = true
  await nextTick()
  const menu = menuRef.value as (HTMLElement & { showPopover?: () => void }) | undefined
  try {
    menu?.showPopover?.()
  } catch {
    // Ignore if popover API unavailable
  }
  updatePosition()
  requestAnimationFrame(() => {
    magnet.value = { ...magnet.value, instant: false }
  })
}

function closeMenu(restoreFocus = false) {
  if (!open.value) return
  const menu = menuRef.value as (HTMLElement & { hidePopover?: () => void }) | undefined
  try {
    menu?.hidePopover?.()
  } catch {
    // Ignore
  }
  open.value = false
  activeIndex.value = -1
  magnet.value = { top: 0, height: 0, visible: false, instant: true }
  if (restoreFocus) triggerRef.value?.focus()
}

function toggle() {
  if (open.value) closeMenu(true)
  else void openMenu()
}

function runItem(item: ActionMenuItem) {
  if (item.disabled) return
  closeMenu(false)
  item.onSelect()
}

function onItemEnter(idx: number) {
  if (props.items[idx]?.disabled) return
  const wasHidden = !magnet.value.visible
  activeIndex.value = idx
  moveMagnet(idx, wasHidden)
  if (wasHidden) {
    requestAnimationFrame(() => {
      magnet.value = { ...magnet.value, instant: false }
    })
  }
}

function onListLeave() {
  activeIndex.value = -1
  magnet.value = { ...magnet.value, visible: false }
}

function step(delta: number) {
  if (!props.items.length) return
  let next = activeIndex.value
  for (let i = 0; i < props.items.length; i++) {
    next = (next + delta + props.items.length) % props.items.length
    if (!props.items[next]?.disabled) break
  }
  activeIndex.value = next
  moveMagnet(next, false)
}

function onKeydown(event: KeyboardEvent) {
  if (!open.value) {
    if (['ArrowDown', 'Enter', ' '].includes(event.key)) {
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
    step(1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    step(-1)
  } else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    const item = props.items[activeIndex.value]
    if (item) runItem(item)
  } else if (event.key === 'Tab') {
    closeMenu(false)
  }
}

function onOutside(event: PointerEvent) {
  if (!open.value) return
  const target = event.target as Node | null
  if (target && rootRef.value?.contains(target)) return
  closeMenu(false)
}

function onReposition() {
  if (open.value) updatePosition()
}

onMounted(() => {
  document.addEventListener('pointerdown', onOutside, true)
  window.addEventListener('resize', onReposition)
  window.addEventListener('scroll', onReposition, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onOutside, true)
  window.removeEventListener('resize', onReposition)
  window.removeEventListener('scroll', onReposition, true)
})
</script>
<template>
  <div ref="rootRef" class="action-menu" :class="{ open }">
    <button
      ref="triggerRef"
      type="button"
      :class="
        variant === 'icon'
          ? 'btn-icon'
          : variant === 'primary'
            ? (size === 'md' ? 'btn-primary' : 'btn-primary btn-sm')
            : variant === 'ghost'
              ? (size === 'md' ? 'btn-ghost' : 'btn-ghost btn-sm')
              : (size === 'md' ? '' : 'btn-sm')
      "
      :aria-label="ariaLabel || label || '更多操作'"
      :title="title || ariaLabel || label"
      aria-haspopup="menu"
      :aria-expanded="open"
      :disabled="disabled"
      @click.stop="toggle"
      @keydown="onKeydown"
    >
      <AppIcon :name="icon" :size="14" />
      <span v-if="label">{{ label }}</span>
      <AppIcon v-if="showChevron" name="chevron-down" :size="12" class="action-menu-chevron" />
    </button>

    <div
      ref="menuRef"
      popover="manual"
      role="menu"
      class="app-select-menu action-menu-popover"
      :class="{ visible: open }"
      :data-placement="placement"
      :aria-label="ariaLabel || label || '更多操作'"
      :style="menuStyle"
      @keydown="onKeydown"
    >
      <div v-if="open" ref="listRef" class="app-select-list" @mouseleave="onListLeave">
        <div
          class="app-select-magnet"
          :class="{ instant: magnet.instant, danger: activeIndex >= 0 && items[activeIndex]?.danger }"
          aria-hidden="true"
          :style="{
            transform: `translate3d(0, ${magnet.top}px, 0)`,
            height: `${magnet.height}px`,
            opacity: magnet.visible ? 1 : 0,
          }"
        />
        <template v-for="(item, idx) in items" :key="item.id">
          <div v-if="item.dividerBefore" class="action-menu-divider" role="separator" />
          <div v-if="item.sectionLabel" class="action-menu-section" role="presentation">{{ item.sectionLabel }}</div>
          <button
            type="button"
            role="menuitem"
            class="action-menu-item"
            :class="{ danger: item.danger, active: idx === activeIndex, checked: item.checked }"
            :data-menu-idx="idx"
            :disabled="item.disabled"
            @mouseenter="onItemEnter(idx)"
            @click="runItem(item)"
          >
            <AppIcon v-if="item.icon" :name="item.icon" :size="14" class="action-menu-icon" />
            <span class="action-menu-text">
              <span class="action-menu-label">{{ item.label }}</span>
              <span v-if="item.description" class="action-menu-desc">{{ item.description }}</span>
            </span>
          </button>
        </template>
      </div>
    </div>
  </div>
</template>
