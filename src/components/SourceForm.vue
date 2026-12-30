<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import type { DetectedMediaCandidate, MediaInspectResult, SourceConfig, SourceInput, VideoProbeResult, VideoQualityOption } from '../types/library'
import { probeVideoQualities } from '../lib/importApi'
import { inspectMediaUrl } from '../lib/mediaApi'
import { buildKindSelectOptions, inferKindFromProbe, inferKindFromUrl, isUploadSource, normalizeSourceKind } from '../lib/sourceKinds'
import AppIcon from './AppIcon.vue'
import AppSelect from './AppSelect.vue'

const props = defineProps<{
  source?: SourceConfig
  cloneFrom?: SourceConfig
  lockedImport?: boolean
  importing?: boolean
  save: (input: SourceInput, source?: SourceConfig) => Promise<void>
}>()
const emit = defineEmits<{ close: [] }>()

const seed = props.source ?? props.cloneFrom

// Built-in 9 canonical kinds; legacy 'file' or unrecognized custom kind is preserved when editing.
const kindOptions = computed(() => buildKindSelectOptions(seed?.kind))
const kindTouchedByUser = ref(Boolean(seed))
const form = reactive({
  name: props.cloneFrom ? `${props.cloneFrom.name}（新副本）` : (seed?.name ?? ''),
  homepage: seed?.homepage ?? '',
  description: seed?.description ?? '',
  kind: (seed ? normalizeSourceKind(seed.kind) : 'notes') as SourceConfig['kind'],
  crawlPattern: seed?.crawlPattern ?? '',
  adapter: seed?.adapter ?? 'auto',
  pageConcurrency: seed?.pageConcurrency ?? 4,
  rateLimit: seed?.rateLimit ?? 0,
  timeout: seed?.timeout ?? 25,
  retries: seed?.retries ?? 2,
  proxy: seed?.proxy ?? '',
  importMode: seed?.importMode ?? 'auto',
  browserProfile: seed?.browserProfile ?? '',
  videoQuality: seed?.videoQuality ?? '',
  selectedEpisodes: [...(seed?.selectedEpisodes ?? [])],
  selectedStreamUrl: seed?.selectedStreamUrl ?? '',
  selectedFormatId: seed?.selectedFormatId ?? '',
})

const saving = ref(false)
const error = ref('')
const nameInput = ref<HTMLInputElement>()

// Smart URL / video inspect state
const probing = ref(false)
const probeError = ref('')
const inspectResult = ref<MediaInspectResult | null>(null)
const probeResult = ref<VideoProbeResult | null>(null)
const lastProbedUrl = ref('')
let probeController: AbortController | null = null
let probeSeq = 0
let autoInspectTimer: number | null = null

function abortPendingProbe() {
  if (autoInspectTimer !== null) {
    window.clearTimeout(autoInspectTimer)
    autoInspectTimer = null
  }
  if (probeController) {
    probeController.abort()
    probeController = null
  }
}

const isLikelyVideoUrl = computed(() => {
  const url = form.homepage.trim()
  if (!/^https?:\/\//i.test(url)) return false
  return (
    /bilibili\.com\/video\/(BV[0-9A-Za-z]+|av\d+)/i.test(url) ||
    /(?:youtube\.com|youtu\.be|soundcloud\.com|bandcamp\.com|media\.ccc\.de)/i.test(url) ||
    /\/(?:videos\/watch|w)\//i.test(url) ||
    /\.(mp4|webm|mov|ogg|m4v|m3u8|mpd|mp3|wav|m4a|aac|flac|png|jpe?g|webp|gif|svg)(\?|$)/i.test(url)
  )
})

const distinctStreamCandidates = computed<DetectedMediaCandidate[]>(() => {
  const list = inspectResult.value?.candidates ?? []
  if (list.length <= 1) return []
  const seen = new Set<string>()
  const out: DetectedMediaCandidate[] = []
  for (const cand of list) {
    if (!cand?.url || cand.streamType === 'bilibili' || (cand.streamType === 'ytdlp' && cand.kind === 'video')) continue
    if (cand.streamType === 'newpipe' && cand.kind === 'video') continue
    const key = cand.formatId || cand.url
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cand)
  }
  return out.length > 1 ? out : []
})

function streamSelected(cand: DetectedMediaCandidate) {
  return cand.formatId ? form.selectedFormatId === cand.formatId : form.selectedStreamUrl === cand.url
}

function selectMediaStream(cand: DetectedMediaCandidate) {
  // Platform audio URLs may expire or be shared by multiple formats.
  form.selectedFormatId = cand.formatId || ''
  form.selectedStreamUrl = cand.formatId ? '' : cand.url
  if (form.adapter === 'auto') {
    form.adapter = 'media'
  }
}

function formatStreamUrlHint(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const seg = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '')
    return seg ? `${parsed.hostname} / ${seg}` : parsed.hostname
  } catch {
    return rawUrl.slice(0, 48)
  }
}

const PLATFORM_LABELS: Record<string, string> = {
  bilibili: 'B 站视频',
  youtube: 'YouTube',
  soundcloud: 'SoundCloud',
  bandcamp: 'Bandcamp',
  peertube: 'PeerTube',
  mediaccc: 'media.ccc.de',
  ytdlp: '通用视频',
  hls: 'HLS 视频流',
  dash: 'DASH 视频流',
}

const inspectKindLabel = computed(() => {
  if (inspectResult.value?.protectedMedia) {
    const plat = inspectResult.value?.platform || ''
    return (plat === 'soundcloud' || plat === 'bandcamp') ? '受保护音频' : '受保护视频'
  }
  const kind = inspectResult.value?.kind
  const plat = inspectResult.value?.platform || ''
  if (kind === 'video') return PLATFORM_LABELS[plat] || '在线视频'
  if (kind === 'audio') return PLATFORM_LABELS[plat] ? `${PLATFORM_LABELS[plat]} 音频` : '在线音频'
  if (kind === 'image') return '在线图片'
  if (kind === 'article') return '网页文章'
  return ''
})

const canProbeVideo = computed(() => {
  const url = form.homepage.trim()
  return !props.lockedImport && !props.importing && /^https?:\/\//i.test(url)
})

const selectedQuality = computed<VideoQualityOption | null>(() => {
  const list = probeResult.value?.qualities ?? []
  if (!list.length) return null
  if (form.videoQuality) {
    const found = list.find(q => String(q.qn) === form.videoQuality)
    if (found) return found
  }
  return list.find(q => q.recommended) ?? list[0] ?? null
})

const maxAvailableQuality = computed<VideoQualityOption | null>(() => {
  const list = probeResult.value?.qualities ?? []
  const maxQn = probeResult.value?.maxAvailableQn
  return list.find(q => q.qn === maxQn) ?? list.find(q => q.access === 'available') ?? null
})

const highestLoginQuality = computed<VideoQualityOption | null>(() => {
  const list = probeResult.value?.qualities ?? []
  return list.find(q => q.access === 'login_required') ?? null
})

const probeEpisodes = computed(() => probeResult.value?.episodes ?? [])
const hasMultipleEpisodes = computed(() => probeEpisodes.value.length > 1)
const selectedEpisodeSet = computed(() => new Set(form.selectedEpisodes))
const allEpisodesSelected = computed(
  () => hasMultipleEpisodes.value && form.selectedEpisodes.length === probeEpisodes.value.length,
)

function toggleEpisode(epId: string) {
  const current = new Set(form.selectedEpisodes)
  if (current.has(epId)) current.delete(epId)
  else current.add(epId)
  // Keep selection ordered by episode list order
  form.selectedEpisodes = probeEpisodes.value.filter(ep => current.has(ep.id)).map(ep => ep.id)
}

function selectAllEpisodes() {
  form.selectedEpisodes = probeEpisodes.value.map(ep => ep.id)
}

function selectCurrentEpisodeOnly() {
  const current = probeEpisodes.value.find(ep => ep.isCurrent) ?? probeEpisodes.value[0]
  form.selectedEpisodes = current ? [current.id] : []
}

function clearEpisodeSelection() {
  form.selectedEpisodes = []
}

const emptyEpisodeSelection = computed(
  () => !props.lockedImport && !props.importing && hasMultipleEpisodes.value && form.selectedEpisodes.length === 0,
)

watch(() => form.homepage, (nextUrl) => {
  const trimmed = nextUrl.trim()
  if (!kindTouchedByUser.value && !props.lockedImport && !props.importing) {
    form.kind = inferKindFromUrl(trimmed)
  }
  if (trimmed !== lastProbedUrl.value) {
    probeSeq++
    abortPendingProbe()
    probing.value = false
    inspectResult.value = null
    probeResult.value = null
    probeError.value = ''
    form.selectedEpisodes = []
    form.selectedStreamUrl = ''
    form.selectedFormatId = ''
    form.videoQuality = ''
    if (!props.lockedImport && !props.importing && /^https?:\/\/[^/\s]+/i.test(trimmed)) {
      autoInspectTimer = window.setTimeout(() => {
        autoInspectTimer = null
        void runProbeVideo({ auto: true })
      }, 500)
    }
  }
})

onBeforeUnmount(() => {
  probeSeq++
  abortPendingProbe()
})

async function runProbeVideo(opts: { auto?: boolean } = {}) {
  const url = form.homepage.trim()
  if (!url) return
  const seq = ++probeSeq
  abortPendingProbe()
  const controller = new AbortController()
  probeController = controller
  probing.value = true
  probeError.value = ''
  try {
    let inspected: MediaInspectResult | null = null
    try {
      inspected = await inspectMediaUrl(url, {
        proxy: form.proxy.trim(),
        browserProfile: form.browserProfile.trim(),
        allowBrowserSniff: !opts.auto,
        signal: controller.signal,
      })
    } catch {
      // Fallback to legacy probe-video endpoint if /api/media/inspect is mocked/unavailable
      const legacy = await probeVideoQualities(url, form.proxy.trim(), controller.signal, form.browserProfile.trim())
      if (seq !== probeSeq || controller.signal.aborted) return
      lastProbedUrl.value = url
      if (legacy.supported && legacy.qualities?.length) {
        inspected = {
          url,
          kind: 'video',
          title: legacy.collectionTitle || legacy.title || url,
          platform: legacy.platform || 'html5',
          candidates: [],
          videoProbe: legacy,
          canHostLocally: true,
        }
      } else {
        inspected = {
          url,
          kind: 'article',
          title: url,
          platform: 'web',
          candidates: [],
          videoProbe: null,
          canHostLocally: false,
          reason: '未在该链接中检测到可独立下载的视频流，将按普通网页方式导入。',
        }
      }
    }
    if (seq !== probeSeq || controller.signal.aborted) return
    lastProbedUrl.value = url
    inspectResult.value = inspected
    if (!kindTouchedByUser.value && inspected) {
      form.kind = inferKindFromProbe(url, inspected)
    }

    if (!form.name.trim() && inspected?.title && inspected.title !== url) {
      form.name = inspected.videoProbe?.collectionTitle || inspected.title
    }

    // Auto-select top-ranked stream when multiple distinct streams are found
    const multiStreams = distinctStreamCandidates.value
    if (multiStreams.length > 1) {
      if (!multiStreams.some(streamSelected)) {
        selectMediaStream(multiStreams[0])
      }
      if (form.adapter === 'auto') {
        form.adapter = 'media'
      }
    } else {
      form.selectedStreamUrl = ''
      form.selectedFormatId = ''
    }

    const res = inspected?.videoProbe ?? null
    if (inspected?.kind === 'video' && res && res.supported && res.qualities?.length) {
      probeResult.value = res
      if (!form.videoQuality && res.recommendedQn) {
        form.videoQuality = String(res.recommendedQn)
      }
      if (res.platform !== 'bilibili' && form.adapter === 'auto') {
        form.adapter = 'media'
      }
      if (res.episodes && res.episodes.length > 1) {
        const validIds = new Set(res.episodes.map(ep => ep.id))
        const preserved = form.selectedEpisodes.filter(id => validIds.has(id))
        if (preserved.length) {
          form.selectedEpisodes = preserved
        } else {
          const current = res.episodes.find(ep => ep.isCurrent) ?? res.episodes[0]
          form.selectedEpisodes = current ? [current.id] : []
        }
      } else {
        form.selectedEpisodes = []
      }
    } else {
      probeResult.value = null
      if (inspected?.kind === 'audio' || inspected?.kind === 'image') {
        if (form.adapter === 'auto') form.adapter = 'media'
      }
    }
  } catch (e) {
    if (seq !== probeSeq || controller.signal.aborted) return
    inspectResult.value = null
    probeResult.value = null
    if (!opts.auto) {
      probeError.value = e instanceof Error ? e.message : '识别网址失败'
    }
  } finally {
    if (probeController === controller) {
      probeController = null
    }
    if (seq === probeSeq) {
      probing.value = false
    }
  }
}

function selectQuality(opt: VideoQualityOption) {
  form.videoQuality = String(opt.qn)
  if ((opt.access === 'login_required' || opt.access === 'vip_required') && form.importMode === 'direct') {
    form.importMode = 'auto'
  }
}

function selectLoginUnlockQuality() {
  if (highestLoginQuality.value) {
    selectQuality(highestLoginQuality.value)
  }
}

function formatResolution(opt: VideoQualityOption): string {
  if (opt.width > 0 && opt.height > 0) return `${opt.width}×${opt.height}`
  return opt.shortLabel
}

function focusName() {
  nameInput.value?.focus({ preventScroll: true })
}

defineExpose({ focusName })

async function submit() {
  if (saving.value) return
  if (emptyEpisodeSelection.value) {
    error.value = '请至少选择一集'
    return
  }
  saving.value = true
  error.value = ''
  try {
    const preservedOrigin = props.source
      ? (isUploadSource(props.source) ? 'upload' : (props.source.sourceOrigin ?? ''))
      : ''
    const payload: SourceInput = (props.lockedImport || props.importing) && props.source
      ? {
          name: form.name.trim(),
          kind: form.kind,
          sourceOrigin: preservedOrigin,
          description: form.description.trim(),
          homepage: props.source.homepage ?? '',
          crawlPattern: props.source.crawlPattern ?? '',
          adapter: props.source.adapter ?? 'auto',
          pageConcurrency: props.source.pageConcurrency ?? 4,
          rateLimit: props.source.rateLimit ?? 0,
          timeout: props.source.timeout ?? 25,
          retries: props.source.retries ?? 2,
          proxy: props.source.proxy ?? '',
          importMode: props.source.importMode ?? 'auto',
          browserProfile: props.source.browserProfile ?? '',
          videoQuality: props.source.videoQuality ?? '',
          selectedEpisodes: [...(props.source.selectedEpisodes ?? [])],
          selectedStreamUrl: props.source.selectedStreamUrl ?? '',
          selectedFormatId: props.source.selectedFormatId ?? '',
        }
      : {
          ...form,
          sourceOrigin: preservedOrigin,
          name: form.name.trim(),
          homepage: form.homepage.trim(),
          description: form.description.trim(),
          crawlPattern: form.crawlPattern.trim(),
          adapter: form.adapter.trim() || 'auto',
          proxy: form.proxy.trim(),
          importMode: form.importMode,
          browserProfile: form.browserProfile.trim(),
          videoQuality: form.videoQuality.trim(),
          selectedEpisodes: hasMultipleEpisodes.value ? [...form.selectedEpisodes] : [],
          selectedStreamUrl: form.selectedStreamUrl.trim(),
        }
    await props.save(payload, props.source)
    emit('close')
  } catch (e) {
    error.value = e instanceof Error ? e.message : '保存失败'
  } finally {
    saving.value = false
  }
}
</script>
<template>
  <form class="source-form" @submit.prevent="submit">
    <p v-if="importing" class="source-lock-tip">
      导入中，可修改名称、类型与简介。
    </p>
    <p v-else-if="lockedImport" class="source-lock-tip">
      本地副本仅改基础信息；换源请用「另存为新副本」。
    </p>
    <p v-else-if="cloneFrom" class="source-lock-tip">
      基于「{{ cloneFrom.name }}」创建独立副本，原笔记不变。
    </p>

    <div class="source-form-grid">
      <label>资料源名称<input ref="nameInput" v-model="form.name" required placeholder="例如：动手学深度学习 / 个人笔记本" /></label>
      <label>
        类型
        <AppSelect v-model="form.kind" aria-label="类型" :options="kindOptions" @change="kindTouchedByUser = true" />
      </label>
    </div>

    <div class="source-url-field">
      <label>
        <span>网址<span class="source-url-hint">{{ importing || lockedImport ? '（已锁定）' : '（选填）' }}</span></span>
        <div class="source-url-row">
          <input
            v-model="form.homepage"
            type="url"
            aria-label="在线地址"
            :disabled="importing || lockedImport"
            placeholder="网页、B 站视频或媒体链接（留空为本地自建）"
          />
          <button
            v-if="canProbeVideo"
            type="button"
            class="btn-sm video-probe-btn"
            :class="{ 'is-highlight': isLikelyVideoUrl }"
            :disabled="probing"
            @click="runProbeVideo()"
          >
            <AppIcon name="video" :size="13" />
            <span>{{ probing ? '识别中…' : '智能识别' }}</span>
          </button>
        </div>
      </label>
    </div>

    <div
      v-if="inspectResult && !probeResult && distinctStreamCandidates.length <= 1"
      class="media-inspect-banner"
      :data-kind="inspectResult.kind"
      :data-protected="inspectResult.protectedMedia ? 'true' : undefined"
      role="status"
    >
      <span class="media-inspect-badge">{{ inspectKindLabel }}</span>
      <span class="media-inspect-reason">{{ inspectResult.reason || '已自动识别链接类型' }}</span>
    </div>

    <section
      v-if="distinctStreamCandidates.length > 1"
      class="media-stream-panel"
      data-testid="media-stream-selector"
      aria-label="候选媒体流选择"
    >
      <div class="media-stream-head" role="status">
        <span v-if="inspectKindLabel" class="media-inspect-badge">{{ inspectKindLabel }}</span>
        <span class="media-stream-title">{{ inspectResult?.reason || '检测到多条公开媒体流' }}</span>
      </div>
      <div class="media-stream-list" role="radiogroup" aria-label="选择要导入的媒体流">
        <button
          v-for="(cand, idx) in distinctStreamCandidates"
          :key="cand.formatId || cand.url"
          type="button"
          role="radio"
          class="media-stream-item"
          :class="{ active: streamSelected(cand) }"
          :aria-checked="streamSelected(cand)"
          :data-stream-kind="cand.kind"
          @click="selectMediaStream(cand)"
        >
          <span class="media-stream-kind" :data-kind="cand.kind">
            {{ cand.kind === 'audio' ? '音频' : '视频' }}
          </span>
          <span class="media-stream-body">
            <span class="media-stream-label">{{ cand.label || `媒体流 #${idx + 1}` }}</span>
            <span class="media-stream-url">{{ formatStreamUrlHint(cand.url) }}</span>
          </span>
          <span v-if="cand.sourceHint" class="media-stream-hint">{{ cand.sourceHint }}</span>
        </button>
      </div>
    </section>

    <p v-if="probeError" class="video-probe-note" role="status">{{ probeError }}</p>

    <section v-if="probeResult && probeResult.supported && distinctStreamCandidates.length <= 1" class="video-quality-panel" aria-label="视频画质选择">
      <div class="video-quality-header">
        <div class="video-quality-meta">
          <strong class="video-quality-title">{{ probeResult.title }}</strong>
          <span class="video-quality-sub">
            <template v-if="PLATFORM_LABELS[probeResult.platform]">{{ PLATFORM_LABELS[probeResult.platform] }}</template>
            <template v-else>HTML5 视频</template>
            <template v-if="probeResult.durationText"> · {{ probeResult.durationText }}</template>
            <template v-if="probeResult.author"> · {{ probeResult.author }}</template>
          </span>
        </div>
        <div class="video-quality-badges">
          <span v-if="probeResult.platform === 'bilibili'" class="vq-auth-pill" :data-auth="probeResult.isVip ? 'vip' : (probeResult.loggedIn ? 'logged' : 'anon')">
            {{ probeResult.isVip ? '大会员已登录' : (probeResult.loggedIn ? '已登录' : '未登录') }}
          </span>
          <button
            v-if="highestLoginQuality && !probeResult.loggedIn && selectedQuality?.qn !== highestLoginQuality.qn"
            type="button"
            class="btn-sm vq-unlock-btn"
            @click="selectLoginUnlockQuality"
          >
            登录解锁 {{ highestLoginQuality.shortLabel }}
          </button>
        </div>
      </div>

      <div class="video-quality-grid" role="radiogroup" aria-label="清晰度选项">
        <button
          v-for="opt in probeResult.qualities"
          :key="opt.qn"
          type="button"
          role="radio"
          class="vq-option"
          :class="{ active: selectedQuality?.qn === opt.qn }"
          :data-access="opt.access"
          :aria-checked="selectedQuality?.qn === opt.qn"
          @click="selectQuality(opt)"
        >
          <div class="vq-option-top">
            <span class="vq-label">{{ opt.label }}</span>
            <span v-if="opt.recommended" class="vq-tag is-rec">推荐</span>
          </div>
          <div class="vq-option-meta">
            <span>{{ formatResolution(opt) }}</span>
            <span v-if="opt.fps">{{ opt.fps }}fps</span>
            <span v-if="opt.codec">{{ opt.codec }}</span>
            <span v-if="opt.estimatedSizeText">{{ opt.estimatedSizeText }}</span>
          </div>
          <div class="vq-option-access" :data-access="opt.access">
            <span>{{ opt.accessLabel }}</span>
            <span v-if="!opt.hasAudio" class="vq-no-audio">纯视频轨</span>
          </div>
        </button>
      </div>

      <div
        v-if="selectedQuality && selectedQuality.access !== 'available'"
        class="video-quality-decision"
        role="status"
      >
        <template v-if="selectedQuality.access === 'login_required'">
          需登录解锁 <strong>{{ selectedQuality.label }}</strong>（未登录最高 {{ maxAvailableQuality?.label || '标清' }}），导入时将引导登录。
        </template>
        <template v-else>
          <strong>{{ selectedQuality.label }}</strong> 需大会员，导入时可验证或一键降级为 {{ maxAvailableQuality?.label || '标清' }}。
        </template>
      </div>

      <!-- Multi-Part / Collection Episode Selection -->
      <div
        v-if="hasMultipleEpisodes"
        class="video-episodes-panel"
        data-testid="video-episodes-panel"
        aria-label="分集批量导入选择"
      >
        <div class="video-episodes-head">
          <div class="video-episodes-title-wrap">
            <span class="video-episodes-badge">
              {{ probeResult.isCollection ? '合集' : '多 P' }}
            </span>
            <strong class="video-episodes-title">
              {{ probeResult.collectionTitle || probeResult.title }}
            </strong>
            <span class="video-episodes-count" data-testid="video-episodes-count">
              已选 {{ form.selectedEpisodes.length }} / {{ probeEpisodes.length }} 集
            </span>
          </div>
          <div class="video-episodes-actions">
            <button
              type="button"
              class="btn-sm video-ep-action-btn"
              :class="{ active: allEpisodesSelected }"
              data-testid="episodes-select-all"
              @click="selectAllEpisodes"
            >
              全选
            </button>
            <button
              type="button"
              class="btn-sm video-ep-action-btn"
              data-testid="episodes-select-current"
              @click="selectCurrentEpisodeOnly"
            >
              仅当前集
            </button>
            <button
              type="button"
              class="btn-sm video-ep-action-btn"
              data-testid="episodes-clear"
              @click="clearEpisodeSelection"
            >
              清空选择
            </button>
          </div>
        </div>
        <p v-if="emptyEpisodeSelection" class="video-episodes-error" data-testid="video-episodes-error" role="alert">
          请至少选择一集后再保存导入。
        </p>
        <div class="video-episodes-list" role="group" aria-label="分集列表">
          <label
            v-for="ep in probeEpisodes"
            :key="ep.id"
            class="video-episode-item"
            :class="{ selected: selectedEpisodeSet.has(ep.id) }"
            :data-episode-id="ep.id"
          >
            <input
              type="checkbox"
              class="video-episode-check"
              :checked="selectedEpisodeSet.has(ep.id)"
              @change="toggleEpisode(ep.id)"
            />
            <span class="video-episode-idx">
              {{ probeResult.isMultiPart ? `P${ep.page ?? ep.index}` : `#${ep.index}` }}
            </span>
            <span class="video-episode-name" :title="ep.title">{{ ep.title }}</span>
            <span v-if="ep.isCurrent" class="video-episode-current">当前</span>
            <span v-if="ep.durationText" class="video-episode-dur">{{ ep.durationText }}</span>
          </label>
        </div>
      </div>
    </section>

    <label>简介<textarea v-model="form.description" rows="2" placeholder="简短描述这份资料的内容…" /></label>

    <details v-if="form.homepage && !lockedImport && !importing">
      <summary style="font-size: 13px; color: var(--muted); padding: 4px 0">抓取高级设置</summary>
      <div class="source-form-grid" style="margin-top: 8px">
        <label>路径规则<input v-model="form.crawlPattern" placeholder="如 docs/**" /></label>
        <label>适配器<input v-model="form.adapter" list="adapters" /></label>
        <datalist id="adapters"><option value="auto" /><option value="generic" /><option value="mkdocs" /><option value="csdn" /></datalist>
        <label v-if="form.importMode !== 'browser'">直接请求并发数<input v-model.number="form.pageConcurrency" type="number" required min="1" max="16" /></label>
        <label>请求间隔（秒）<input v-model.number="form.rateLimit" type="number" required min="0" max="60" step="0.1" /></label>
        <label>超时（秒）<input v-model.number="form.timeout" type="number" required min="3" max="300" /></label>
        <label>失败重试<input v-model.number="form.retries" type="number" required min="0" max="10" /></label>
        <label>导入方式
          <AppSelect v-model="form.importMode" aria-label="导入方式" :options="[
            { value: 'auto', label: '自动（失败时使用浏览器）' },
            { value: 'direct', label: '直接请求' },
            { value: 'browser', label: '浏览器会话' },
          ]" />
        </label>
      </div>
      <label style="margin-top: 8px">代理<input v-model="form.proxy" placeholder="可选，如 http://127.0.0.1:7890" /></label>
      <label v-if="form.importMode !== 'direct'" style="margin-top: 8px">
        浏览器会话目录（可选）
        <input v-model="form.browserProfile" placeholder="留空则按资料源自动创建" />
        <small>首次需要登录时，请在弹出的导入浏览器中完成验证。后续导入会复用该会话。</small>
      </label>
    </details>

    <p v-if="error" role="alert">{{ error }}</p>
    <div class="manage-actions" style="justify-content: flex-end">
      <button type="button" class="btn-ghost" :disabled="saving" @click="emit('close')">取消</button>
      <button type="submit" class="btn-primary" :disabled="saving || emptyEpisodeSelection">
        {{ cloneFrom ? '创建新副本' : '保存资料源' }}
      </button>
    </div>
  </form>
</template>
