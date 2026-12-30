<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  getOfflineDictionaryStatus,
  isLocalBackend,
  pickAndInstallOfflineDictionary,
  removeOfflineDictionary,
  type OfflineDictionaryStatus,
} from '../lib/backend'
import { clearDictionaryLookupCache } from '../lib/dictionary'
import { getMediaToolsStatus } from '../lib/mediaApi'
import type { MediaToolsStatus } from '../types/library'
import { useToast } from '../composables/useToast'
import { useBottomSheetDrag } from '../composables/useBottomSheetDrag'
import { useMagneticIndicator } from '../composables/useMagneticIndicator'
import { triggerHaptic } from '../lib/haptics'
import {
  getSoundPack,
  playUiSound,
  setActiveSoundPack,
  setSoundEnabled,
  setSoundVolume,
} from '../lib/uiSound'
import {
  THEME_CATEGORIES_META,
  getThemesByCategory,
  resolveSoundPackId,
  type ThemeCategoryId,
} from '../lib/themeManifest'
import type {
  CodeFontMode,
  DictionaryAccent,
  DictionarySettings,
  FontFamilyMode,
  LineHeightMode,
  ObjectAnnotateSettings,
  ObjectAnnotateType,
  StartupViewMode,
  ThemeMode,
} from '../composables/useTheme'
import AppIcon from './AppIcon.vue'
import AppSelect from './AppSelect.vue'
import KomaSwitch from './KomaSwitch.vue'
import KomaBottomDrawer from './KomaBottomDrawer.vue'

const theme = defineModel<ThemeMode>('theme', { required: true })
const size = defineModel<string>('size', { required: true })
const measure = defineModel<string>('measure', { required: true })
const fontFamily = defineModel<FontFamilyMode>('fontFamily', { required: true })
const codeFont = defineModel<CodeFontMode>('codeFont', { required: true })
const lineHeight = defineModel<LineHeightMode>('lineHeight', { required: true })
const codeWrap = defineModel<boolean>('codeWrap', { required: true })
const focusMode = defineModel<boolean>('focusMode', { required: true })
const objectAnnotate = defineModel<ObjectAnnotateSettings>('objectAnnotate', { required: true })
const dictionary = defineModel<DictionarySettings>('dictionary', { required: true })
const soundEnabled = defineModel<boolean>('soundEnabled', { required: true })
const soundVolume = defineModel<number>('soundVolume', { default: 1 })
const startupView = defineModel<StartupViewMode>('startupView', { default: 'home' })

const emit = defineEmits<{ reset: []; 'open-change': [open: boolean] }>()

const open = ref(false)
const root = ref<HTMLElement>()
const panelRef = ref<HTMLElement>()
const leadingSegRef = ref<HTMLElement>()
const localMode = isLocalBackend()
const { showToast } = useToast()
const offlineDictStatus = ref<OfflineDictionaryStatus | null>(null)
const offlineDictBusy = ref(false)
const mediaToolsStatus = ref<MediaToolsStatus | null>(null)
const mediaToolsLoaded = ref(false)

const ytDlpState = computed<'ready' | 'missing' | 'loading'>(() => {
  if (!mediaToolsLoaded.value) return 'loading'
  return mediaToolsStatus.value?.ytDlp?.available ? 'ready' : 'missing'
})

const ytDlpLabel = computed(() => {
  if (!mediaToolsLoaded.value) return '检测中…'
  const yt = mediaToolsStatus.value?.ytDlp
  if (yt?.available) {
    return yt.version ? `已就绪（${yt.version}）` : '已就绪'
  }
  return '未安装'
})

async function refreshMediaToolsStatus() {
  if (localMode || mediaToolsLoaded.value) return
  try {
    mediaToolsStatus.value = await getMediaToolsStatus()
  } catch {
    mediaToolsStatus.value = { ytDlp: { available: false, version: '' } }
  } finally {
    mediaToolsLoaded.value = true
  }
}
const {
  isMobileViewport,
  sheetDragStyle,
  backdropStyle,
  onHandlePointerDown,
  onBodyPointerDown,
  resetSnap,
} = useBottomSheetDrag({
  onClose: () => { open.value = false },
  snapPoints: ['half', 'full'],
  initialSnap: 'full',
  scrollEl: panelRef,
})
useMagneticIndicator(leadingSegRef, { watchSource: () => [lineHeight.value, open.value] })

interface ThemeOption {
  value: ThemeMode
  label: string
  tagline: string
  bg: string
  ink: string
  accent: string
  secondary?: string
  border: string
  badge?: string
  isDark?: boolean
  styleKind?: ThemeCategoryId
}

interface ThemeCategory {
  id: ThemeCategoryId
  label: string
  groupAriaLabel: string
  dots: [string, string, string]
  cardKind: 'style' | 'classic'
  themes: ThemeOption[]
}

const themeCategories: ThemeCategory[] = THEME_CATEGORIES_META.map(meta => ({
  id: meta.id,
  label: meta.label,
  groupAriaLabel: meta.groupAriaLabel,
  dots: meta.dots,
  cardKind: meta.cardKind,
  themes: getThemesByCategory(meta.id).map(desc => ({
    value: desc.id,
    label: desc.label,
    tagline: desc.tagline,
    bg: desc.bg,
    ink: desc.ink,
    accent: desc.accent,
    secondary: desc.secondary,
    border: desc.border,
    badge: desc.badge,
    isDark: desc.isDark,
    styleKind: desc.categoryId,
  })),
}))

const allThemes = themeCategories.flatMap(c => c.themes)
const activeSoundPack = computed(() => getSoundPack(resolveSoundPackId(theme.value)))
const soundVolumePercent = computed(() => Math.round(soundVolume.value * 100))

function findCategoryId(mode: ThemeMode): ThemeCategoryId {
  return themeCategories.find(c => c.themes.some(t => t.value === mode))?.id ?? 'classic'
}

const activeCategoryId = computed<ThemeCategoryId>(() => findCategoryId(theme.value))
const expandedCategory = ref<ThemeCategoryId | null>(findCategoryId(theme.value))

function toggleCategory(id: ThemeCategoryId) {
  expandedCategory.value = expandedCategory.value === id ? null : id
}

watch(theme, next => {
  expandedCategory.value = findCategoryId(next)
})

function selectTheme(next: ThemeMode) {
  const nextPackId = resolveSoundPackId(next)
  setActiveSoundPack(nextPackId)
  theme.value = next
  triggerHaptic('selection')
  playUiSound('themePreview', { bypassThrottle: true, packId: nextPackId })
}

function toggleSoundEnabled(checked: boolean) {
  soundEnabled.value = checked
  setSoundEnabled(checked)
}

function onVolumeInput(event: Event) {
  const target = event.target as HTMLInputElement | null
  if (!target) return
  const next = Math.max(0, Math.min(1, Number(target.value) / 100))
  soundVolume.value = next
  setSoundVolume(next)
}

function previewCurrentSoundPack() {
  playUiSound('themePreview', { bypassThrottle: true, packId: activeSoundPack.value.id })
}

function openPanel() { open.value = true }
function closePanel() { open.value = false }
function togglePanel() { open.value = !open.value }

defineExpose({ openPanel, closePanel, togglePanel, isOpen: open })

async function refreshOfflineDict() {
  if (!localMode) return
  try {
    offlineDictStatus.value = await getOfflineDictionaryStatus()
  } catch {
    offlineDictStatus.value = { available: false, entries: 0, sizeBytes: 0, fileName: '' }
  }
}

watch(open, isOpen => {
  emit('open-change', isOpen)
  if (isOpen) {
    expandedCategory.value = findCategoryId(theme.value)
    resetSnap()
    if (localMode) void refreshOfflineDict()
    else void refreshMediaToolsStatus()
  }
})

async function handleImportOfflineDict() {
  if (offlineDictBusy.value) return
  offlineDictBusy.value = true
  try {
    const status = await pickAndInstallOfflineDictionary()
    offlineDictStatus.value = status
    clearDictionaryLookupCache()
    showToast(`离线词典已挂载（${status.entries.toLocaleString()} 词条）`, 'success')
  } catch (err) {
    const msg = err instanceof Error ? err.message : '导入离线词典失败'
    if (!/取消/.test(msg)) showToast(msg, 'error')
  } finally {
    offlineDictBusy.value = false
  }
}

async function handleRemoveOfflineDict() {
  if (offlineDictBusy.value || !offlineDictStatus.value?.available) return
  offlineDictBusy.value = true
  try {
    await removeOfflineDictionary()
    offlineDictStatus.value = { available: false, entries: 0, sizeBytes: 0, fileName: '' }
    clearDictionaryLookupCache()
    showToast('已移除离线词典并释放本地空间', 'info')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '移除离线词典失败', 'error')
  } finally {
    offlineDictBusy.value = false
  }
}

const FONT_STACKS: Record<FontFamilyMode, string> = {
  serif: '"Lora", "Songti SC", "Source Han Serif SC", "Noto Serif SC", Georgia, serif',
  sans: '"Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif',
  wenkai: '"LXGW WenKai Lite", "Kaiti SC", "STKaiti", KaiTi, serif',
  fangsong: '"STFangsong", "FangSong", "Lora", Georgia, serif',
}

const CODE_FONT_STACKS: Record<CodeFontMode, string> = {
  jetbrains: '"JetBrains Mono", ui-monospace, Menlo, monospace',
  fira: '"Fira Code", ui-monospace, Menlo, monospace',
  system: 'ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, monospace',
}

const fontOptions: Array<{ value: FontFamilyMode; label: string; description: string; previewFont: string }> = [
  { value: 'serif', label: '衬线书卷', description: 'Lora + 宋体', previewFont: FONT_STACKS.serif },
  { value: 'sans', label: '现代无衬线', description: 'Inter + 苹方', previewFont: FONT_STACKS.sans },
  { value: 'wenkai', label: '霞鹜文楷', description: 'LXGW WenKai 开源楷书', previewFont: FONT_STACKS.wenkai },
  { value: 'fangsong', label: '仿宋清雅', description: '传统典籍书风', previewFont: FONT_STACKS.fangsong },
]

const codeFontOptions: Array<{ value: CodeFontMode; label: string; description: string; previewFont: string }> = [
  { value: 'jetbrains', label: 'JetBrains Mono', description: '高辨识度开源代码字体', previewFont: CODE_FONT_STACKS.jetbrains },
  { value: 'fira', label: 'Fira Code', description: '清晰等宽编程连字风格', previewFont: CODE_FONT_STACKS.fira },
  { value: 'system', label: '系统等宽', description: 'macOS / 系统原生等宽', previewFont: CODE_FONT_STACKS.system },
]

const leadingOptions: Array<{ value: LineHeightMode; label: string }> = [
  { value: 'compact', label: '紧凑' },
  { value: 'normal', label: '舒适' },
  { value: 'relaxed', label: '宽松' },
]

const objectAnnotateOptions: Array<{ key: ObjectAnnotateType; label: string; hint: string }> = [
  { key: 'image', label: '图片', hint: '图片、SVG 与画布' },
  { key: 'formula', label: '公式', hint: '行间与行内数学公式' },
  { key: 'media', label: '音视频', hint: '音频与视频对象' },
]

function toggleObjectAnnotateEnabled(checked: boolean) {
  objectAnnotate.value = { ...objectAnnotate.value, enabled: checked }
}

function toggleObjectAnnotateType(key: ObjectAnnotateType) {
  if (!objectAnnotate.value.enabled) return
  objectAnnotate.value = { ...objectAnnotate.value, [key]: !objectAnnotate.value[key] }
}

const accentOptions: Array<{ value: DictionaryAccent; label: string; hint: string }> = [
  { value: 'us', label: '美音 US', hint: '优先使用美式发音' },
  { value: 'uk', label: '英音 UK', hint: '优先使用英式发音' },
]

function toggleDictionaryEnabled(checked: boolean) {
  dictionary.value = { ...dictionary.value, enabled: checked }
}

function selectDictionaryAccent(accent: DictionaryAccent) {
  if (!dictionary.value.enabled) return
  dictionary.value = { ...dictionary.value, accent }
}

const currentTheme = computed(() => allThemes.find(t => t.value === theme.value) ?? allThemes.find(t => t.value === 'paper') ?? allThemes[0])
const sizeOptions = ['小', '标准', '大'].map(s => ({ value: s, label: s }))
const measureOptions = ['紧凑', '标准', '宽'].map(m => ({ value: m, label: m }))

function onOutside(event: MouseEvent) {
  if (!open.value || isMobileViewport.value) return
  const target = event.target as Element | null
  if (target && root.value?.contains(target)) return
  if (target && typeof target.closest === 'function' && (target.closest('.settings-panel') || target.closest('.app-select-popover'))) return
  open.value = false
}
onMounted(() => document.addEventListener('pointerdown', onOutside))
onBeforeUnmount(() => document.removeEventListener('pointerdown', onOutside))
</script>
<template>
  <div ref="root" class="reading-settings">
    <button
      type="button"
      class="top-btn"
      :class="{ active: open }"
      aria-label="阅读设置"
      :aria-expanded="open"
      @click="open = !open"
    >
      <AppIcon :name="currentTheme.isDark ? 'moon' : 'sun'" :size="15" />
      <span class="top-btn-label">阅读设置</span>
    </button>

    <KomaBottomDrawer
      v-if="isMobileViewport"
      v-model:open="open"
      aria-label="阅读外观设置"
      :snap-points="[0.72, 1]"
      :initial-snap="1"
      content-class="settings-panel is-vaul-drawer"
    >
      <div class="settings-panel-inner">
        <div class="settings-head">
          <span class="settings-title">阅读外观</span>
          <span class="settings-badge">{{ currentTheme.label }} · {{ currentTheme.tagline }}</span>
        </div>

        <div class="theme-accordion" role="region" aria-label="主题风格分类">
          <div
            v-for="cat in themeCategories"
            :key="cat.id"
            class="theme-cat"
            :class="{ 'is-open': expandedCategory === cat.id, 'has-active': activeCategoryId === cat.id }"
            :data-theme-category="cat.id"
          >
            <button
              type="button"
              class="theme-cat-header"
              :aria-expanded="expandedCategory === cat.id"
              :aria-controls="`theme-cat-mobile-${cat.id}`"
              @click="toggleCategory(cat.id)"
            >
              <span class="theme-cat-title">
                <span class="theme-cat-name">{{ cat.label }}</span>
                <i v-if="activeCategoryId === cat.id" class="theme-cat-active-dot" aria-hidden="true" />
              </span>
              <span class="theme-cat-right">
                <span class="theme-cat-dots" aria-hidden="true">
                  <i v-for="(dot, i) in cat.dots" :key="i" :style="{ background: dot }" />
                </span>
                <span class="theme-cat-count">{{ cat.themes.length }}</span>
                <AppIcon name="chevron-down" :size="13" class="theme-cat-chevron" />
              </span>
            </button>
            <div
              :id="`theme-cat-mobile-${cat.id}`"
              class="theme-cat-body"
              :class="{ 'is-open': expandedCategory === cat.id }"
              :aria-hidden="expandedCategory !== cat.id"
              :inert="expandedCategory !== cat.id || undefined"
            >
              <div class="theme-cat-body-inner">
                <div
                  v-if="cat.cardKind === 'style'"
                  class="koma-theme-grid theme-style-grid"
                  :class="`is-${cat.id}`"
                  role="group"
                  :aria-label="cat.groupAriaLabel"
                >
                  <button
                    v-for="t in cat.themes"
                    :key="t.value"
                    type="button"
                    class="koma-theme-card"
                    :class="[`is-style-${cat.id}`, { active: theme === t.value, 'is-dark': t.isDark }]"
                    :data-theme-option="t.value"
                    :aria-label="t.label"
                    :aria-pressed="theme === t.value"
                    :title="`${t.label} · ${t.tagline}`"
                    @click="selectTheme(t.value)"
                  >
                    <span
                      class="koma-theme-preview"
                      :class="`is-style-${cat.id}`"
                      :style="{ background: t.bg, borderColor: t.border, color: t.ink }"
                      aria-hidden="true"
                    >
                      <span class="koma-preview-top">
                        <span class="koma-preview-badge" :style="{ background: t.accent, color: t.isDark ? '#18181b' : '#ffffff' }">{{ t.badge }}</span>
                        <span class="koma-preview-dots">
                          <i :style="{ background: t.accent }" />
                          <i v-if="t.secondary" :style="{ background: t.secondary }" />
                        </span>
                      </span>
                      <span class="koma-preview-lines">
                        <i :style="{ background: t.ink, opacity: 0.72, width: '68%' }" />
                        <i :style="{ background: t.accent, opacity: 0.85, width: '48%' }" />
                      </span>
                    </span>
                    <span class="koma-theme-meta">
                      <span class="koma-theme-name">{{ t.label }}</span>
                      <span class="koma-theme-sub">{{ t.tagline }}</span>
                    </span>
                  </button>
                </div>
                <div v-else class="theme-grid" role="group" :aria-label="cat.groupAriaLabel">
                  <button
                    v-for="t in cat.themes"
                    :key="t.value"
                    type="button"
                    class="theme-card"
                    :class="{ active: theme === t.value }"
                    :data-theme-option="t.value"
                    :aria-label="t.label"
                    :aria-pressed="theme === t.value"
                    :title="`${t.label} · ${t.tagline}`"
                    @click="selectTheme(t.value)"
                  >
                    <span
                      class="theme-swatch"
                      :style="{ background: t.bg, color: t.ink, borderColor: t.border }"
                      aria-hidden="true"
                    >
                      <span class="theme-swatch-aa">Aa</span>
                      <span class="theme-swatch-dot" :style="{ background: t.accent }" />
                    </span>
                    <span class="theme-card-name">{{ t.label }}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="settings-controls">
          <div class="settings-row">
            <span class="settings-label">正文字体</span>
            <AppSelect v-model="fontFamily" aria-label="正文字体" size="sm" :options="fontOptions" />
          </div>
          <div class="settings-row">
            <span class="settings-label">代码字体</span>
            <AppSelect v-model="codeFont" aria-label="代码字体" size="sm" :options="codeFontOptions" />
          </div>
          <div class="settings-row">
            <span class="settings-label">行距</span>
            <div ref="leadingSegRef" class="segmented settings-leading-seg" role="group" aria-label="行距松紧">
              <button
                v-for="opt in leadingOptions"
                :key="opt.value"
                type="button"
                :class="{ active: lineHeight === opt.value }"
                :aria-pressed="lineHeight === opt.value"
                @click="lineHeight = opt.value"
              >
                {{ opt.label }}
              </button>
            </div>
          </div>
          <div class="settings-row">
            <span class="settings-label">正文字号</span>
            <AppSelect v-model="size" aria-label="正文字号" size="sm" :options="sizeOptions" />
          </div>
          <div class="settings-row">
            <span class="settings-label">正文宽度</span>
            <AppSelect v-model="measure" aria-label="正文宽度" size="sm" :options="measureOptions" />
          </div>
        </div>

        <div class="settings-switches">
          <div class="settings-sound-block">
            <div class="settings-switch-row">
              <span class="settings-label-with-tag">
                <span class="settings-label">交互音效</span>
                <span
                  class="sound-pack-pill"
                  :data-sound-pack="activeSoundPack.id"
                  :title="`${activeSoundPack.label}音效包：${activeSoundPack.description}`"
                >
                  {{ activeSoundPack.shortTag }}
                </span>
              </span>
              <KomaSwitch :model-value="soundEnabled" aria-label="交互音效" force-sound @update:model-value="toggleSoundEnabled" />
            </div>
            <div class="settings-volume-row" :class="{ disabled: !soundEnabled }">
              <AppIcon :name="soundEnabled && soundVolumePercent > 0 ? 'volume' : 'volume-x'" :size="13" class="settings-volume-icon" />
              <input
                type="range"
                class="settings-volume-slider"
                min="0"
                max="100"
                step="5"
                :value="soundVolumePercent"
                :disabled="!soundEnabled"
                aria-label="音效音量"
                @input="onVolumeInput"
                @change="previewCurrentSoundPack"
              />
              <span class="settings-volume-val">{{ soundVolumePercent }}%</span>
              <button
                type="button"
                class="settings-sound-preview-btn"
                data-sound="none"
                :disabled="!soundEnabled"
                :title="`试听「${activeSoundPack.shortTag}」主题音效`"
                @click="previewCurrentSoundPack"
              >
                试听
              </button>
            </div>
          </div>
          <div class="settings-switch-row">
            <span class="settings-label">长代码自动换行</span>
            <KomaSwitch v-model="codeWrap" aria-label="长代码自动换行" />
          </div>
          <div class="settings-switch-row">
            <span class="settings-label">专注阅读模式</span>
            <KomaSwitch v-model="focusMode" aria-label="专注阅读模式" />
          </div>
        </div>

        <div class="settings-group settings-object-annotate" role="group" aria-label="对象批注">
          <div class="settings-switch-row">
            <span class="settings-label">对象批注</span>
            <KomaSwitch :model-value="objectAnnotate.enabled" aria-label="启用对象批注" @update:model-value="toggleObjectAnnotateEnabled" />
          </div>
          <div
            class="settings-pill-row"
            :class="{ disabled: !objectAnnotate.enabled }"
            role="group"
            aria-label="对象批注类型"
          >
            <button
              v-for="opt in objectAnnotateOptions"
              :key="opt.key"
              type="button"
              class="settings-pill"
              :class="{ active: objectAnnotate.enabled && objectAnnotate[opt.key] }"
              :aria-pressed="objectAnnotate[opt.key]"
              :disabled="!objectAnnotate.enabled"
              :title="opt.hint"
              @click="toggleObjectAnnotateType(opt.key)"
            >
              <AppIcon v-if="objectAnnotate[opt.key]" name="check" :size="11" />
              <span>{{ opt.label }}</span>
            </button>
          </div>
        </div>

        <div class="settings-group settings-dictionary" role="group" aria-label="英文查词">
          <div class="settings-switch-row">
            <span class="settings-label">英文查词</span>
            <KomaSwitch :model-value="dictionary.enabled" aria-label="启用英文查词" @update:model-value="toggleDictionaryEnabled" />
          </div>
          <div
            class="settings-pill-row"
            :class="{ disabled: !dictionary.enabled }"
            role="group"
            aria-label="偏好口音"
          >
            <button
              v-for="opt in accentOptions"
              :key="opt.value"
              type="button"
              class="settings-pill"
              :class="{ active: dictionary.enabled && dictionary.accent === opt.value }"
              :aria-pressed="dictionary.accent === opt.value"
              :disabled="!dictionary.enabled"
              :title="opt.hint"
              @click="selectDictionaryAccent(opt.value)"
            >
              <AppIcon v-if="dictionary.accent === opt.value" name="check" :size="11" />
              <span>{{ opt.label }}</span>
            </button>
          </div>
          <div v-if="localMode" class="settings-pill-row" style="margin-top: 8px; flex-wrap: wrap">
            <button
              type="button"
              class="settings-pill"
              :class="{ active: offlineDictStatus?.available }"
              :disabled="offlineDictBusy"
              @click="handleImportOfflineDict"
            >
              <AppIcon name="upload" :size="11" />
              <span>
                {{
                  offlineDictBusy
                    ? '处理中…'
                    : offlineDictStatus?.available
                      ? `离线词典 (${offlineDictStatus.entries.toLocaleString()} 词)`
                      : '导入离线词典'
                }}
              </span>
            </button>
            <button
              v-if="offlineDictStatus?.available"
              type="button"
              class="settings-pill"
              :disabled="offlineDictBusy"
              @click="handleRemoveOfflineDict"
            >
              <AppIcon name="trash" :size="11" />
              <span>移除词典</span>
            </button>
          </div>
        </div>

        <div class="settings-group" role="group" aria-label="启动默认页面">
        <div class="settings-switch-row">
          <span class="settings-label">启动页面</span>
        </div>
        <div class="settings-pill-row" role="group" aria-label="选择启动页面">
          <button
            type="button"
            class="settings-pill"
            :class="{ active: startupView === 'home' }"
            :aria-pressed="startupView === 'home'"
            @click="startupView = 'home'"
          >
            <AppIcon v-if="startupView === 'home'" name="check" :size="11" />
            <span>书房首页</span>
          </button>
          <button
            type="button"
            class="settings-pill"
            :class="{ active: startupView === 'reader' }"
            :aria-pressed="startupView === 'reader'"
            @click="startupView = 'reader'"
          >
            <AppIcon v-if="startupView === 'reader'" name="check" :size="11" />
            <span>上次阅读</span>
          </button>
        </div>
      </div>

      <div v-if="!localMode" class="settings-row settings-media-engine" data-testid="ytdlp-status-row">
          <span class="settings-label">媒体解析引擎 (yt-dlp)</span>
          <span class="settings-engine-pill" :data-state="ytDlpState">
            <i class="settings-engine-dot" aria-hidden="true" />
            <span>{{ ytDlpLabel }}</span>
          </span>
        </div>

        <div class="settings-foot">
          <button type="button" class="btn-ghost btn-sm" @click="emit('reset')">
            <AppIcon name="rotate-ccw" :size="12" />
            <span>恢复默认设置</span>
          </button>
        </div>
      </div>
    </KomaBottomDrawer>

    <div
      v-else-if="open"
      ref="panelRef"
      class="settings-panel"
      role="dialog"
      aria-label="阅读外观设置"
      @keydown.esc.stop="open = false"
    >
      <div class="settings-head">
        <span class="settings-title">阅读外观</span>
        <span class="settings-badge">{{ currentTheme.label }} · {{ currentTheme.tagline }}</span>
      </div>

      <div class="theme-accordion" role="region" aria-label="主题风格分类">
        <div
          v-for="cat in themeCategories"
          :key="cat.id"
          class="theme-cat"
          :class="{ 'is-open': expandedCategory === cat.id, 'has-active': activeCategoryId === cat.id }"
          :data-theme-category="cat.id"
        >
          <button
            type="button"
            class="theme-cat-header"
            :aria-expanded="expandedCategory === cat.id"
            :aria-controls="`theme-cat-desktop-${cat.id}`"
            @click="toggleCategory(cat.id)"
          >
            <span class="theme-cat-title">
              <span class="theme-cat-name">{{ cat.label }}</span>
              <i v-if="activeCategoryId === cat.id" class="theme-cat-active-dot" aria-hidden="true" />
            </span>
            <span class="theme-cat-right">
              <span class="theme-cat-dots" aria-hidden="true">
                <i v-for="(dot, i) in cat.dots" :key="i" :style="{ background: dot }" />
              </span>
              <span class="theme-cat-count">{{ cat.themes.length }}</span>
              <AppIcon name="chevron-down" :size="13" class="theme-cat-chevron" />
            </span>
          </button>
          <div
            :id="`theme-cat-desktop-${cat.id}`"
            class="theme-cat-body"
            :class="{ 'is-open': expandedCategory === cat.id }"
            :aria-hidden="expandedCategory !== cat.id"
            :inert="expandedCategory !== cat.id || undefined"
          >
            <div class="theme-cat-body-inner">
              <div
                v-if="cat.cardKind === 'style'"
                class="koma-theme-grid theme-style-grid"
                :class="`is-${cat.id}`"
                role="group"
                :aria-label="cat.groupAriaLabel"
              >
                <button
                  v-for="t in cat.themes"
                  :key="t.value"
                  type="button"
                  class="koma-theme-card"
                  :class="[`is-style-${cat.id}`, { active: theme === t.value, 'is-dark': t.isDark }]"
                  :data-theme-option="t.value"
                  :aria-label="t.label"
                  :aria-pressed="theme === t.value"
                  :title="`${t.label} · ${t.tagline}`"
                  @click="selectTheme(t.value)"
                >
                  <span
                    class="koma-theme-preview"
                    :class="`is-style-${cat.id}`"
                    :style="{ background: t.bg, borderColor: t.border, color: t.ink }"
                    aria-hidden="true"
                  >
                    <span class="koma-preview-top">
                      <span class="koma-preview-badge" :style="{ background: t.accent, color: t.isDark ? '#18181b' : '#ffffff' }">{{ t.badge }}</span>
                      <span class="koma-preview-dots">
                        <i :style="{ background: t.accent }" />
                        <i v-if="t.secondary" :style="{ background: t.secondary }" />
                      </span>
                    </span>
                    <span class="koma-preview-lines">
                      <i :style="{ background: t.ink, opacity: 0.72, width: '68%' }" />
                      <i :style="{ background: t.accent, opacity: 0.85, width: '48%' }" />
                    </span>
                  </span>
                  <span class="koma-theme-meta">
                    <span class="koma-theme-name">{{ t.label }}</span>
                    <span class="koma-theme-sub">{{ t.tagline }}</span>
                  </span>
                </button>
              </div>
              <div v-else class="theme-grid" role="group" :aria-label="cat.groupAriaLabel">
                <button
                  v-for="t in cat.themes"
                  :key="t.value"
                  type="button"
                  class="theme-card"
                  :class="{ active: theme === t.value }"
                  :data-theme-option="t.value"
                  :aria-label="t.label"
                  :aria-pressed="theme === t.value"
                  :title="`${t.label} · ${t.tagline}`"
                  @click="selectTheme(t.value)"
                >
                  <span
                    class="theme-swatch"
                    :style="{ background: t.bg, color: t.ink, borderColor: t.border }"
                    aria-hidden="true"
                  >
                    <span class="theme-swatch-aa">Aa</span>
                    <span class="theme-swatch-dot" :style="{ background: t.accent }" />
                  </span>
                  <span class="theme-card-name">{{ t.label }}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="settings-divider" aria-hidden="true" />

      <div class="settings-controls">
        <label class="settings-row">
          <span class="settings-label">正文字体</span>
          <AppSelect v-model="fontFamily" aria-label="正文字体" size="sm" :options="fontOptions">
            <template #preview="{ hovered, selected }">
              <div class="font-compare-card">
                <div class="font-compare-block current">
                  <div class="font-compare-head">
                    <span class="font-compare-tag">当前字体</span>
                    <span class="font-compare-name">{{ selected?.label }}</span>
                  </div>
                  <div class="font-compare-sample" :style="{ fontFamily: selected?.previewFont }">
                    <p class="font-compare-title">深度学习 · Deep Learning</p>
                    <p class="font-compare-text">梯度沿损失曲面最速下降，每一步推导都清晰易读。</p>
                  </div>
                </div>
                <div class="font-compare-sep">
                  <span>{{ hovered.value === selected?.value ? '与当前一致' : '悬停对比' }}</span>
                </div>
                <div class="font-compare-block preview" :class="{ same: hovered.value === selected?.value }">
                  <div class="font-compare-head">
                    <span class="font-compare-tag accent">预览效果</span>
                    <span class="font-compare-name">{{ hovered.label }}</span>
                  </div>
                  <div class="font-compare-sample" :style="{ fontFamily: hovered.previewFont }">
                    <p class="font-compare-title">深度学习 · Deep Learning</p>
                    <p class="font-compare-text">梯度沿损失曲面最速下降，每一步推导都清晰易读。</p>
                  </div>
                </div>
              </div>
            </template>
          </AppSelect>
        </label>
        <label class="settings-row">
          <span class="settings-label">代码字体</span>
          <AppSelect v-model="codeFont" aria-label="代码字体" size="sm" :options="codeFontOptions">
            <template #preview="{ hovered, selected }">
              <div class="font-compare-card">
                <div class="font-compare-block current">
                  <div class="font-compare-head">
                    <span class="font-compare-tag">当前代码</span>
                    <span class="font-compare-name">{{ selected?.label }}</span>
                  </div>
                  <pre class="font-compare-code" :style="{ fontFamily: selected?.previewFont }">def step(lr=0.01):
    # 0/O 1/l/I != >= ->
    return w - lr * grad</pre>
                </div>
                <div class="font-compare-sep">
                  <span>{{ hovered.value === selected?.value ? '与当前一致' : '悬停对比' }}</span>
                </div>
                <div class="font-compare-block preview" :class="{ same: hovered.value === selected?.value }">
                  <div class="font-compare-head">
                    <span class="font-compare-tag accent">预览效果</span>
                    <span class="font-compare-name">{{ hovered.label }}</span>
                  </div>
                  <pre class="font-compare-code" :style="{ fontFamily: hovered.previewFont }">def step(lr=0.01):
    # 0/O 1/l/I != >= ->
    return w - lr * grad</pre>
                </div>
              </div>
            </template>
          </AppSelect>
        </label>
        <div class="settings-row">
          <span class="settings-label">行距</span>
          <div ref="leadingSegRef" class="segmented settings-leading-seg" role="group" aria-label="行距松紧">
            <button
              v-for="opt in leadingOptions"
              :key="opt.value"
              type="button"
              :class="{ active: lineHeight === opt.value }"
              :aria-pressed="lineHeight === opt.value"
              @click="lineHeight = opt.value"
            >
              {{ opt.label }}
            </button>
          </div>
        </div>
        <label class="settings-row">
          <span class="settings-label">正文字号</span>
          <AppSelect v-model="size" aria-label="正文字号" size="sm" :options="sizeOptions" />
        </label>
        <label class="settings-row">
          <span class="settings-label">正文宽度</span>
          <AppSelect v-model="measure" aria-label="正文宽度" size="sm" :options="measureOptions" />
        </label>
      </div>

      <div class="settings-divider" aria-hidden="true" />

      <div class="settings-switches">
        <div class="settings-sound-block">
          <div class="settings-switch-row">
            <span class="settings-label-with-tag">
              <span class="settings-label">交互音效</span>
              <span
                class="sound-pack-pill"
                :data-sound-pack="activeSoundPack.id"
                :title="`${activeSoundPack.label}音效包：${activeSoundPack.description}`"
              >
                {{ activeSoundPack.shortTag }}
              </span>
            </span>
            <KomaSwitch :model-value="soundEnabled" aria-label="交互音效" force-sound @update:model-value="toggleSoundEnabled" />
          </div>
          <div class="settings-volume-row" :class="{ disabled: !soundEnabled }">
            <AppIcon :name="soundEnabled && soundVolumePercent > 0 ? 'volume' : 'volume-x'" :size="13" class="settings-volume-icon" />
            <input
              type="range"
              class="settings-volume-slider"
              min="0"
              max="100"
              step="5"
              :value="soundVolumePercent"
              :disabled="!soundEnabled"
              aria-label="音效音量"
              @input="onVolumeInput"
              @change="previewCurrentSoundPack"
            />
            <span class="settings-volume-val">{{ soundVolumePercent }}%</span>
            <button
              type="button"
              class="settings-sound-preview-btn"
              data-sound="none"
              :disabled="!soundEnabled"
              :title="`试听「${activeSoundPack.shortTag}」主题音效`"
              @click="previewCurrentSoundPack"
            >
              试听
            </button>
          </div>
        </div>
        <div class="settings-switch-row">
          <span class="settings-label">长代码自动换行</span>
          <KomaSwitch v-model="codeWrap" aria-label="长代码自动换行" />
        </div>
        <div class="settings-switch-row">
          <span class="settings-label">专注阅读模式</span>
          <KomaSwitch v-model="focusMode" aria-label="专注阅读模式" />
        </div>
      </div>

      <div class="settings-group settings-object-annotate" role="group" aria-label="对象批注">
        <div class="settings-switch-row">
          <span class="settings-label">对象批注</span>
          <KomaSwitch :model-value="objectAnnotate.enabled" aria-label="启用对象批注" @update:model-value="toggleObjectAnnotateEnabled" />
        </div>
        <div
          class="settings-pill-row"
          :class="{ disabled: !objectAnnotate.enabled }"
          role="group"
          aria-label="对象批注类型"
        >
          <button
            v-for="opt in objectAnnotateOptions"
            :key="opt.key"
            type="button"
            class="settings-pill"
            :class="{ active: objectAnnotate.enabled && objectAnnotate[opt.key] }"
            :aria-pressed="objectAnnotate[opt.key]"
            :disabled="!objectAnnotate.enabled"
            :title="opt.hint"
            @click="toggleObjectAnnotateType(opt.key)"
          >
            <AppIcon v-if="objectAnnotate[opt.key]" name="check" :size="11" />
            <span>{{ opt.label }}</span>
          </button>
        </div>
      </div>

      <div class="settings-group settings-dictionary" role="group" aria-label="英文查词">
        <div class="settings-switch-row">
          <span class="settings-label">英文查词</span>
          <KomaSwitch :model-value="dictionary.enabled" aria-label="启用英文查词" @update:model-value="toggleDictionaryEnabled" />
        </div>
        <div
          class="settings-pill-row"
          :class="{ disabled: !dictionary.enabled }"
          role="group"
          aria-label="偏好口音"
        >
          <button
            v-for="opt in accentOptions"
            :key="opt.value"
            type="button"
            class="settings-pill"
            :class="{ active: dictionary.enabled && dictionary.accent === opt.value }"
            :aria-pressed="dictionary.accent === opt.value"
            :disabled="!dictionary.enabled"
            :title="opt.hint"
            @click="selectDictionaryAccent(opt.value)"
          >
            <AppIcon v-if="dictionary.accent === opt.value" name="check" :size="11" />
            <span>{{ opt.label }}</span>
          </button>
        </div>
        <div v-if="localMode" class="settings-pill-row" style="margin-top: 8px; flex-wrap: wrap">
          <button
            type="button"
            class="settings-pill"
            :class="{ active: offlineDictStatus?.available }"
            :disabled="offlineDictBusy"
            @click="handleImportOfflineDict"
          >
            <AppIcon name="upload" :size="11" />
            <span>
              {{
                offlineDictBusy
                  ? '处理中…'
                  : offlineDictStatus?.available
                    ? `离线词典 (${offlineDictStatus.entries.toLocaleString()} 词)`
                    : '导入离线词典'
              }}
            </span>
          </button>
          <button
            v-if="offlineDictStatus?.available"
            type="button"
            class="settings-pill"
            :disabled="offlineDictBusy"
            @click="handleRemoveOfflineDict"
          >
            <AppIcon name="trash" :size="11" />
            <span>移除词典</span>
          </button>
        </div>
      </div>

      <div class="settings-group" role="group" aria-label="启动默认页面">
        <div class="settings-switch-row">
          <span class="settings-label">启动页面</span>
        </div>
        <div class="settings-pill-row" role="group" aria-label="选择启动页面">
          <button
            type="button"
            class="settings-pill"
            :class="{ active: startupView === 'home' }"
            :aria-pressed="startupView === 'home'"
            @click="startupView = 'home'"
          >
            <AppIcon v-if="startupView === 'home'" name="check" :size="11" />
            <span>书房首页</span>
          </button>
          <button
            type="button"
            class="settings-pill"
            :class="{ active: startupView === 'reader' }"
            :aria-pressed="startupView === 'reader'"
            @click="startupView = 'reader'"
          >
            <AppIcon v-if="startupView === 'reader'" name="check" :size="11" />
            <span>上次阅读</span>
          </button>
        </div>
      </div>

      <div v-if="!localMode" class="settings-row settings-media-engine" data-testid="ytdlp-status-row">
        <span class="settings-label">媒体解析引擎 (yt-dlp)</span>
        <span class="settings-engine-pill" :data-state="ytDlpState">
          <i class="settings-engine-dot" aria-hidden="true" />
          <span>{{ ytDlpLabel }}</span>
        </span>
      </div>

      <div class="settings-foot">
        <button type="button" class="btn-ghost btn-sm" @click="emit('reset')">
          <AppIcon name="rotate-ccw" :size="12" />
          <span>恢复默认设置</span>
        </button>
      </div>
    </div>
  </div>
</template>
