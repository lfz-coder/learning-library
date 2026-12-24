import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { normalizeLanBaseUrl, normalizePairCode, type LanApkMeta } from './lanTransfer'

export const BUNDLED_APP_INFO = {
  applicationId: 'com.lfzcoder.learninglibrary',
  versionName: '1.0.0',
  versionCode: 26,
  canRequestPackageInstalls: false,
}

export const DEFAULT_GITHUB_REPO = 'lfz-coder/learning-library'
const GITHUB_TOKEN_STORAGE_KEY = 'learning-library:update:github-token'

export interface InstalledAppInfo {
  applicationId: string
  versionName: string
  versionCode: number
  canRequestPackageInstalls: boolean
}

export type DesktopPlatform = 'win-x64' | 'macos-arm64' | 'macos-x64' | 'linux-x64'

export interface UpdateCandidate {
  source: 'github' | 'lan'
  versionName: string
  versionCode: number
  downloadUrl: string
  headers?: Record<string, string>
  sizeBytes: number
  sha256?: string
  releaseNotes: string
  publishedAt?: string
  filename: string
  releasePageUrl?: string
  assetKind?: 'apk' | 'desktop-installer' | 'desktop-portable' | 'release-page'
  upgradeGuidance?: string
}

export interface UpdateCheckResult {
  hasUpdate: boolean
  current: InstalledAppInfo
  latest: UpdateCandidate | null
  message: string
}

export interface UpdateDownloadProgress {
  taskId: string
  loadedBytes: number
  totalBytes: number
  percent: number
}

export interface GithubReleaseAsset {
  name?: string
  browser_download_url?: string
  url?: string
  size?: number
  digest?: string
  content_type?: string
}

export interface GithubReleasePayload {
  tag_name?: string
  name?: string
  body?: string
  html_url?: string
  published_at?: string
  assets?: GithubReleaseAsset[]
}

interface AppUpdatePluginInterface {
  getAppInfo(): Promise<InstalledAppInfo>
  requestJson(options: {
    url: string
    headers?: Record<string, string>
    timeoutMs?: number
  }): Promise<{ status: number; ok: boolean; body: string }>
  downloadAndInstallApk(options: {
    url: string
    headers?: Record<string, string>
    expectedSha256?: string
    taskId?: string
    install?: boolean
  }): Promise<{
    ok: boolean
    sizeBytes: number
    sha256: string
    installedIntentLaunched: boolean
    canRequestPackageInstalls: boolean
  }>
  cancelDownload(options: { taskId: string }): Promise<{ cancelled: boolean }>
  cleanupUpdateCache(): Promise<{ freedBytes: number }>
  addListener(
    eventName: 'updateDownloadProgress',
    listenerFunc: (event: UpdateDownloadProgress) => void,
  ): Promise<PluginListenerHandle>
}

const AppUpdateNative = registerPlugin<AppUpdatePluginInterface>('AppUpdate')

function isNativeAndroid(): boolean {
  return typeof window !== 'undefined' && Capacitor.isNativePlatform()
}

// ==================== Pure Version Comparison Helpers (Unit Tested) ====================

export function parseSemver(raw: string | undefined | null): [number, number, number] | null {
  if (!raw) return null
  const cleaned = raw.trim().replace(/^v/i, '')
  const m = cleaned.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/)
  if (!m) return null
  return [Number(m[1] || 0), Number(m[2] || 0), Number(m[3] || 0)]
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa && !pb) return 0
  if (!pa) return -1
  if (!pb) return 1
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i]
  }
  return 0
}

export function extractVersionCodeHint(text: string | undefined | null): number {
  if (!text) return 0
  const m = text.match(/versionCode\s*[:=#]?\s*(\d+)/i)
  return m ? Number(m[1]) : 0
}

export function isNewerRelease(
  current: { versionName: string; versionCode: number },
  candidate: { versionName?: string; versionCode?: number },
): boolean {
  const curCode = Number(current.versionCode || 0)
  const candCode = Number(candidate.versionCode || 0)
  if (curCode > 0 && candCode > 0) {
    if (candCode > curCode) return true
    if (candCode < curCode) return false
  }
  const candName = (candidate.versionName || '').trim()
  if (candName && current.versionName) {
    return compareSemver(candName, current.versionName) > 0
  }
  return false
}

export function detectDesktopPlatform(
  userAgent?: string,
  platformStr?: string,
): DesktopPlatform {
  const ua = (userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '')).toLowerCase()
  const plat = (platformStr ?? (typeof navigator !== 'undefined' ? navigator.platform : '')).toLowerCase()
  const combined = `${ua} ${plat}`
  if (/win|windows/.test(combined)) return 'win-x64'
  if (/mac|darwin/.test(combined)) {
    // Apple Silicon browsers typically report arm64/aarch64 or Apple GPU; default to macos-arm64 on modern macOS
    if (/x86_64|intel/.test(combined) && !/arm64|aarch64/.test(combined)) {
      return 'macos-x64'
    }
    return 'macos-arm64'
  }
  return 'linux-x64'
}

export function buildDesktopUpgradeGuidance(storageMode?: string | null): string {
  if (storageMode === 'portable') {
    return '便携模式无损升级：下载新版便携压缩包后，请先点击上方「安全准备迁移」并完全退出应用；保留同级 data/ 目录不变，仅用新版程序与 runtime/ 覆盖即可，资料与媒体零丢失。'
  }
  return '标准安装版升级：下载对应平台的安装包直接覆盖安装即可，系统应用数据目录中的资料库与配置会自动保留。'
}

export function pickDesktopAssetFromGithubRelease(
  release: GithubReleasePayload,
  platform: DesktopPlatform,
  storageMode: string | undefined | null,
  hasToken: boolean,
): {
  downloadUrl: string
  filename: string
  sizeBytes: number
  sha256?: string
  acceptOctetStream: boolean
  assetKind: 'desktop-installer' | 'desktop-portable' | 'release-page'
} | null {
  const assets = Array.isArray(release.assets) ? release.assets : []
  const usable = assets.filter(
    a =>
      typeof a?.name === 'string' &&
      (hasToken
        ? /^https:\/\/api\.github\.com\//i.test(a.url || '')
        : Boolean(a.browser_download_url || a.url)),
  )

  const isPortable = storageMode === 'portable'
  const matchers: Array<{
    kind: 'desktop-installer' | 'desktop-portable'
    test: (name: string) => boolean
  }> = []

  if (platform === 'win-x64') {
    if (isPortable) {
      matchers.push(
        { kind: 'desktop-portable', test: n => /win-x64-portable\.zip$/i.test(n) },
        { kind: 'desktop-portable', test: n => /win-x64-portable-full\.zip$/i.test(n) },
        { kind: 'desktop-installer', test: n => /win-x64-setup\.exe$/i.test(n) },
      )
    } else {
      matchers.push(
        { kind: 'desktop-installer', test: n => /win-x64-setup\.exe$/i.test(n) },
        { kind: 'desktop-installer', test: n => /\.msi$/i.test(n) },
        { kind: 'desktop-portable', test: n => /win-x64-portable\.zip$/i.test(n) },
      )
    }
  } else if (platform === 'macos-arm64' || platform === 'macos-x64') {
    const arch = platform === 'macos-arm64' ? 'arm64' : 'x64'
    const archRe = new RegExp(`macos-${arch}`, 'i')
    if (isPortable) {
      matchers.push(
        { kind: 'desktop-portable', test: n => archRe.test(n) && /-portable\.zip$/i.test(n) },
        { kind: 'desktop-portable', test: n => archRe.test(n) && /-portable-full\.zip$/i.test(n) },
        { kind: 'desktop-installer', test: n => archRe.test(n) && /\.dmg$/i.test(n) },
      )
    } else {
      matchers.push(
        { kind: 'desktop-installer', test: n => archRe.test(n) && /\.dmg$/i.test(n) },
        { kind: 'desktop-portable', test: n => archRe.test(n) && /-portable\.zip$/i.test(n) },
      )
    }
  } else {
    if (isPortable) {
      matchers.push(
        { kind: 'desktop-portable', test: n => /linux-x64-portable\.tar\.gz$/i.test(n) },
        { kind: 'desktop-portable', test: n => /linux-x64-portable-full\.tar\.gz$/i.test(n) },
        { kind: 'desktop-installer', test: n => /linux-x64\.AppImage$/i.test(n) },
      )
    } else {
      matchers.push(
        { kind: 'desktop-installer', test: n => /linux-x64\.AppImage$/i.test(n) },
        { kind: 'desktop-installer', test: n => /linux-x64\.deb$/i.test(n) },
        { kind: 'desktop-portable', test: n => /linux-x64-portable\.tar\.gz$/i.test(n) },
      )
    }
  }

  for (const matcher of matchers) {
    const hit = usable.find(a => matcher.test(a.name || ''))
    if (hit) {
      const useApiAssetUrl = hasToken && Boolean(hit.url)
      const downloadUrl = useApiAssetUrl
        ? String(hit.url || '')
        : String(hit.browser_download_url || hit.url || '')
      if (downloadUrl) {
        return {
          downloadUrl,
          filename: hit.name || 'release-package',
          sizeBytes: Number(hit.size || 0),
          sha256: hit.digest?.match(/^sha256:([a-f0-9]{64})$/i)?.[1].toLowerCase(),
          acceptOctetStream: useApiAssetUrl,
          assetKind: matcher.kind,
        }
      }
    }
  }

  if (release.html_url) {
    return {
      downloadUrl: release.html_url,
      filename: `${release.tag_name || 'latest'} Release`,
      sizeBytes: 0,
      acceptOctetStream: false,
      assetKind: 'release-page',
    }
  }
  return null
}

export function pickApkAssetFromGithubRelease(
  release: GithubReleasePayload,
  hasToken: boolean,
): { downloadUrl: string; filename: string; sizeBytes: number; sha256?: string; acceptOctetStream: boolean } | null {
  const assets = Array.isArray(release.assets) ? release.assets : []
  const apkAssets = assets.filter(a =>
    typeof a?.name === 'string' && /\.apk$/i.test(a.name) && !/unsigned|debug/i.test(a.name)
    && (hasToken ? /^https:\/\/api\.github\.com\//i.test(a.url || '') : Boolean(a.browser_download_url || a.url)),
  )
  const preferred = apkAssets.find(a => /release/i.test(a.name || '')) || apkAssets[0]
  if (!preferred) return null
  // For private repos authenticated with a token, GitHub requires downloading via asset API `url`
  // with `Accept: application/octet-stream`. Public repos work via `browser_download_url`.
  const useApiAssetUrl = hasToken && Boolean(preferred.url)
  const downloadUrl = useApiAssetUrl
    ? String(preferred.url || '')
    : String(preferred.browser_download_url || preferred.url || '')
  if (!downloadUrl) return null
  return {
    downloadUrl,
    filename: preferred.name || 'app-release.apk',
    sizeBytes: Number(preferred.size || 0),
    sha256: preferred.digest?.match(/^sha256:([a-f0-9]{64})$/i)?.[1].toLowerCase(),
    acceptOctetStream: useApiAssetUrl,
  }
}

// ==================== Token Local Storage Helpers (Never committed to Git) ====================

export function loadGithubUpdateToken(): string {
  if (typeof localStorage === 'undefined') return ''
  try {
    return localStorage.getItem(GITHUB_TOKEN_STORAGE_KEY) || ''
  } catch {
    return ''
  }
}

export function saveGithubUpdateToken(token: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    const clean = token.trim()
    if (clean) localStorage.setItem(GITHUB_TOKEN_STORAGE_KEY, clean)
    else localStorage.removeItem(GITHUB_TOKEN_STORAGE_KEY)
  } catch {
    // Ignore storage errors
  }
}

export function clearGithubUpdateToken(): void {
  saveGithubUpdateToken('')
}

// ==================== Native / HTTP Update Check & Install ====================

export async function getInstalledAppInfo(): Promise<InstalledAppInfo> {
  if (isNativeAndroid()) {
    return AppUpdateNative.getAppInfo()
  }
  return { ...BUNDLED_APP_INFO }
}

async function fetchJsonNativeOrWeb(
  url: string,
  headers?: Record<string, string>,
): Promise<{ status: number; ok: boolean; body: string }> {
  if (isNativeAndroid()) {
    return AppUpdateNative.requestJson({ url, headers, timeoutMs: 12000 })
  }
  const res = await fetch(url, { headers })
  const body = await res.text()
  return { status: res.status, ok: res.ok, body }
}

export async function checkGithubUpdate(options?: {
  repo?: string
  token?: string
  current?: InstalledAppInfo
  mode?: 'android' | 'desktop'
  storageMode?: string | null
  desktopPlatform?: DesktopPlatform
}): Promise<UpdateCheckResult> {
  const current = options?.current || (await getInstalledAppInfo())
  const repo = (options?.repo || DEFAULT_GITHUB_REPO).trim()
  const token = (options?.token ?? loadGithubUpdateToken()).trim()
  const mode = options?.mode ?? (isNativeAndroid() ? 'android' : 'android')
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  const res = await fetchJsonNativeOrWeb(
    `https://api.github.com/repos/${repo}/releases/latest`,
    headers,
  )
  if (res.status === 404) {
    throw new Error(
      token
        ? '未找到可用的 GitHub Release（请确认仓库已发布 Release 且 Token 有效）'
        : mode === 'desktop'
          ? '暂未发现可用 GitHub Release（或触发 API 限流），可稍后重试'
          : '暂未发现可用 Release（或 GitHub API 限流），可稍后重试或通过局域网检测更新',
    )
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error('GitHub 鉴权失败或触发频率限制，请检查 Token 权限')
  }
  if (!res.ok) {
    throw new Error(`检查 GitHub 更新失败 (HTTP ${res.status})`)
  }

  const release = JSON.parse(res.body) as GithubReleasePayload
  const versionName = (release.tag_name || release.name || '').trim().replace(/^v/i, '')
  const versionCode = extractVersionCodeHint(release.body)
  const releasePageUrl =
    release.html_url || `https://github.com/${repo}/releases/tag/${release.tag_name || `v${versionName}`}`

  if (mode === 'desktop') {
    const plat = options?.desktopPlatform || detectDesktopPlatform()
    const desktopAsset = pickDesktopAssetFromGithubRelease(
      release,
      plat,
      options?.storageMode,
      Boolean(token),
    )
    if (!desktopAsset) {
      return {
        hasUpdate: false,
        current,
        latest: null,
        message: `最新 Release (${versionName || '未知'}) 未附带 ${plat} 安装包或便携包`,
      }
    }
    const dlHeaders: Record<string, string> = {}
    if (token) dlHeaders.Authorization = `Bearer ${token}`
    if (desktopAsset.acceptOctetStream) dlHeaders.Accept = 'application/octet-stream'

    const candidate: UpdateCandidate = {
      source: 'github',
      versionName: versionName || '0.0.0',
      versionCode,
      downloadUrl: desktopAsset.downloadUrl,
      headers: Object.keys(dlHeaders).length ? dlHeaders : undefined,
      sizeBytes: desktopAsset.sizeBytes,
      sha256: desktopAsset.sha256,
      releaseNotes: (release.body || '').trim(),
      publishedAt: release.published_at,
      filename: desktopAsset.filename,
      releasePageUrl,
      assetKind: desktopAsset.assetKind,
      upgradeGuidance: buildDesktopUpgradeGuidance(options?.storageMode),
    }

    const hasUpdate = isNewerRelease(current, candidate)
    return {
      hasUpdate,
      current,
      latest: candidate,
      message: hasUpdate
        ? `发现桌面新版本 v${candidate.versionName}（${
            options?.storageMode === 'portable' ? '便携模式 · 保留 data/ 覆盖' : '标准安装版'
          }）`
        : `当前已是最新版本 v${current.versionName}`,
    }
  }

  const asset = pickApkAssetFromGithubRelease(release, Boolean(token))
  if (!asset) {
    return {
      hasUpdate: false,
      current,
      latest: null,
      message: `最新 Release (${versionName || '未知'}) 未附带 APK 安装包`,
    }
  }

  const dlHeaders: Record<string, string> = {}
  if (token) dlHeaders.Authorization = `Bearer ${token}`
  if (asset.acceptOctetStream) dlHeaders.Accept = 'application/octet-stream'

  const candidate: UpdateCandidate = {
    source: 'github',
    versionName: versionName || '0.0.0',
    versionCode,
    downloadUrl: asset.downloadUrl,
    headers: Object.keys(dlHeaders).length ? dlHeaders : undefined,
    sizeBytes: asset.sizeBytes,
    sha256: asset.sha256,
    releaseNotes: (release.body || '').trim(),
    publishedAt: release.published_at,
    filename: asset.filename,
    releasePageUrl,
    assetKind: 'apk',
  }

  const hasUpdate = isNewerRelease(current, candidate)
  return {
    hasUpdate,
    current,
    latest: candidate,
    message: hasUpdate
      ? `发现新版本 v${candidate.versionName}`
      : `当前已是最新版本 v${current.versionName} (${current.versionCode})`,
  }
}

export async function checkLanApkUpdate(
  baseUrl: string,
  pairCode: string,
  currentOverride?: InstalledAppInfo,
): Promise<UpdateCheckResult> {
  const current = currentOverride || (await getInstalledAppInfo())
  const cleanBase = normalizeLanBaseUrl(baseUrl)
  const cleanCode = normalizePairCode(pairCode)

  const res = await fetchJsonNativeOrWeb(`${cleanBase}/lan/apk/latest`, {
    'X-Pair-Code': cleanCode,
  })
  if (res.status === 401 || res.status === 403) {
    throw new Error('电脑配对码无效或局域网快传已关闭')
  }
  if (!res.ok) {
    throw new Error(`检测电脑端更新失败 (HTTP ${res.status})`)
  }
  const meta = JSON.parse(res.body) as LanApkMeta
  if (!meta.available) {
    return {
      hasUpdate: false,
      current,
      latest: null,
      message: '电脑端尚未构建发布版 APK',
    }
  }

  const candidate: UpdateCandidate = {
    source: 'lan',
    versionName: meta.versionName || '0.0.0',
    versionCode: Number(meta.versionCode || 0),
    downloadUrl: `${cleanBase}/lan/apk/download`,
    headers: { 'X-Pair-Code': cleanCode },
    sizeBytes: Number(meta.sizeBytes || 0),
    sha256: meta.sha256 || undefined,
    releaseNotes: `来自局域网电脑构建的签名安装包（versionCode ${meta.versionCode || '—'}），同签名覆盖升级保留全部本地数据。`,
    filename: meta.filename || 'app-release.apk',
  }

  const hasUpdate = isNewerRelease(current, candidate)
  return {
    hasUpdate,
    current,
    latest: candidate,
    message: hasUpdate
      ? `电脑端有新版本 v${candidate.versionName} (${candidate.versionCode})`
      : `当前 v${current.versionName} (${current.versionCode}) 已是最新（电脑端为 v${candidate.versionName} (${candidate.versionCode})）`,
  }
}

export async function downloadAndInstallUpdate(
  candidate: UpdateCandidate,
  onProgress?: (progress: UpdateDownloadProgress) => void,
): Promise<{
  ok: boolean
  sizeBytes: number
  sha256: string
  installedIntentLaunched: boolean
  canRequestPackageInstalls: boolean
  taskId: string
}> {
  if (!isNativeAndroid()) {
    throw new Error('应用内覆盖安装仅在安卓客户端支持')
  }
  const taskId = `apk-${Date.now()}`
  let listener: PluginListenerHandle | null = null
  try {
    if (onProgress) {
      listener = await AppUpdateNative.addListener('updateDownloadProgress', ev => {
        if (ev.taskId === taskId) onProgress(ev)
      })
    }
    const res = await AppUpdateNative.downloadAndInstallApk({
      url: candidate.downloadUrl,
      headers: candidate.headers,
      expectedSha256: candidate.sha256,
      taskId,
      install: true,
    })
    return { ...res, taskId }
  } finally {
    if (listener) {
      await listener.remove().catch(() => {})
    }
  }
}

export async function cancelUpdateDownload(taskId: string): Promise<void> {
  if (!isNativeAndroid() || !taskId) return
  await AppUpdateNative.cancelDownload({ taskId }).catch(() => {})
}

export async function cleanupUpdateCache(): Promise<{ freedBytes: number }> {
  if (!isNativeAndroid()) return { freedBytes: 0 }
  return AppUpdateNative.cleanupUpdateCache()
}
