<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { HostedMediaAsset, MediaInspectResult } from '../types/library'
import {
  fetchNoteMediaByUrl,
  fetchSourceMediaByUrl,
  inspectMediaUrl,
  uploadSourceMediaFile,
} from '../lib/mediaApi'
import { uploadMedia } from '../lib/noteStorage'
import { useToast } from '../composables/useToast'
import AppIcon from './AppIcon.vue'

const props = withDefaults(
  defineProps<{
    mode: 'source' | 'note'
    sourceId?: string
    disabled?: boolean
  }>(),
  {
    sourceId: 'd2l-zh',
    disabled: false,
  },
)

const emit = defineEmits<{
  insert: [asset: HostedMediaAsset]
  'insert-drawio': []
  close: []
}>()

const { showToast } = useToast()

const imageInputRef = ref<HTMLInputElement>()
const videoInputRef = ref<HTMLInputElement>()
const audioInputRef = ref<HTMLInputElement>()

const urlInput = ref('')
const hostLocally = ref(true)
const busy = ref(false)
const inspecting = ref(false)
const inspectResult = ref<MediaInspectResult | null>(null)
const inspectError = ref('')

let inspectTimer: number | null = null
let inspectController: AbortController | null = null
let inspectSeq = 0

const detectedKind = computed<'image' | 'audio' | 'video' | null>(() => {
  const k = inspectResult.value?.kind
  if (k === 'image' || k === 'audio' || k === 'video') return k
  const raw = urlInput.value.trim().toLowerCase().split('?')[0].split('#')[0]
  if (/\.(png|jpe?g|gif|webp|svg|avif)$/.test(raw)) return 'image'
  if (/\.(mp3|wav|ogg|m4a|aac|flac)$/.test(raw)) return 'audio'
  if (/\.(mp4|webm|mov|m4v|ogv|m3u8)$/.test(raw)) return 'video'
  return null
})

const detectedLabel = computed(() => {
  if (inspectResult.value?.protectedMedia) return '受保护视频'
  if (detectedKind.value === 'image') return '图片'
  if (detectedKind.value === 'video') return '视频'
  if (detectedKind.value === 'audio') return '音频'
  if (inspectResult.value?.kind === 'article') return '网页（未发现媒体）'
  return ''
})

function abortInspect() {
  if (inspectTimer !== null) {
    window.clearTimeout(inspectTimer)
    inspectTimer = null
  }
  if (inspectController) {
    inspectController.abort()
    inspectController = null
  }
}

watch(urlInput, (next) => {
  const trimmed = next.trim()
  inspectSeq++
  abortInspect()
  inspecting.value = false
  inspectResult.value = null
  inspectError.value = ''
  if (/^https?:\/\/[^/\s]+/i.test(trimmed)) {
    inspectTimer = window.setTimeout(() => {
      inspectTimer = null
      void runInspect(true)
    }, 450)
  }
})

onBeforeUnmount(() => {
  inspectSeq++
  abortInspect()
})

async function runInspect(auto = false) {
  const url = urlInput.value.trim()
  if (!/^https?:\/\//i.test(url)) return
  const seq = ++inspectSeq
  abortInspect()
  const controller = new AbortController()
  inspectController = controller
  inspecting.value = true
  inspectError.value = ''
  try {
    const res = await inspectMediaUrl(url, {
      allowBrowserSniff: !auto,
      signal: controller.signal,
    })
    if (seq !== inspectSeq || controller.signal.aborted) return
    inspectResult.value = res
    if (res.protectedMedia) {
      inspectError.value = res.reason || '该视频受站点保护，暂无法离线保存'
    } else if (!auto && res.kind === 'article') {
      inspectError.value = '该网址为普通网页，未探测到可直接插入的图/音/视频流'
    }
  } catch (err) {
    if (seq !== inspectSeq || controller.signal.aborted) return
    if (!auto) {
      inspectError.value = err instanceof Error ? err.message : '识别网址失败'
    }
  } finally {
    if (inspectController === controller) inspectController = null
    if (seq === inspectSeq) inspecting.value = false
  }
}

function triggerFile(kind: 'image' | 'video' | 'audio') {
  if (kind === 'image') imageInputRef.value?.click()
  else if (kind === 'video') videoInputRef.value?.click()
  else audioInputRef.value?.click()
}

function guessKindFromFile(file: File): 'image' | 'audio' | 'video' {
  const mime = (file.type || '').toLowerCase()
  if (mime.startsWith('video/') || /\.(mp4|webm|mov|m4v)$/i.test(file.name)) return 'video'
  if (mime.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|aac|flac)$/i.test(file.name)) return 'audio'
  return 'image'
}

async function onFileSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (!files.length) return
  busy.value = true
  try {
    for (const file of files) {
      if (props.mode === 'source') {
        const asset = await uploadSourceMediaFile(props.sourceId, file)
        emit('insert', asset)
      } else {
        const url = await uploadMedia(file, file.name)
        if (!url) throw new Error('媒体上传失败，请重试')
        emit('insert', {
          url,
          name: file.name || '媒体',
          mime: file.type || '',
          kind: guessKindFromFile(file),
        })
      }
    }
    emit('close')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '上传失败', 'error')
  } finally {
    busy.value = false
  }
}

async function submitUrl() {
  const url = urlInput.value.trim()
  if (!url || busy.value) return
  if (!/^(https?:\/\/|\/content\/)/i.test(url)) {
    showToast('请输入以 http://、https:// 或 /content/ 开头的网址', 'error')
    return
  }

  // Already a local /content/ URL -> insert directly without re-fetching
  if (url.startsWith('/content/')) {
    const kind = detectedKind.value ?? 'video'
    const name = decodeURIComponent(url.split('/').pop()?.split('?')[0] || '本地媒体')
    emit('insert', { url, name, mime: '', kind })
    urlInput.value = ''
    emit('close')
    return
  }

  busy.value = true
  inspectError.value = ''
  try {
    if (hostLocally.value) {
      const asset = props.mode === 'source'
        ? await fetchSourceMediaByUrl(props.sourceId, url)
        : await fetchNoteMediaByUrl(url)
      emit('insert', asset)
      showToast(`已抓取${asset.kind === 'image' ? '图片' : asset.kind === 'video' ? '视频' : '音频'}到本地并插入`, 'success')
      urlInput.value = ''
      emit('close')
      return
    }

    // External link only mode: auto-inspect if not yet inspected
    let inspected = inspectResult.value
    if (!inspected && !detectedKind.value) {
      try {
        inspected = await inspectMediaUrl(url, { allowBrowserSniff: true })
        inspectResult.value = inspected
      } catch {
        inspected = null
      }
    }
    const cand = inspected?.candidates?.[0]
    const kind: 'image' | 'audio' | 'video' =
      (cand?.kind) ||
      (inspected?.kind === 'image' || inspected?.kind === 'audio' || inspected?.kind === 'video' ? inspected.kind : null) ||
      detectedKind.value ||
      'video'
    const finalSrc = cand?.url || url
    const name = inspected?.title || decodeURIComponent(finalSrc.split('/').pop()?.split('?')[0] || '外链媒体')
    emit('insert', {
      url: finalSrc,
      name,
      mime: cand?.mime || inspected?.mime || '',
      kind,
      originalUrl: url,
      posterUrl: kind === 'video' && inspected?.videoProbe?.poster ? inspected.videoProbe.poster : undefined,
    })
    urlInput.value = ''
    emit('close')
  } catch (err) {
    const msg = err instanceof Error ? err.message : '抓取媒体失败'
    inspectError.value = msg
    showToast(msg, 'error')
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <div class="toolbar-popover toolbar-media-popover media-insert-popover" role="dialog" aria-label="插入媒体">
    <div class="media-upload-grid">
      <button type="button" class="media-menu-btn" :disabled="busy || disabled" @click="triggerFile('image')">
        <AppIcon name="image" :size="14" />
        <span>本地图片</span>
      </button>
      <button type="button" class="media-menu-btn" :disabled="busy || disabled" @click="triggerFile('video')">
        <AppIcon name="video" :size="14" />
        <span>本地视频</span>
      </button>
      <button type="button" class="media-menu-btn" :disabled="busy || disabled" @click="triggerFile('audio')">
        <AppIcon name="music" :size="14" />
        <span>本地音频</span>
      </button>
      <button
        v-if="mode === 'source'"
        type="button"
        class="media-menu-btn"
        data-insert-drawio-btn="1"
        :disabled="busy || disabled"
        @click="emit('insert-drawio'); emit('close')"
      >
        <AppIcon name="edit" :size="14" />
        <span>架构图 (draw.io)</span>
      </button>
    </div>

    <div class="media-url-section">
      <div class="media-url-head">
        <span class="media-url-title">通过网址插入（自动识别图 / 音 / 视频）</span>
        <span v-if="inspecting" class="media-detect-pill is-loading">识别中…</span>
        <span v-else-if="detectedLabel" class="media-detect-pill" :data-kind="detectedKind || 'unknown'">
          {{ detectedLabel }}
        </span>
      </div>

      <div class="media-url-row">
        <input
          v-model="urlInput"
          type="url"
          class="toolbar-popover-input"
          aria-label="媒体网址"
          placeholder="粘贴图片、视频、音频或含视频页面 URL…"
          :disabled="busy || disabled"
          @keydown.enter.prevent="submitUrl"
        />
        <button
          type="button"
          class="btn-primary btn-sm media-url-submit"
          :disabled="busy || disabled || !urlInput.trim()"
          @click="submitUrl"
        >
          {{ busy ? '处理中…' : '插入' }}
        </button>
      </div>

      <label class="media-host-toggle">
        <input v-model="hostLocally" type="checkbox" :disabled="busy || disabled" />
        <span>抓取到本地离线托管（推荐，防外链失效）</span>
      </label>

      <p v-if="inspectError" class="media-inspect-error" role="alert">{{ inspectError }}</p>
    </div>

    <input
      ref="imageInputRef"
      type="file"
      accept=".png,.jpg,.jpeg,.gif,.webp,.svg,image/*"
      multiple
      hidden
      @change="onFileSelected"
    />
    <input
      ref="videoInputRef"
      type="file"
      accept=".mp4,.webm,.mov,video/*"
      hidden
      @change="onFileSelected"
    />
    <input
      ref="audioInputRef"
      type="file"
      accept=".mp3,.wav,.ogg,.m4a,audio/*"
      hidden
      @change="onFileSelected"
    />
  </div>
</template>
