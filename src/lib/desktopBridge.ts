export interface LockConflictInfo {
  host: string
  os: string
  pid: number | null
  startedAt: string
  heartbeatAt: string
  lockPath: string
  dataDir: string
  message: string
}

export interface DesktopBackendConfig {
  ready: boolean
  baseUrl: string
  token: string
  port: number
  storageMode: string
  dataDir: string
  readOnly: boolean
  runtimeKind: string
  lockConflict: LockConflictInfo | null
  error: string | null
}

type DesktopConfigListener = (config: DesktopBackendConfig | null) => void

let currentConfig: DesktopBackendConfig | null = null
let fetchPatched = false
let originalFetch: typeof window.fetch | null = null
const listeners = new Set<DesktopConfigListener>()

function notifyListeners() {
  for (const listener of listeners) {
    try {
      listener(currentConfig)
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function subscribeDesktopConfig(listener: DesktopConfigListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function isTauriDesktop(): boolean {
  if (typeof window === 'undefined') return false
  const win = window as unknown as Record<string, unknown>
  return '__TAURI_INTERNALS__' in win || '__TAURI__' in win
}

export function getDesktopBackendConfig(): DesktopBackendConfig | null {
  return currentConfig
}

export function isDesktopReadOnly(): boolean {
  return Boolean(currentConfig?.readOnly)
}

export function setDesktopBackendConfig(config: DesktopBackendConfig | null): void {
  currentConfig = config
  notifyListeners()
}

export function resolveDesktopUrl(input: string): string {
  const baseUrl = currentConfig?.baseUrl?.replace(/\/+$/, '') || ''
  if (!baseUrl) return input
  if (input.startsWith('/api/') || input === '/api' || input.startsWith('/content/')) {
    return `${baseUrl}${input}`
  }
  return input
}

export function resolveDesktopUrlWithToken(input: string): string {
  const resolved = resolveDesktopUrl(input)
  const token = currentConfig?.token || ''
  if (!token) return resolved
  const isApi =
    input.startsWith('/api/') ||
    input === '/api' ||
    resolved.includes('/api/')
  if (!isApi || /[?&]token=/.test(resolved)) return resolved
  const sep = resolved.includes('?') ? '&' : '?'
  return `${resolved}${sep}token=${encodeURIComponent(token)}`
}

export function getDesktopAuthHeaders(path?: string): Record<string, string> {
  const token = currentConfig?.token || ''
  if (!token) return {}
  if (!path || path.startsWith('/api/') || path === '/api' || path.includes('/api/')) {
    return { 'X-Learning-Token': token }
  }
  return {}
}

function extractLocalRelativePath(urlString: string, baseUrl?: string): string | null {
  if (urlString.startsWith('/api/') || urlString === '/api' || urlString.startsWith('/content/')) {
    return urlString
  }
  const normalizedBase = baseUrl?.replace(/\/+$/, '') || ''
  if (normalizedBase && urlString.startsWith(normalizedBase)) {
    const rest = urlString.slice(normalizedBase.length)
    if (rest.startsWith('/api/') || rest === '/api' || rest.startsWith('/content/')) {
      return rest
    }
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    try {
      const parsed = new URL(urlString)
      if (parsed.origin === window.location.origin) {
        const rel = `${parsed.pathname}${parsed.search}`
        if (rel.startsWith('/api/') || rel === '/api' || rel.startsWith('/content/')) {
          return rel
        }
      }
    } catch {
      return null
    }
  }
  return null
}

export function installDesktopFetchInterceptor(): void {
  if (fetchPatched || typeof window === 'undefined' || typeof window.fetch !== 'function') {
    return
  }
  originalFetch = window.fetch.bind(window)
  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawFetch = originalFetch!
    const cfg = currentConfig
    if (!cfg?.baseUrl) {
      return rawFetch(input, init)
    }

    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
    const relPath = extractLocalRelativePath(rawUrl, cfg.baseUrl)
    if (!relPath) {
      return rawFetch(input, init)
    }

    const rewrittenUrl = `${cfg.baseUrl.replace(/\/+$/, '')}${relPath}`
    const headers = new Headers(
      init?.headers ?? (typeof input !== 'string' && !(input instanceof URL) ? input.headers : undefined),
    )
    if (cfg.token && (relPath.startsWith('/api/') || relPath === '/api')) {
      if (!headers.has('X-Learning-Token')) {
        headers.set('X-Learning-Token', cfg.token)
      }
    }

    if (typeof input !== 'string' && !(input instanceof URL)) {
      const clonedInit: RequestInit = {
        method: init?.method ?? input.method,
        headers,
        body: init?.body,
        cache: init?.cache ?? input.cache,
        credentials: init?.credentials ?? input.credentials,
        mode: init?.mode ?? input.mode,
        redirect: init?.redirect ?? input.redirect,
        referrer: init?.referrer ?? input.referrer,
        signal: init?.signal ?? input.signal,
      }
      return rawFetch(rewrittenUrl, clonedInit)
    }

    return rawFetch(rewrittenUrl, { ...init, headers })
  }
  fetchPatched = true
}

async function tauriInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(command, args)
}

export async function initDesktopBridge(): Promise<DesktopBackendConfig | null> {
  if (!isTauriDesktop()) return null
  installDesktopFetchInterceptor()
  const config = await tauriInvoke<DesktopBackendConfig>('get_backend_config')
  setDesktopBackendConfig(config)
  return config
}

export async function resolveDesktopLockConflict(
  action: 'readonly' | 'force' | 'quit',
): Promise<DesktopBackendConfig | null> {
  if (!isTauriDesktop()) return null
  const config = await tauriInvoke<DesktopBackendConfig>('resolve_lock_conflict', { action })
  setDesktopBackendConfig(config)
  return config
}

export async function pickDesktopFolder(
  defaultPath?: string,
  title = '选择默认导出文件夹',
): Promise<string | null> {
  if (!isTauriDesktop()) return null
  const selected = await tauriInvoke<string | null>('pick_folder', {
    defaultPath: defaultPath?.trim() || undefined,
    title,
  })
  return selected && selected.trim() ? selected.trim() : null
}

export async function pickDesktopFile(options?: {
  title?: string
  filterName?: string
  extensions?: string[]
}): Promise<string | null> {
  if (!isTauriDesktop()) return null
  const selected = await tauriInvoke<string | null>('pick_file', {
    title: options?.title,
    filterName: options?.filterName,
    extensions: options?.extensions,
  })
  return selected && selected.trim() ? selected.trim() : null
}

export async function openDesktopUrl(url: string): Promise<void> {
  const clean = url.trim()
  if (!clean) return
  if (isTauriDesktop()) {
    await tauriInvoke<void>('open_external_url', { url: clean })
    return
  }
  if (typeof window !== 'undefined') {
    window.open(clean, '_blank', 'noopener,noreferrer')
  }
}

export async function openDesktopPath(path: string, reveal = false): Promise<void> {
  if (!isTauriDesktop()) return
  await tauriInvoke<void>('open_in_file_manager', { path, reveal })
}

export async function quitDesktopApp(): Promise<void> {
  if (!isTauriDesktop()) return
  await tauriInvoke<void>('quit_app')
}
