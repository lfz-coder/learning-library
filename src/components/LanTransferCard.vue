<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import type { SourceConfig } from '../types/library'
import {
  cancelLanDictionarySync,
  clearSavedLanUrl,
  listLanDesktopSources,
  loadSavedLanUrl,
  normalizeLanBaseUrl,
  normalizePairCode,
  pingLanDesktop,
  pullSourceFromLanDesktop,
  pushSourceToLanDesktop,
  runFullLanSync,
  saveLanUrl,
  scanLanMissingMedia,
  syncDictionaryFromLanDesktop,
  syncMissingLanMedia,
  type LanDesktopSource,
  type LanMediaDeltaScanResult,
  type LanPingInfo,
} from '../lib/lanTransfer'
import { getLocalBackend } from '../lib/backend'
import { clearDictionaryLookupCache } from '../lib/dictionary'
import { useConfirm } from '../composables/useConfirm'
import { useToast } from '../composables/useToast'
import { playUiSound } from '../lib/uiSound'
import AppIcon from './AppIcon.vue'
import AppSelect, { type SelectOption } from './AppSelect.vue'

const props = defineProps<{
  sources?: SourceConfig[]
}>()

const emit = defineEmits<{
  synced: []
  'dictionary-updated': []
  'connection-change': [payload: { connected: boolean; baseUrl: string; pairCode: string }]
}>()

const { showToast } = useToast()
const { confirm } = useConfirm()

const urlInput = ref(loadSavedLanUrl())
const pairCodeInput = ref('')
const connecting = ref(false)
const connected = ref(false)
const connectedBaseUrl = ref('')
const connectedPairCode = ref('')
const pingInfo = ref<LanPingInfo | null>(null)
const desktopSources = ref<LanDesktopSource[]>([])
const loadingSources = ref(false)

const busyAction = ref('')
const progressPercent = ref(0)
const progressLabel = ref('')
const feedbackText = ref('')
const feedbackTone = ref<'success' | 'error' | ''>('')
const selectedMobileSourceId = ref('')
const scanningMedia = ref(false)
const mediaDeltaScan = ref<LanMediaDeltaScanResult | null>(null)
const fullSyncMode = ref<'merge' | 'replace'>('merge')
let mediaAbortController: AbortController | null = null
let fullSyncAbortController: AbortController | null = null

const supportsHotSnapshot = computed(() =>
  Boolean(pingInfo.value?.supportsHotSnapshot ?? pingInfo.value?.capabilities?.supportsHotSnapshot),
)
const supportsSingleSourceMeta = computed(() =>
  Boolean(pingInfo.value?.supportsSingleSourceMeta ?? pingInfo.value?.capabilities?.supportsSingleSourceMeta),
)

const mobileSources = computed(() => (props.sources || []).filter(s => !s.archivedAt))
const mobileSourceOptions = computed<Array<SelectOption<string>>>(() =>
  mobileSources.value.map(s => ({ value: s.id, label: s.name })),
)

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function setFeedback(text: string, tone: 'success' | 'error' | '') {
  feedbackText.value = text
  feedbackTone.value = tone
}

async function handleConnect() {
  if (connecting.value) return
  setFeedback('', '')
  connecting.value = true
  try {
    const cleanUrl = normalizeLanBaseUrl(urlInput.value)
    const cleanCode = normalizePairCode(pairCodeInput.value)
    const info = await pingLanDesktop(cleanUrl, cleanCode)
    saveLanUrl(cleanUrl)
    urlInput.value = cleanUrl
    connectedBaseUrl.value = cleanUrl
    connectedPairCode.value = cleanCode
    pingInfo.value = info
    connected.value = true
    emit('connection-change', { connected: true, baseUrl: cleanUrl, pairCode: cleanCode })
    await refreshDesktopSources()
    if (!selectedMobileSourceId.value && mobileSources.value.length) {
      selectedMobileSourceId.value = mobileSources.value[0].id
    }
    setFeedback(`已连接电脑 ${info.host || cleanUrl}`, 'success')
    showToast('已连接到电脑局域网快传', 'success')
  } catch (err) {
    connected.value = false
    pingInfo.value = null
    desktopSources.value = []
    emit('connection-change', { connected: false, baseUrl: '', pairCode: '' })
    const msg = err instanceof Error ? err.message : '连接电脑失败，请确认同一 Wi-Fi 与配对码'
    setFeedback(msg, 'error')
    showToast(msg, 'error')
  } finally {
    connecting.value = false
  }
}

function handleDisconnect(clearAddress = false) {
  if (mediaAbortController) {
    mediaAbortController.abort()
    mediaAbortController = null
  }
  if (fullSyncAbortController) {
    fullSyncAbortController.abort()
    fullSyncAbortController = null
  }
  connected.value = false
  connectedBaseUrl.value = ''
  connectedPairCode.value = ''
  pairCodeInput.value = ''
  pingInfo.value = null
  desktopSources.value = []
  mediaDeltaScan.value = null
  if (clearAddress) {
    urlInput.value = ''
    clearSavedLanUrl()
  }
  emit('connection-change', { connected: false, baseUrl: '', pairCode: '' })
  setFeedback(clearAddress ? '已断开并清除保存的局域网地址' : '已断开与电脑的局域网连接', '')
}

async function refreshDesktopSources() {
  if (!connected.value || loadingSources.value) return
  loadingSources.value = true
  try {
    desktopSources.value = await listLanDesktopSources(connectedBaseUrl.value, connectedPairCode.value)
  } catch (err) {
    const msg = err instanceof Error ? err.message : '刷新电脑资料列表失败'
    setFeedback(msg, 'error')
  } finally {
    loadingSources.value = false
  }
}

async function handleFullSync() {
  if (busyAction.value || !connected.value) return
  if (fullSyncMode.value === 'replace') {
    const ok = await confirm({
      title: '以电脑为准完全覆盖',
      message: '将先为手机本地数据自动生成保护快照，再完整同步电脑全部资料、笔记、学习计划与媒体文件。确定继续吗？',
      confirmText: '开始覆盖同步',
    })
    if (!ok) return
  }

  fullSyncAbortController = new AbortController()
  busyAction.value = 'full-sync'
  progressPercent.value = 3
  progressLabel.value = '1/3 正在拉取电脑热数据快照…'
  setFeedback('', '')
  try {
    const res = await runFullLanSync(connectedBaseUrl.value, connectedPairCode.value, {
      mode: fullSyncMode.value,
      signal: fullSyncAbortController.signal,
      onProgress: ev => {
        progressPercent.value = ev.percent
        progressLabel.value = ev.label
      },
    })
    emit('synced')
    if (res.cancelled) {
      setFeedback(
        `已暂停完整同步（热数据已恢复，已补全 ${res.media.downloadedFiles} 个媒体，再次点击可断点续传）`,
        '',
      )
      showToast('已暂停完整同步，下次可继续补全', 'info')
    } else if (res.media.failedFiles.length > 0) {
      const first = res.media.failedFiles[0]
      const name = first.relPath.split('/').pop() || first.relPath
      setFeedback(
        `热数据与索引已同步，媒体新增 ${res.media.downloadedFiles} 个，${res.media.failedFiles.length} 个失败（${name}：${first.error}）`,
        'error',
      )
      showToast(`部分媒体同步失败（${res.media.failedFiles.length} 个）`, 'error')
    } else {
      const mediaNote = res.media.downloadedFiles > 0
        ? `补全 ${res.media.downloadedFiles} 个媒体（${formatBytes(res.media.downloadedBytes)}）`
        : `媒体已齐全（${res.media.skippedFiles} 项）`
      setFeedback(
        `一键完整同步完成：${res.reindexedSources.length} 个资料源已重建搜索，${mediaNote}`,
        'success',
      )
      showToast('一键完整同步完成', 'success')
      playUiSound('chime')
    }
    if (connected.value) {
      mediaDeltaScan.value = await scanLanMissingMedia(connectedBaseUrl.value, connectedPairCode.value).catch(() => null)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '一键完整同步失败'
    if (!/取消/.test(msg)) {
      setFeedback(msg, 'error')
      showToast(msg, 'error')
    }
  } finally {
    fullSyncAbortController = null
    busyAction.value = ''
    progressPercent.value = 0
    progressLabel.value = ''
  }
}

function handleCancelFullSync() {
  if (fullSyncAbortController) {
    fullSyncAbortController.abort()
  }
}

async function handlePullSource(src: LanDesktopSource) {
  if (busyAction.value || !connected.value) return
  busyAction.value = `pull:${src.id}`
  progressPercent.value = 5
  progressLabel.value = `正在从电脑拉取「${src.name}」…`
  setFeedback('', '')
  try {
    const summary = await pullSourceFromLanDesktop(
      connectedBaseUrl.value,
      connectedPairCode.value,
      src.id,
      src.name,
      ev => {
        progressPercent.value = ev.percent
        progressLabel.value =
          ev.phase === 'importing'
            ? `正在落盘并建立检索索引「${src.name}」…`
            : `正在流式拉取「${src.name}」 ${ev.percent}%`
      },
      {
        estimatedBytes: src.estimatedBytes,
        supportsSingleSourceMeta: supportsSingleSourceMeta.value,
      },
    )
    emit('synced')
    setFeedback(
      `已同步「${summary.sourceName}」到手机（${summary.pagesImported} 章节、${summary.assetsImported} 媒体资源）`,
      'success',
    )
    showToast(summary.duplicate ? '相同版本已接收，保留本地更改' : `已拉取「${summary.sourceName}」`, 'success')
    playUiSound('chime')
  } catch (err) {
    const msg = err instanceof Error ? err.message : '拉取资料失败'
    setFeedback(msg, 'error')
    showToast(msg, 'error')
  } finally {
    busyAction.value = ''
    progressPercent.value = 0
    progressLabel.value = ''
  }
}

async function handlePushSource() {
  if (busyAction.value || !connected.value) return
  const targetId = selectedMobileSourceId.value || mobileSources.value[0]?.id
  if (!targetId) {
    setFeedback('手机本地暂无可上传的资料源', 'error')
    return
  }
  const sourceObj = mobileSources.value.find(s => s.id === targetId)
  const label = sourceObj?.name || targetId
  busyAction.value = `push:${targetId}`
  progressPercent.value = 10
  progressLabel.value = `正在打包并上传「${label}」到电脑…`
  setFeedback('', '')
  try {
    const summary = await pushSourceToLanDesktop(
      connectedBaseUrl.value,
      connectedPairCode.value,
      targetId,
      ev => {
        progressPercent.value = ev.percent
        progressLabel.value = `正在上传「${label}」 ${ev.percent}%`
      },
    )
    await refreshDesktopSources()
    setFeedback(
      `已上传「${summary.sourceName}」到电脑（${summary.pagesImported} 章节、${summary.assetsImported} 资源）`,
      'success',
    )
    showToast(summary.duplicate ? '电脑已接收相同版本，保留本地更改' : `已上传「${summary.sourceName}」到电脑`, 'success')
    playUiSound('chime')
  } catch (err) {
    const msg = err instanceof Error ? err.message : '上传资料到电脑失败'
    setFeedback(msg, 'error')
    showToast(msg, 'error')
  } finally {
    busyAction.value = ''
    progressPercent.value = 0
    progressLabel.value = ''
  }
}

async function handleSyncDictionary() {
  if (busyAction.value || !connected.value) return
  busyAction.value = 'dict'
  progressPercent.value = 3
  progressLabel.value = '正在从电脑流式同步离线词典 (ecdict.db)…'
  setFeedback('', '')
  try {
    const status = await syncDictionaryFromLanDesktop(
      connectedBaseUrl.value,
      connectedPairCode.value,
      ev => {
        progressPercent.value = ev.percent
        progressLabel.value = `正在流式同步离线词典 ${ev.percent}%（${formatBytes(ev.loadedBytes)} / ${formatBytes(ev.totalBytes)}）`
      },
    )
    clearDictionaryLookupCache()
    emit('dictionary-updated')
    setFeedback(
      `离线词典同步并挂载完成：${status.entries.toLocaleString()} 条词条（${formatBytes(status.sizeBytes)}）`,
      'success',
    )
    showToast('离线词典同步成功', 'success')
    playUiSound('chime')
  } catch (err) {
    const msg = err instanceof Error ? err.message : '同步离线词典失败'
    if (!/取消/.test(msg)) {
      setFeedback(msg, 'error')
      showToast(msg, 'error')
    }
  } finally {
    busyAction.value = ''
    progressPercent.value = 0
    progressLabel.value = ''
  }
}

async function handleCancelDict() {
  await cancelLanDictionarySync()
}

async function handleScanMissingMedia(verifySha256 = false) {
  if (scanningMedia.value || busyAction.value || !connected.value) return
  scanningMedia.value = true
  setFeedback('', '')
  try {
    const scan = await scanLanMissingMedia(connectedBaseUrl.value, connectedPairCode.value, {
      verifySha256,
    })
    mediaDeltaScan.value = scan
    if (scan.missingFiles.length === 0) {
      setFeedback(
        verifySha256
          ? `深度校验通过：全部 ${scan.skippedFiles} 个媒体文件均完整无损`
          : `全部 ${scan.skippedFiles} 个媒体文件已齐全，无需补全`,
        'success',
      )
    } else {
      setFeedback(
        verifySha256
          ? `深度校验发现 ${scan.missingFiles.length} 个缺失或损坏媒体（${formatBytes(scan.missingBytes)}），可一键重新补全`
          : `检测到 ${scan.missingFiles.length} 个缺失媒体（${formatBytes(scan.missingBytes)}），已有 ${scan.skippedFiles} 个将自动跳过`,
        '',
      )
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '扫描缺失媒体失败'
    setFeedback(msg, 'error')
    showToast(msg, 'error')
  } finally {
    scanningMedia.value = false
  }
}

async function handleSyncMissingMedia() {
  if (busyAction.value || !connected.value) return
  if (!mediaDeltaScan.value) {
    await handleScanMissingMedia(false)
  }
  const scan = mediaDeltaScan.value
  if (!scan || scan.missingFiles.length === 0) return

  mediaAbortController = new AbortController()
  busyAction.value = 'media-delta'
  progressPercent.value = 3
  progressLabel.value = `准备补全 ${scan.missingFiles.length} 个媒体文件…`
  setFeedback('', '')
  try {
    const res = await syncMissingLanMedia(connectedBaseUrl.value, connectedPairCode.value, {
      files: scan.missingFiles,
      signal: mediaAbortController.signal,
      onProgress: ev => {
        progressPercent.value = ev.percent
        const name = ev.currentFile.split('/').pop() || ev.currentFile
        progressLabel.value = `补全媒体 ${ev.completedFiles}/${ev.totalFiles}（${ev.percent}%）· ${name}`
      },
    })
    if (res.downloadedFiles > 0) {
      progressLabel.value = '正在重建全文检索索引…'
      const affectedIds = Array.from(
        new Set(
          scan.missingFiles
            .map(f => f.relPath.split('/')[0])
            .filter(id => Boolean(id) && id !== '_media'),
        ),
      )
      if (affectedIds.length) {
        const router = await getLocalBackend()
        await router.reindexSources(affectedIds).catch(() => {})
      }
      emit('synced')
    }
    if (res.cancelled) {
      setFeedback(
        `已取消补全（已下载 ${res.downloadedFiles} 个，再次点击将自动跳过已存在文件继续）`,
        '',
      )
      showToast('已暂停媒体补全，下次可断点续传', 'info')
    } else if (res.failedFiles.length > 0) {
      const first = res.failedFiles[0]
      const firstName = first.relPath.split('/').pop() || first.relPath
      const detail = `${firstName}：${first.error}`
      setFeedback(
        `已补全 ${res.downloadedFiles} 个媒体（${formatBytes(res.downloadedBytes)}），${res.failedFiles.length} 个失败（${detail}）`,
        'error',
      )
      showToast(`部分媒体补全失败（${res.failedFiles.length} 个）`, 'error')
    } else {
      setFeedback(
        `媒体补全完成：新增 ${res.downloadedFiles} 个（${formatBytes(res.downloadedBytes)}），跳过已有 ${scan.skippedFiles + res.skippedFiles} 个`,
        'success',
      )
      showToast(`已补全 ${res.downloadedFiles} 个媒体文件`, 'success')
      playUiSound('chime')
    }
    // Re-scan to refresh remaining delta state
    if (connected.value) {
      progressLabel.value = '正在更新媒体清单…'
      mediaDeltaScan.value = await scanLanMissingMedia(connectedBaseUrl.value, connectedPairCode.value).catch(() => null)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '补全媒体失败'
    setFeedback(msg, 'error')
    showToast(msg, 'error')
  } finally {
    mediaAbortController = null
    busyAction.value = ''
    progressPercent.value = 0
    progressLabel.value = ''
  }
}

function handleCancelMediaDelta() {
  if (mediaAbortController) {
    mediaAbortController.abort()
  }
}

onBeforeUnmount(() => {
  if (busyAction.value === 'dict') {
    void cancelLanDictionarySync()
  }
  if (mediaAbortController) {
    mediaAbortController.abort()
    mediaAbortController = null
  }
  if (fullSyncAbortController) {
    fullSyncAbortController.abort()
    fullSyncAbortController = null
  }
})
</script>

<template>
  <div class="storage-card lan-transfer-card" data-testid="mobile-lan-transfer-card">
    <div class="storage-card-header">
      <span class="storage-card-title">局域网快传</span>
      <span class="storage-mode-pill" :data-mode="connected ? 'directory' : 'browser'">
        {{ connected ? `已连 ${pingInfo?.host || '电脑'}` : '未连接' }}
      </span>
    </div>

    <div class="lan-connect-form">
      <div class="lan-connect-inputs">
        <input
          v-model="urlInput"
          type="url"
          class="storage-export-input"
          aria-label="电脑局域网地址"
          placeholder="http://192.168.x.x:8788"
          :disabled="connecting || Boolean(busyAction)"
          data-testid="lan-url-input"
        />
        <input
          v-model="pairCodeInput"
          type="text"
          inputmode="numeric"
          maxlength="6"
          class="storage-export-input lan-code-input"
          aria-label="6 位配对码"
          placeholder="6 位配对码"
          :disabled="connecting || Boolean(busyAction)"
          data-testid="lan-code-input"
          @keydown.enter.prevent="handleConnect"
        />
      </div>
      <div class="lan-connect-actions">
        <button
          type="button"
          class="btn-primary btn-sm"
          :disabled="connecting || Boolean(busyAction)"
          data-testid="lan-connect-btn"
          @click="handleConnect"
        >
          {{ connecting ? '连接中…' : (connected ? '重连' : '连接电脑') }}
        </button>
        <button
          v-if="connected || urlInput"
          type="button"
          class="btn-sm"
          :disabled="connecting || Boolean(busyAction)"
          data-testid="lan-disconnect-btn"
          @click="handleDisconnect(true)"
        >
          断开
        </button>
      </div>
    </div>

    <!-- Active transfer progress -->
    <div v-if="busyAction" class="lan-progress-box">
      <div class="lan-progress-top">
        <span>{{ progressLabel }}</span>
        <button
          v-if="busyAction === 'dict'"
          type="button"
          class="btn-sm"
          @click="handleCancelDict"
        >
          取消
        </button>
        <button
          v-else-if="busyAction === 'media-delta'"
          type="button"
          class="btn-sm"
          data-testid="lan-cancel-media-btn"
          @click="handleCancelMediaDelta"
        >
          取消
        </button>
        <button
          v-else-if="busyAction === 'full-sync'"
          type="button"
          class="btn-sm"
          data-testid="lan-cancel-full-sync-btn"
          @click="handleCancelFullSync"
        >
          取消
        </button>
      </div>
      <div class="progress-track">
        <div class="progress-bar-inner animated" :style="{ width: Math.max(4, progressPercent) + '%' }" />
      </div>
    </div>

    <!-- Connected panel -->
    <template v-if="connected">
      <!-- One-click full sync (recommended) -->
      <div v-if="supportsHotSnapshot" class="lan-subpanel lan-full-sync-panel" data-testid="lan-full-sync-panel">
        <div class="lan-subpanel-head">
          <strong>一键完整同步（推荐）</strong>
          <span class="storage-size">热数据 + 媒体 + 搜索</span>
        </div>
        <div class="lan-connect-actions">
          <button
            type="button"
            class="btn-sm"
            :class="{ 'btn-primary': fullSyncMode === 'merge' }"
            :disabled="Boolean(busyAction)"
            data-testid="lan-full-sync-mode-merge"
            @click="fullSyncMode = 'merge'"
          >
            合并同步
          </button>
          <button
            type="button"
            class="btn-sm"
            :class="{ 'btn-primary': fullSyncMode === 'replace' }"
            :disabled="Boolean(busyAction)"
            data-testid="lan-full-sync-mode-replace"
            @click="fullSyncMode = 'replace'"
          >
            完全覆盖
          </button>
          <button
            type="button"
            class="btn-sm btn-primary"
            :disabled="Boolean(busyAction)"
            data-testid="lan-full-sync-btn"
            @click="handleFullSync"
          >
            <AppIcon name="download" :size="13" />
            <span>{{ busyAction === 'full-sync' ? '同步中…' : '开始完整同步' }}</span>
          </button>
        </div>
      </div>

      <!-- Incremental large media delta sync -->
      <div class="lan-subpanel" data-testid="lan-media-delta-panel">
        <div class="lan-subpanel-head">
          <strong>大媒体增量补全</strong>
          <span v-if="mediaDeltaScan" class="storage-size">
            {{
              mediaDeltaScan.missingFiles.length > 0
                ? `缺 ${mediaDeltaScan.missingFiles.length} 项 · ${formatBytes(mediaDeltaScan.missingBytes)}`
                : `已齐全（${mediaDeltaScan.skippedFiles} 项）`
            }}
          </span>
        </div>
        <p v-if="mediaDeltaScan && mediaDeltaScan.missingFiles.length > 0" class="storage-readonly-note">
          检测到 {{ mediaDeltaScan.missingFiles.length }} 个缺失媒体（{{ formatBytes(mediaDeltaScan.missingBytes) }}），已有 {{ mediaDeltaScan.skippedFiles }} 个自动跳过
        </p>
        <div class="lan-connect-actions">
          <button
            type="button"
            class="btn-sm"
            :disabled="scanningMedia || Boolean(busyAction)"
            data-testid="lan-scan-media-btn"
            @click="handleScanMissingMedia(false)"
          >
            <AppIcon name="refresh" :size="13" />
            <span>{{ scanningMedia ? '扫描中…' : '扫描缺失媒体' }}</span>
          </button>
          <button
            v-if="mediaDeltaScan && mediaDeltaScan.missingFiles.length > 0"
            type="button"
            class="btn-sm btn-primary"
            :disabled="scanningMedia || Boolean(busyAction)"
            data-testid="lan-sync-media-btn"
            @click="handleSyncMissingMedia"
          >
            <AppIcon name="download" :size="13" />
            <span>开始补全</span>
          </button>
          <button
            v-else-if="mediaDeltaScan && mediaDeltaScan.skippedFiles > 0"
            type="button"
            class="btn-sm"
            :disabled="scanningMedia || Boolean(busyAction)"
            data-testid="lan-verify-media-btn"
            @click="handleScanMissingMedia(true)"
          >
            <AppIcon name="check" :size="13" />
            <span>深度校验</span>
          </button>
        </div>
      </div>
      <!-- One-click offline dictionary sync -->
      <div v-if="pingInfo?.hasDictionary" class="lan-subpanel">
        <div class="lan-subpanel-head">
          <strong>离线词典</strong>
          <span class="storage-size">{{ formatBytes(pingInfo.dictionaryBytes) }}</span>
        </div>
        <button
          type="button"
          class="btn-sm"
          :disabled="Boolean(busyAction)"
          data-testid="lan-sync-dict-btn"
          @click="handleSyncDictionary"
        >
          <AppIcon name="download" :size="13" />
          <span>从电脑同步离线词典</span>
        </button>
      </div>

      <!-- Desktop -> Mobile -->
      <div class="lan-subpanel">
        <div class="lan-subpanel-head">
          <strong>电脑 → 手机（{{ desktopSources.length }} 项）</strong>
          <button
            type="button"
            class="btn-sm"
            :disabled="loadingSources || Boolean(busyAction)"
            @click="refreshDesktopSources"
          >
            <AppIcon name="refresh" :size="13" />
            <span>{{ loadingSources ? '刷新中…' : '刷新列表' }}</span>
          </button>
        </div>

        <p v-if="!desktopSources.length" class="storage-readonly-note">暂无可同步资料</p>
        <div v-else class="lan-source-list" data-testid="lan-desktop-source-list">
          <div
            v-for="src in desktopSources"
            :key="src.id"
            class="lan-source-row"
            :data-lan-source-id="src.id"
          >
            <div class="lan-source-info">
              <strong>{{ src.name }}</strong>
              <span class="storage-readonly-note">
                {{ src.pageCount }} 章节 · {{ formatBytes(src.estimatedBytes) }}
              </span>
            </div>
            <button
              type="button"
              class="btn-sm"
              :disabled="Boolean(busyAction)"
              :data-testid="`lan-pull-${src.id}`"
              @click="handlePullSource(src)"
            >
              <AppIcon name="download" :size="13" />
              <span>{{ busyAction === `pull:${src.id}` ? '拉取中…' : '拉取到手机' }}</span>
            </button>
          </div>
        </div>
      </div>

      <!-- Mobile -> Desktop -->
      <div class="lan-subpanel">
        <div class="lan-subpanel-head">
          <strong>手机 → 电脑</strong>
        </div>
        <div v-if="mobileSources.length" class="lan-push-row">
          <AppSelect
            v-model="selectedMobileSourceId"
            class="lan-push-select"
            aria-label="选择要上传到电脑的手机资料"
            placeholder="选择手机资料…"
            :disabled="Boolean(busyAction)"
            :options="mobileSourceOptions"
            data-testid="lan-push-select"
          />
          <button
            type="button"
            class="btn-sm"
            :disabled="Boolean(busyAction)"
            data-testid="lan-push-btn"
            @click="handlePushSource"
          >
            <AppIcon name="upload" :size="13" />
            <span>上传到电脑</span>
          </button>
        </div>
        <p v-else class="storage-readonly-note">暂无可上传资料</p>
      </div>
    </template>

    <p
      v-if="feedbackText"
      class="storage-feedback"
      :data-tone="feedbackTone || 'idle'"
      role="status"
      aria-live="polite"
      data-testid="lan-feedback"
    >
      {{ feedbackText }}
    </p>
  </div>
</template>
