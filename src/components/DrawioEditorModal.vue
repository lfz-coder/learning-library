<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Capacitor } from '@capacitor/core'
import { DARK_THEME_MODES, type ThemeMode } from '../composables/useTheme'
import { useConfirm } from '../composables/useConfirm'
import { useToast } from '../composables/useToast'
import {
  fetchDrawioText,
  parseDrawioPagesFromXml,
  saveDiagramPair,
  type SavedDiagramResult,
} from '../lib/drawioApi'
import { renderXmlInHiddenIframe } from '../lib/drawioSilentRender'
import { resolveDesktopUrl } from '../lib/desktopBridge'

const props = withDefaults(
  defineProps<{
    open: boolean
    sourceId: string
    initialTitle?: string
    initialDiagramId?: string
    commitChapter?: (result: SavedDiagramResult) => Promise<void>
    initialXml?: string
    initialDrawioUrl?: string
  }>(),
  {
    initialTitle: '系统架构图',
    initialDiagramId: '',
    initialXml: '',
    initialDrawioUrl: '',
  },
)

const emit = defineEmits<{
  close: []
  saved: [result: SavedDiagramResult]
}>()

const { confirm } = useConfirm()
const { showToast } = useToast()

const DEFAULT_EMPTY_XML =
  '<mxfile host="koma" modified="2026-01-01T00:00:00.000Z" agent="Koma" version="1.1.0" type="device">' +
  '<diagram id="page-1" name="Page-1">' +
  '<mxGraphModel dx="1000" dy="600" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="827" pageHeight="1169" math="0" shadow="0">' +
  '<root><mxCell id="0"/><mxCell id="1" parent="0"/></root>' +
  '</mxGraphModel></diagram></mxfile>'

const HISTORY_STATE_KEY = '__komaDrawioEditorModal'

const iframeRef = ref<HTMLIFrameElement | null>(null)
const titleInput = ref(props.initialTitle || '系统架构图')
const statusText = ref('正在启动离线 draw.io 引擎...')
const saving = ref(false)
const dirty = ref(false)
const ready = ref(false)
const viewportWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1280)
const visualViewportHeight = ref<number | null>(null)
const keyboardInset = ref(0)

let currentXml = DEFAULT_EMPTY_XML
const startupFailed = ref(false)
let startupTimer: number | undefined

function failStartup(reason = '图表编辑器加载失败，请重试') {
  if (!props.open || ready.value) return
  window.clearTimeout(startupTimer)
  loadAbort?.abort()
  startupFailed.value = true
  statusText.value = reason
}

function startEditor() {
  window.clearTimeout(startupTimer)
  startupFailed.value = false
  statusText.value = '正在启动离线图表编辑器…'
  startupTimer = window.setTimeout(() => failStartup('图表编辑器启动超时，请重试'), 25000)
}

function checkEditorResponse() {
  // HTTP error pages also fire iframe load. Reject them before displaying the frame.
  const doc = iframeRef.value?.contentDocument
  if (doc && doc.URL !== 'about:blank' && !doc.scripts.length) failStartup()
}

let saveTimer: number | undefined
let loadAbort: AbortController | null = null
let listenersAttached = false
let historyPushed = false
let ignoringNextPopstate = false
let closingConfirmOpen = false

const isNativeMobile = computed(() => {
  try {
    return typeof window !== 'undefined' && Capacitor.isNativePlatform()
  } catch {
    return false
  }
})

const isCompactUi = computed(() => isNativeMobile.value || viewportWidth.value < 768)

const drawioUiMode = computed<'min' | 'atlas'>(() => (isCompactUi.value ? 'min' : 'atlas'))

const modalInlineStyle = computed(() => {
  const style: Record<string, string> = {}
  if (visualViewportHeight.value !== null && visualViewportHeight.value > 0) {
    style.height = `${Math.round(visualViewportHeight.value)}px`
  }
  if (keyboardInset.value > 0) {
    style['--drawio-keyboard-inset'] = `${Math.round(keyboardInset.value)}px`
  }
  return style
})

const isDark = computed(() => {
  if (!props.open || typeof document === 'undefined') return false
  const theme = (document.documentElement.dataset.theme || 'koma-paper') as ThemeMode
  return DARK_THEME_MODES.has(theme)
})

const initialUi = ref(drawioUiMode.value)
const iframeSrc = computed(() => {
  if (!props.open) return ''
  const params = new URLSearchParams({
    embed: '1',
    proto: 'json',
    configure: '1',
    spin: '1',
    libraries: '1',
    offline: '1',
    stealth: '1',
    saveAndExit: '1',
    gapi: '0',
    db: '0',
    od: '0',
    tr: '0',
    gh: '0',
    gl: '0',
    browser: '0',
    local: '0',
    noExitBtn: '0',
    lang: 'zh',
    dark: isDark.value ? '1' : '0',
    ui: initialUi.value,
  })
  return resolveDesktopUrl(`/vendor/drawio/index.html?${params.toString()}`)
})

function buildThemeConfig(): Record<string, unknown> {
  const cs = getComputedStyle(document.documentElement)
  const bg = cs.getPropertyValue('--bg').trim() || (isDark.value ? '#161b18' : '#faf8f3')
  const bgElev = cs.getPropertyValue('--bg-elevated').trim() || bg
  const surface = cs.getPropertyValue('--surface').trim() || bgElev
  const ink = cs.getPropertyValue('--ink').trim() || (isDark.value ? '#f3f4f6' : '#1f2937')
  const accent = cs.getPropertyValue('--accent').trim() || '#2563eb'
  const line = cs.getPropertyValue('--line').trim() || 'rgba(128,128,128,0.22)'

  const css = [
    'html, body, *, *::before, *::after, a, button, div, svg, canvas, input, select { -webkit-tap-highlight-color: transparent !important; }',
    'button, .geButton, .geMenuItem, .geItem, .geToolbarButton { -webkit-touch-callout: none; touch-action: manipulation; }',
    `body.geEditor { background: ${bg} !important; color: ${ink} !important; overscroll-behavior: contain; }`,
    `.geMenubarContainer, .geToolbarContainer, .geSidebarContainer, .geFormatContainer, .geTabContainer { background-color: ${bgElev} !important; border-color: ${line} !important; }`,
    `.geButton:active, .geMenuItem:active, .geItem:active, .geToolbarButton:active { transform: scale(0.96); background-color: ${surface} !important; }`,
    `.gePrimaryBtn { background-color: ${accent} !important; border-color: ${accent} !important; }`,
    isCompactUi.value
      ? '.geToolbarContainer .geButton, .geMenubarContainer .geItem { min-height: 36px; min-width: 36px; }'
      : '',
  ]
    .filter(Boolean)
    .join('\n')

  return {
    css,
    defaultFonts: ['Inter', 'LXGW WenKai Lite', 'PingFang SC', 'Microsoft YaHei', 'Helvetica', 'Arial'],
    customPresetColors: [
      accent.replace('#', ''),
      '2563eb',
      '059669',
      'd97706',
      'dc2626',
      '7c3aed',
      '0f172a',
      'f8fafc',
    ].filter(c => /^[0-9a-fA-F]{6}$/.test(c)),
  }
}

function postToDrawio(payload: Record<string, unknown>) {
  const win = iframeRef.value?.contentWindow
  if (!win) return
  win.postMessage(JSON.stringify(payload), window.location.origin)
}

async function resolveInitialXml(): Promise<string> {
  if (props.initialXml && props.initialXml.trim()) {
    return props.initialXml.trim()
  }
  if (props.initialDrawioUrl && props.initialDrawioUrl.trim()) {
    loadAbort?.abort()
    loadAbort = new AbortController()
    const xml = await fetchDrawioText(props.initialDrawioUrl, loadAbort.signal)
    if (!xml.trim()) throw new Error('原图表为空，无法编辑')
    return xml.trim()
  }
  return DEFAULT_EMPTY_XML
}

function syncViewportMetrics() {
  if (typeof window === 'undefined') return
  viewportWidth.value = window.innerWidth
  const vv = window.visualViewport
  if (vv) {
    const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop)
    keyboardInset.value = kb > 40 ? kb : 0
    visualViewportHeight.value = kb > 40 ? vv.height : null
  } else {
    keyboardInset.value = 0
    visualViewportHeight.value = null
  }
}

function pushBackHistoryGuard() {
  if (typeof window === 'undefined' || historyPushed) return
  try {
    const prev = window.history.state && typeof window.history.state === 'object' ? window.history.state : {}
    window.history.pushState({ ...prev, [HISTORY_STATE_KEY]: true }, '')
    historyPushed = true
  } catch {
    historyPushed = false
  }
}

function popBackHistoryGuard() {
  if (typeof window === 'undefined' || !historyPushed) return
  historyPushed = false
  try {
    if (window.history.state && window.history.state[HISTORY_STATE_KEY]) {
      ignoringNextPopstate = true
      window.history.back()
    }
  } catch {
    // ignore
  }
}

function releaseIframeAndBuffers() {
  window.clearTimeout(startupTimer)
  loadAbort?.abort()
  loadAbort = null
  window.clearTimeout(saveTimer)
  currentXml = DEFAULT_EMPTY_XML
  if (iframeRef.value) {
    try {
      iframeRef.value.src = 'about:blank'
    } catch {
      // ignore cross-origin or detached iframe errors
    }
  }
}

async function persistDiagram(xml: string, closeAfterSave: boolean) {
  window.clearTimeout(saveTimer)
  saving.value = true
  const frame = iframeRef.value
  try {
    if (!xml.trim()) throw new Error('画布内容为空，无法保存')
    statusText.value = '正在逐页导出高清矢量图...'
    const { pageIds, pageNames } = parseDrawioPagesFromXml(xml)
    const pageSvgs = await renderXmlInHiddenIframe(xml, pageIds)
    if (!props.open || frame !== iframeRef.value) return
    const result = await saveDiagramPair(props.sourceId, {
      xml, svg: pageSvgs[0], pageSvgs, pageNames, pageIds,
      title: titleInput.value.trim() || 'draw.io 架构图',
      diagramId: props.initialDiagramId || undefined,
    })
    if (!props.open || frame !== iframeRef.value) return
    await props.commitChapter?.(result)
    dirty.value = false
    saving.value = false
    statusText.value = '已保存'
    postToDrawio({ action: 'status', message: '已保存', modified: false })
    emit('saved', result)
    if (closeAfterSave) {
      emit('close')
    }
  } catch (err) {
    saving.value = false
    statusText.value = '保存失败'
    showToast(err instanceof Error ? err.message : '保存架构图失败', 'error')
  }
}

async function handleRequestClose(fromPopstate = false) {
  if (saving.value || closingConfirmOpen) return
  if (dirty.value) {
    closingConfirmOpen = true
    try {
      const ok = await confirm({
        title: '放弃未保存的图表修改？',
        message: '当前画布有尚未保存的更改，关闭后将丢失本次编辑。',
        confirmText: '放弃并关闭',
        cancelText: '继续编辑',
        danger: true,
      })
      if (!ok) {
        if (fromPopstate && props.open) {
          pushBackHistoryGuard()
        }
        return
      }
    } finally {
      closingConfirmOpen = false
    }
  }
  if (fromPopstate) {
    historyPushed = false
  }
  emit('close')
}

function triggerSaveAndClose() {
  if (!ready.value || saving.value) return
  saving.value = true
  saveTimer = window.setTimeout(() => {
    saving.value = false
    statusText.value = '读取画布超时，请重试'
  }, 10000)
  postToDrawio({ action: 'export', format: 'xml' })
}

function onTitleInput() {
  if (titleInput.value !== (props.initialTitle || '系统架构图')) {
    dirty.value = true
  }
}

function onCloseMobileOverlay(event: Event) {
  if (!props.open) return
  // If a ConfirmDialog (<dialog open>) is already on top, let App.vue cancel that dialog first.
  if (document.querySelector('dialog[open]')) return
  event.preventDefault()
  void handleRequestClose(false)
}

function onPopState() {
  if (ignoringNextPopstate) {
    ignoringNextPopstate = false
    return
  }
  if (!props.open || !historyPushed) return
  historyPushed = false
  void handleRequestClose(true)
}

function onKeydown(event: KeyboardEvent) {
  if (!props.open || event.key !== 'Escape') return
  if (document.querySelector('dialog[open]')) return
  event.preventDefault()
  void handleRequestClose(false)
}

function onWindowMessage(event: MessageEvent) {
  if (!props.open) return
  if (event.origin !== window.location.origin) return
  if (!iframeRef.value || event.source !== iframeRef.value.contentWindow) return
  if (typeof event.data !== 'string' || !event.data.startsWith('{')) return

  let msg: Record<string, unknown>
  try {
    msg = JSON.parse(event.data) as Record<string, unknown>
  } catch {
    return
  }

  const ev = String(msg.event || '')
  if (ev === 'configure') {
    postToDrawio({ action: 'configure', config: buildThemeConfig() })
    return
  }

  if (ev === 'init') {
    statusText.value = '正在加载画布...'
    void resolveInitialXml().then(xml => {
      if (!props.open || event.source !== iframeRef.value?.contentWindow) return
      currentXml = xml
      postToDrawio({
        action: 'load',
        xml,
        autosave: 1,
        title: titleInput.value.trim() || 'draw.io 架构图',
      })
    }).catch(() => {
      if (!props.open || event.source !== iframeRef.value?.contentWindow) return
      failStartup('原图表加载失败，请重试')
    })
    return
  }

  if (ev === 'load') {
    window.clearTimeout(startupTimer)
    ready.value = true
    statusText.value = '离线就绪'
    return
  }

  if (ev === 'autosave') {
    if (typeof msg.xml === 'string' && msg.xml.trim()) {
      currentXml = msg.xml
      dirty.value = true
    }
    return
  }

  if (ev === 'save' && ready.value && !saving.value) {
    void persistDiagram(typeof msg.xml === 'string' ? msg.xml : currentXml, Boolean(msg.exit))
    return
  }

  if (ev === 'export' && saving.value && msg.format === 'xml') {
    void persistDiagram(typeof msg.xml === 'string' ? msg.xml : '', true)
    return
  }

  if (ev === 'exit') {
    void handleRequestClose(false)
  }
}

function attachListeners() {
  if (listenersAttached || typeof window === 'undefined') return
  listenersAttached = true
  window.addEventListener('message', onWindowMessage)
  window.addEventListener('ll:close-mobile-overlay', onCloseMobileOverlay)
  window.addEventListener('popstate', onPopState)
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('resize', syncViewportMetrics)
  window.visualViewport?.addEventListener('resize', syncViewportMetrics)
  window.visualViewport?.addEventListener('scroll', syncViewportMetrics)
}

function detachListeners() {
  if (!listenersAttached || typeof window === 'undefined') return
  listenersAttached = false
  window.removeEventListener('message', onWindowMessage)
  window.removeEventListener('ll:close-mobile-overlay', onCloseMobileOverlay)
  window.removeEventListener('popstate', onPopState)
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('resize', syncViewportMetrics)
  window.visualViewport?.removeEventListener('resize', syncViewportMetrics)
  window.visualViewport?.removeEventListener('scroll', syncViewportMetrics)
}

watch(
  () => props.open,
  isOpen => {
    if (isOpen) {
      titleInput.value = props.initialTitle || '系统架构图'
      startEditor()
      saving.value = false
      dirty.value = false
      ready.value = false
      closingConfirmOpen = false
      currentXml = DEFAULT_EMPTY_XML
      syncViewportMetrics()
      initialUi.value = drawioUiMode.value
      attachListeners()
      pushBackHistoryGuard()
    } else {
      detachListeners()
      releaseIframeAndBuffers()
      popBackHistoryGuard()
      visualViewportHeight.value = null
      keyboardInset.value = 0
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  detachListeners()
  releaseIframeAndBuffers()
  popBackHistoryGuard()
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="drawio-editor-modal"
      :class="{ 'is-compact': isCompactUi, 'is-keyboard-open': keyboardInset > 0 }"
      :style="modalInlineStyle"
      data-drawio-editor-modal="1"
      :data-drawio-ui="drawioUiMode"
      :data-drawio-compact="isCompactUi ? '1' : '0'"
      role="dialog"
      aria-modal="true"
      aria-label="离线 draw.io 图表编辑器"
    >
      <header class="drawio-editor-header">
        <div class="drawio-editor-header-left">
          <span v-if="!isCompactUi" class="drawio-editor-badge">draw.io 离线引擎</span>
          <input
            v-model="titleInput"
            :disabled="saving"
            type="text"
            class="drawio-editor-title-input"
            placeholder="输入图表标题..."
            aria-label="图表标题"
            @input="onTitleInput"
          />
          <span v-if="!isCompactUi" class="drawio-editor-status">{{ statusText }}</span>
        </div>
        <div class="drawio-editor-header-actions">
          <button
            type="button"
            class="btn-primary btn-sm drawio-editor-action-btn"
            data-drawio-modal-save="1"
            :disabled="!ready || saving"
            @click="triggerSaveAndClose"
          >
            {{ saving ? '保存中...' : isCompactUi ? '保存' : '保存并插入' }}
          </button>
          <button
            type="button"
            class="btn-ghost btn-sm drawio-editor-action-btn"
            data-drawio-modal-close="1"
            :disabled="saving"
            @click="handleRequestClose(false)"
          >
            关闭
          </button>
        </div>
      </header>
      <div v-if="startupFailed" class="drawio-editor-error" role="alert">
        <span>{{ statusText }}</span>
        <button type="button" class="btn-primary" @click="startEditor">重试</button>
      </div>
      <div v-else class="drawio-editor-frame-wrap" :inert="saving || !ready">
        <div v-if="!ready" class="drawio-editor-loading" role="status">{{ statusText }}</div>
        <iframe
          ref="iframeRef"
          :src="iframeSrc"
          @load="checkEditorResponse"
          @error="failStartup()"
          class="drawio-editor-iframe"
          title="离线 draw.io 编辑器"
          allow="clipboard-read; clipboard-write"
        />
      </div>
    </div>
  </Teleport>
</template>
