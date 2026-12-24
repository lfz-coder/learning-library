<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import {
  buildDesktopUpgradeGuidance,
  BUNDLED_APP_INFO,
  cancelUpdateDownload,
  checkGithubUpdate,
  checkLanApkUpdate,
  cleanupUpdateCache,
  clearGithubUpdateToken,
  DEFAULT_GITHUB_REPO,
  downloadAndInstallUpdate,
  getInstalledAppInfo,
  loadGithubUpdateToken,
  saveGithubUpdateToken,
  type InstalledAppInfo,
  type UpdateCheckResult,
} from '../lib/appUpdate'
import { openDesktopUrl } from '../lib/desktopBridge'
import { useToast } from '../composables/useToast'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  lanConnected?: boolean
  lanBaseUrl?: string
  lanPairCode?: string
  desktopMode?: boolean
  storageMode?: string
}>()

const isDesktop = computed(() => Boolean(props.desktopMode))
const isPortableMode = computed(() => props.storageMode === 'portable')
const desktopModeLabel = computed(() => {
  if (props.storageMode === 'portable') return '便携模式'
  if (props.storageMode === 'explicit') return '自定义目录'
  return '标准版'
})
const defaultDesktopGuidance = computed(() => buildDesktopUpgradeGuidance(props.storageMode))

const { showToast } = useToast()

const appInfo = ref<InstalledAppInfo | null>(null)
const checkingSource = ref<'' | 'github' | 'lan'>('')
const checkResult = ref<UpdateCheckResult | null>(null)
const downloading = ref(false)
const downloadPercent = ref(0)
const downloadLabel = ref('')
const activeTaskId = ref('')
const feedbackText = ref('')
const feedbackTone = ref<'success' | 'error' | ''>('')

const showTokenBox = ref(false)
const tokenInput = ref(loadGithubUpdateToken())
const hasSavedToken = ref(Boolean(tokenInput.value))

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

onMounted(async () => {
  try {
    appInfo.value = await getInstalledAppInfo()
  } catch {
    appInfo.value = { ...BUNDLED_APP_INFO }
  }
})

function handleSaveToken() {
  saveGithubUpdateToken(tokenInput.value)
  hasSavedToken.value = Boolean(tokenInput.value.trim())
  showToast(hasSavedToken.value ? '已保存可选 GitHub Token（仅存本机）' : '已清除 GitHub Token', 'info')
}

function handleClearToken() {
  tokenInput.value = ''
  clearGithubUpdateToken()
  hasSavedToken.value = false
  showToast('已清除本机 GitHub Token', 'info')
}

async function handleCheckGithub() {
  if (checkingSource.value || downloading.value) return
  checkingSource.value = 'github'
  feedbackText.value = ''
  feedbackTone.value = ''
  try {
    const res = await checkGithubUpdate({
      repo: DEFAULT_GITHUB_REPO,
      token: tokenInput.value.trim(),
      current: appInfo.value || undefined,
      mode: isDesktop.value ? 'desktop' : 'android',
      storageMode: props.storageMode,
    })
    checkResult.value = res
    feedbackTone.value = 'success'
    feedbackText.value = res.message
  } catch (err) {
    const msg = err instanceof Error ? err.message : '检查 GitHub 更新失败'
    feedbackTone.value = 'error'
    feedbackText.value = msg
    showToast(msg, 'error')
  } finally {
    checkingSource.value = ''
  }
}

async function handleCheckLan() {
  if (checkingSource.value || downloading.value) return
  if (!props.lanConnected || !props.lanBaseUrl || !props.lanPairCode) {
    feedbackTone.value = 'error'
    feedbackText.value = '请先在上方「电脑局域网快传」连接电脑，再检测电脑端安装包'
    return
  }
  checkingSource.value = 'lan'
  feedbackText.value = ''
  feedbackTone.value = ''
  try {
    const res = await checkLanApkUpdate(
      props.lanBaseUrl,
      props.lanPairCode,
      appInfo.value || undefined,
    )
    checkResult.value = res
    feedbackTone.value = 'success'
    feedbackText.value = res.message
  } catch (err) {
    const msg = err instanceof Error ? err.message : '检测电脑端更新失败'
    feedbackTone.value = 'error'
    feedbackText.value = msg
    showToast(msg, 'error')
  } finally {
    checkingSource.value = ''
  }
}

async function handleDownloadAndInstall() {
  const candidate = checkResult.value?.latest
  if (!candidate || downloading.value) return
  downloading.value = true
  downloadPercent.value = 3
  downloadLabel.value = `正在下载 v${candidate.versionName}…`
  feedbackText.value = ''
  feedbackTone.value = ''
  try {
    const res = await downloadAndInstallUpdate(candidate, ev => {
      activeTaskId.value = ev.taskId
      downloadPercent.value = ev.percent
      downloadLabel.value = `正在下载安装包 ${ev.percent}%（${formatBytes(ev.loadedBytes)} / ${formatBytes(ev.totalBytes)}）`
    })
    feedbackTone.value = 'success'
    feedbackText.value = res.canRequestPackageInstalls
      ? '安装包校验通过，已唤起系统安装器（覆盖升级保留全部本地数据）'
      : '安装包校验通过，若系统提示「允许安装未知应用」请授权后继续安装'
    showToast('已拉起 Android 安装器', 'success')
  } catch (err) {
    const msg = err instanceof Error ? err.message : '下载并安装更新失败'
    if (!/取消/.test(msg)) {
      feedbackTone.value = 'error'
      feedbackText.value = msg
      showToast(msg, 'error')
    }
  } finally {
    downloading.value = false
    activeTaskId.value = ''
    downloadPercent.value = 0
    downloadLabel.value = ''
  }
}

async function handleCancelDownload() {
  if (activeTaskId.value) {
    await cancelUpdateDownload(activeTaskId.value)
  }
}

async function handleOpenDesktopDownload(url?: string) {
  const target = (url || checkResult.value?.latest?.downloadUrl || checkResult.value?.latest?.releasePageUrl || '').trim()
  if (!target) return
  try {
    await openDesktopUrl(target)
    showToast('已在浏览器中打开新版下载链接', 'info')
  } catch (err) {
    const msg = err instanceof Error ? err.message : '无法打开下载链接'
    feedbackTone.value = 'error'
    feedbackText.value = msg
    showToast(msg, 'error')
  }
}

async function handleCleanupCache() {
  try {
    const res = await cleanupUpdateCache()
    const freed = formatBytes(res.freedBytes)
    feedbackTone.value = 'success'
    feedbackText.value = res.freedBytes > 0 ? `已清理更新缓存（释放 ${freed}）` : '更新缓存已清空'
  } catch {
    feedbackTone.value = 'error'
    feedbackText.value = '清理更新缓存失败'
  }
}
</script>

<template>
  <div class="storage-card app-update-card" data-testid="app-update-card">
    <div class="storage-card-header">
      <span class="storage-card-title">版本与更新</span>
      <span class="storage-mode-pill" data-mode="directory" data-testid="app-version-pill">
        <template v-if="isDesktop">
          v{{ appInfo?.versionName || BUNDLED_APP_INFO.versionName }} · {{ desktopModeLabel }}
        </template>
        <template v-else>
          v{{ appInfo?.versionName || BUNDLED_APP_INFO.versionName }} ({{ appInfo?.versionCode || BUNDLED_APP_INFO.versionCode }})
        </template>
      </span>
    </div>

    <p v-if="isDesktop" class="storage-readonly-note" data-testid="desktop-update-mode-note">
      {{ defaultDesktopGuidance }}
    </p>

    <div class="storage-export-secondary-actions app-update-actions">
      <button
        type="button"
        class="btn-primary btn-sm"
        :disabled="Boolean(checkingSource) || downloading"
        data-testid="update-check-github-btn"
        @click="handleCheckGithub"
      >
        <AppIcon name="download" :size="13" />
        <span>{{ checkingSource === 'github' ? '检测中…' : '检查更新' }}</span>
      </button>

      <button
        v-if="!isDesktop"
        type="button"
        class="btn-sm"
        :disabled="Boolean(checkingSource) || downloading || !lanConnected"
        data-testid="update-check-lan-btn"
        @click="handleCheckLan"
      >
        <AppIcon name="refresh" :size="13" />
        <span>{{ checkingSource === 'lan' ? '检测中…' : '局域网新版' }}</span>
      </button>

      <button
        type="button"
        class="btn-ghost btn-sm"
        :disabled="downloading"
        @click="showTokenBox = !showTokenBox"
      >
        <span>{{ showTokenBox ? '收起高级' : '高级' }}</span>
      </button>
    </div>

    <!-- Optional GitHub Token & Cache Cleanup (collapsed by default) -->
    <div v-if="showTokenBox" class="lan-subpanel">
      <p class="storage-readonly-note">
        可选只读 GitHub Token（仅存本机）
      </p>
      <div class="lan-connect-form">
        <div class="lan-connect-inputs">
          <input
            v-model="tokenInput"
            type="password"
            class="storage-export-input"
            aria-label="可选 GitHub Token"
            placeholder="ghp_... / github_pat_..."
            autocomplete="off"
          />
        </div>
        <div class="lan-connect-actions">
          <button type="button" class="btn-sm" @click="handleSaveToken">保存</button>
          <button v-if="hasSavedToken || tokenInput" type="button" class="btn-sm" @click="handleClearToken">
            清除
          </button>
          <button
            v-if="!isDesktop"
            type="button"
            class="btn-sm"
            :disabled="downloading"
            data-testid="update-clean-cache-btn"
            @click="handleCleanupCache"
          >
            清缓存
          </button>
        </div>
      </div>
    </div>

    <!-- Update candidate panel -->
    <div v-if="checkResult?.hasUpdate && checkResult.latest" class="lan-subpanel" data-testid="update-available-box">
      <div class="lan-subpanel-head">
        <strong>发现新版本 v{{ checkResult.latest.versionName }}</strong>
        <span class="storage-size">{{ formatBytes(checkResult.latest.sizeBytes) }}</span>
      </div>
      <p v-if="isDesktop && (checkResult.latest.upgradeGuidance || isPortableMode)" class="storage-readonly-note" data-testid="desktop-upgrade-guidance">
        {{ checkResult.latest.upgradeGuidance || defaultDesktopGuidance }}
      </p>
      <p v-if="checkResult.latest.releaseNotes" class="storage-readonly-note">
        {{ checkResult.latest.releaseNotes.slice(0, 260) }}
      </p>
      <div class="storage-export-secondary-actions">
        <template v-if="isDesktop">
          <button
            type="button"
            class="btn-primary btn-sm"
            data-testid="desktop-update-download-btn"
            @click="handleOpenDesktopDownload(checkResult.latest.downloadUrl)"
          >
            <AppIcon name="download" :size="13" />
            <span>{{ isPortableMode ? '下载新版便携包' : '下载新版安装包' }}</span>
          </button>
          <button
            v-if="checkResult.latest.releasePageUrl"
            type="button"
            class="btn-sm"
            @click="handleOpenDesktopDownload(checkResult.latest.releasePageUrl)"
          >
            <span>查看 Release</span>
          </button>
        </template>
        <template v-else>
          <button
            type="button"
            class="btn-primary btn-sm"
            :disabled="downloading"
            data-testid="update-install-btn"
            @click="handleDownloadAndInstall"
          >
            <AppIcon name="download" :size="13" />
            <span>{{ downloading ? '下载中…' : '下载并安装' }}</span>
          </button>
          <button
            v-if="downloading"
            type="button"
            class="btn-sm"
            @click="handleCancelDownload"
          >
            取消下载
          </button>
        </template>
      </div>
    </div>

    <div v-if="downloading" class="lan-progress-box">
      <div class="lan-progress-top">
        <span>{{ downloadLabel }}</span>
      </div>
      <div class="progress-track">
        <div class="progress-bar-inner animated" :style="{ width: Math.max(4, downloadPercent) + '%' }" />
      </div>
    </div>

    <p
      v-if="feedbackText"
      class="storage-feedback"
      :data-tone="feedbackTone || 'idle'"
      role="status"
      aria-live="polite"
      data-testid="update-feedback"
    >
      {{ feedbackText }}
    </p>
  </div>
</template>
