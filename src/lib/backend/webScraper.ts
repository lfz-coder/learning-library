import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'

export interface LoginDialogOptions {
  url: string
  title?: string
  hint?: string
  cookieUrl?: string
  userAgent?: string
}

export interface LoginDialogResult {
  confirmed: boolean
  cancelled: boolean
  cookieHeader: string
  cookies: Record<string, string>
}

export interface CookieResult {
  cookieHeader: string
  cookies: Record<string, string>
}

export interface NativeHttpGetOptions {
  url: string
  method?: 'GET' | 'HEAD'
  headers?: Record<string, string>
  referer?: string
  timeoutMs?: number
  maxBytes?: number
  responseType?: 'text' | 'file'
  destRelPath?: string
  taskId?: string
}

export interface NativeHttpGetResult {
  status: number
  finalUrl: string
  contentType: string
  body?: string
  bytes: number
  relPath?: string
}

export interface RenderPageOptions {
  url: string
  timeoutMs?: number
  waitMs?: number
  userAgent?: string
  sniffMode?: boolean
  taskId?: string
}

export interface SniffedMediaItem {
  url: string
  kind: 'video' | 'audio'
  streamType: 'direct' | 'hls' | 'dash'
  referer?: string
  userAgent?: string
}

export interface RenderPageResult {
  title: string
  finalUrl: string
  html: string
  sniffedMedia?: SniffedMediaItem[]
}

export interface DownloadAndMuxOptions {
  taskId: string
  videoUrl: string
  audioUrl?: string
  destRelPath: string
  headers?: Record<string, string>
  referer?: string
  title?: string
}

export interface DownloadHlsOptions {
  taskId: string
  playlistUrl: string
  destRelPath: string
  headers?: Record<string, string>
  referer?: string
  title?: string
}

export interface DownloadDashOptions {
  taskId: string
  manifestUrl: string
  destRelPath: string
  headers?: Record<string, string>
  referer?: string
  title?: string
}

export interface DownloadAndMuxResult {
  relPath: string
  bytes: number
  muxed: boolean
}

export interface DownloadProgressEvent {
  taskId: string
  phase: 'downloading_video' | 'downloading_audio' | 'muxing' | 'done'
  downloadedBytes: number
  totalBytes: number
  percent: number
}

export interface ExtractVideoPosterOptions {
  videoRelPath: string
  posterRelPath: string
  timeUs?: number
  maxWidth?: number
}

export interface ExtractVideoPosterResult {
  ok: boolean
  relPath: string
  bytes: number
  width?: number
  height?: number
  error?: string
}

export interface WebScraperBridge {
  openLoginDialog(options: LoginDialogOptions): Promise<LoginDialogResult>
  getCookies(options: { url: string }): Promise<CookieResult>
  clearCookies?(options?: { url?: string }): Promise<{ cleared: boolean }>
  httpGet(options: NativeHttpGetOptions): Promise<NativeHttpGetResult>
  renderPage(options: RenderPageOptions): Promise<RenderPageResult>
  downloadAndMuxMedia(options: DownloadAndMuxOptions): Promise<DownloadAndMuxResult>
  downloadHlsToMp4?(options: DownloadHlsOptions): Promise<DownloadAndMuxResult>
  downloadDashToMp4?(options: DownloadDashOptions): Promise<DownloadAndMuxResult>
  extractVideoPoster?(options: ExtractVideoPosterOptions): Promise<ExtractVideoPosterResult>
  cancelTask(options: { taskId: string }): Promise<{ cancelled: boolean }>
  startForeground(options: { title: string; message: string; progress?: number }): Promise<void>
  updateForeground(options: { title: string; message: string; progress?: number }): Promise<void>
  stopForeground(): Promise<void>
  addProgressListener?(cb: (ev: DownloadProgressEvent) => void): Promise<() => Promise<void>>
}

interface WebScraperNativePlugin {
  openLoginDialog(options: LoginDialogOptions): Promise<LoginDialogResult>
  getCookies(options: { url: string }): Promise<CookieResult>
  clearCookies(options?: { url?: string }): Promise<{ cleared: boolean }>
  httpGet(options: NativeHttpGetOptions): Promise<NativeHttpGetResult>
  renderPage(options: RenderPageOptions): Promise<RenderPageResult>
  downloadAndMuxMedia(options: DownloadAndMuxOptions): Promise<DownloadAndMuxResult>
  downloadHlsToMp4(options: DownloadHlsOptions): Promise<DownloadAndMuxResult>
  downloadDashToMp4(options: DownloadDashOptions): Promise<DownloadAndMuxResult>
  extractVideoPoster(options: ExtractVideoPosterOptions): Promise<ExtractVideoPosterResult>
  cancelTask(options: { taskId: string }): Promise<{ cancelled: boolean }>
  startForeground(options: { title: string; message: string; progress?: number }): Promise<void>
  updateForeground(options: { title: string; message: string; progress?: number }): Promise<void>
  stopForeground(): Promise<void>
  addListener(
    eventName: 'downloadProgress',
    listenerFunc: (event: DownloadProgressEvent) => void,
  ): Promise<PluginListenerHandle>
}

const nativePlugin = registerPlugin<WebScraperNativePlugin>('WebScraper')

export function isNativeWebScraperAvailable(): boolean {
  try {
    return Capacitor.isNativePlatform()
  } catch {
    return false
  }
}

export function createCapacitorWebScraper(): WebScraperBridge {
  return {
    openLoginDialog: (options) => nativePlugin.openLoginDialog(options),
    getCookies: (options) => nativePlugin.getCookies(options),
    clearCookies: (options) => nativePlugin.clearCookies(options),
    httpGet: (options) => nativePlugin.httpGet(options),
    renderPage: (options) => nativePlugin.renderPage(options),
    downloadAndMuxMedia: (options) => nativePlugin.downloadAndMuxMedia(options),
    downloadHlsToMp4: (options) => nativePlugin.downloadHlsToMp4(options),
    downloadDashToMp4: (options) => nativePlugin.downloadDashToMp4(options),
    extractVideoPoster: (options) => nativePlugin.extractVideoPoster(options),
    cancelTask: (options) => nativePlugin.cancelTask(options),
    startForeground: (options) => nativePlugin.startForeground(options),
    updateForeground: (options) => nativePlugin.updateForeground(options),
    stopForeground: () => nativePlugin.stopForeground(),
    async addProgressListener(cb) {
      const handle = await nativePlugin.addListener('downloadProgress', cb)
      return async () => {
        await handle.remove()
      }
    },
  }
}
