<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from 'reka-ui'
import AppIcon, { type IconName } from './AppIcon.vue'

export interface ActionMenuItem {
  id: string
  label: string
  description?: string
  icon?: IconName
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
    icon?: IconName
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

const triggerRef = ref<HTMLButtonElement>()
const listRef = ref<HTMLElement>()
const open = ref(false)
const activeIndex = ref(-1)
const magnet = ref({ top: 0, height: 0, visible: false, instant: true })
const portalTarget = ref<HTMLElement | string>('body')

const menuStyle = computed<Record<string, string>>(() => ({
  minWidth: `${props.menuWidth}px`,
  maxWidth: `min(${Math.max(280, props.menuWidth + 24)}px, calc(100vw - 20px))`,
}))

function syncPortalTarget() {
  const parentDialog = triggerRef.value?.closest('dialog')
  portalTarget.value = parentDialog || 'body'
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

function onOpenChange(next: boolean) {
  if (props.disabled && next) return
  if (next) syncPortalTarget()
  open.value = next
  if (!next) {
    activeIndex.value = -1
    magnet.value = { top: 0, height: 0, visible: false, instant: true }
  }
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

function runItem(item: ActionMenuItem) {
  if (item.disabled) return
  open.value = false
  item.onSelect()
}
</script>
<template>
  <div class="action-menu" :class="{ open }">
    <DropdownMenuRoot :open="open" :modal="false" @update:open="onOpenChange">
      <DropdownMenuTrigger as-child>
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
          :disabled="disabled || !items.length"
          @click.stop
        >
          <AppIcon :name="icon" :size="14" />
          <span v-if="label">{{ label }}</span>
          <AppIcon v-if="showChevron" name="chevron-down" :size="12" class="action-menu-chevron" />
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuPortal :to="portalTarget">
        <DropdownMenuContent
          class="app-select-menu action-menu-popover visible"
          :align="align === 'right' ? 'end' : 'start'"
          :side="'bottom'"
          :side-offset="6"
          :collision-padding="10"
          :avoid-collisions="true"
          :aria-label="ariaLabel || label || '更多操作'"
          :style="menuStyle"
          @escape-key-down="(ev) => { ev.stopPropagation(); ev.preventDefault(); open = false; triggerRef?.focus() }"
        >
          <div ref="listRef" class="app-select-list" @mouseleave="onListLeave">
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
              <DropdownMenuSeparator v-if="item.dividerBefore" class="action-menu-divider" />
              <DropdownMenuLabel v-if="item.sectionLabel" class="action-menu-section">
                {{ item.sectionLabel }}
              </DropdownMenuLabel>
              <DropdownMenuItem
                class="action-menu-item"
                :class="{ danger: item.danger, active: idx === activeIndex, checked: item.checked }"
                :data-menu-idx="idx"
                :disabled="item.disabled"
                @pointerenter="onItemEnter(idx)"
                @focus="onItemEnter(idx)"
                @select="runItem(item)"
              >
                <AppIcon v-if="item.icon" :name="item.icon" :size="14" class="action-menu-icon" />
                <span class="action-menu-text">
                  <span class="action-menu-label">{{ item.label }}</span>
                  <span v-if="item.description" class="action-menu-desc">{{ item.description }}</span>
                </span>
              </DropdownMenuItem>
            </template>
          </div>
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenuRoot>
  </div>
</template>
