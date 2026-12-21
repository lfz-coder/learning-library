<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api } from '../lib/request'
import { useConfirm } from '../composables/useConfirm'
import { useToast } from '../composables/useToast'
import AppIcon from './AppIcon.vue'

interface McpToolDescriptor {
  name: string
  category: string
  description: string
  inputSchema?: Record<string, unknown>
}

interface McpConfigPayload {
  enabled: boolean
  token: string
  tokenUpdatedAt: string | null
  lastUsedAt: string | null
  callCount: number
  endpointUrl: string
  stdioCommand: string
  projectDir?: string
  tools: McpToolDescriptor[]
}

type SnippetMode = 'http' | 'stdio'

const CATEGORY_ORDER = ['sources', 'chapters', 'annotations', 'review', 'media_io']
const CATEGORY_META: Record<string, { label: string; summary: string }> = {
  sources: { label: '知识库与书架管理', summary: '资料源创建更新、书架分组、置顶常读、归档恢复与回收站' },
  chapters: { label: '章节与批量生成', summary: '目录树查询、全文检索、单章读写与批量建树' },
  annotations: { label: '笔记、标注、挖空与书签', summary: '学习进度、章节笔记、四色高亮、标签与挖空复习' },
  review: { label: '复习调度与生词本', summary: '今日到期复习队列、SM-2 评分推进、批量标注与生词本管理' },
  media_io: { label: '媒体、导入、导出与规范', summary: '资源上传、网页抓取导入、Markdown 导出与写作规范' },
}

const { confirm } = useConfirm()
const { showToast } = useToast()

const config = ref<McpConfigPayload | null>(null)
const loading = ref(true)
const saving = ref(false)
const rotating = ref(false)
const loadError = ref('')
const revealToken = ref(false)
const snippetMode = ref<SnippetMode>('http')
const copiedKey = ref<'' | 'endpoint' | 'token' | 'snippet'>('')
const expandedGroups = ref<Record<string, boolean>>({ sources: true })

let copyTimer: number | undefined

function maskToken(token: string): string {
  if (!token) return ''
  const prefix = token.startsWith('ll_mcp_') ? 'll_mcp_' : token.slice(0, 6)
  const tail = token.length > prefix.length + 6 ? token.slice(-6) : ''
  return `${prefix}••••••••••••${tail}`
}

const displayToken = computed(() => {
  const token = config.value?.token || ''
  return revealToken.value ? token : maskToken(token)
})

function buildSnippet(token: string): string {
  const endpoint = config.value?.endpointUrl || 'http://127.0.0.1:8787/mcp'
  if (snippetMode.value === 'http') {
    return JSON.stringify(
      {
        mcpServers: {
          'learning-library': {
            url: endpoint,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      },
      null,
      2,
    )
  }
  const cwd = config.value?.projectDir || '/path/to/learning-library'
  const parts = (config.value?.stdioCommand || 'python3 -m server.mcp_stdio').trim().split(/\s+/)
  const command = parts[0] || 'python3'
  const args = parts.length > 1 ? parts.slice(1) : ['-m', 'server.mcp_stdio']
  return JSON.stringify(
    {
      mcpServers: {
        'learning-library': {
          command,
          args,
          cwd,
          env: {
            PYTHONPATH: cwd,
            LEARNING_LIBRARY_URL: endpoint,
            LEARNING_LIBRARY_MCP_TOKEN: token,
          },
        },
      },
    },
    null,
    2,
  )
}

const previewSnippet = computed(() => buildSnippet(displayToken.value))
const copyableSnippet = computed(() => buildSnippet(config.value?.token || ''))

interface ToolGroup {
  key: string
  label: string
  summary: string
  tools: McpToolDescriptor[]
}

const toolGroups = computed<ToolGroup[]>(() => {
  const list = config.value?.tools || []
  const map = new Map<string, McpToolDescriptor[]>()
  for (const tool of list) {
    const key = tool.category || 'other'
    const bucket = map.get(key)
    if (bucket) bucket.push(tool)
    else map.set(key, [tool])
  }
  const keys = Array.from(map.keys()).sort((a, b) => {
    const ia = CATEGORY_ORDER.indexOf(a)
    const ib = CATEGORY_ORDER.indexOf(b)
    if (ia >= 0 && ib >= 0) return ia - ib
    if (ia >= 0) return -1
    if (ib >= 0) return 1
    return a.localeCompare(b)
  })
  return keys.map(key => {
    const meta = CATEGORY_META[key]
    return {
      key,
      label: meta?.label || key,
      summary: meta?.summary || '扩展工具集',
      tools: map.get(key) || [],
    }
  })
})

const allExpanded = computed(() =>
  toolGroups.value.length > 0 && toolGroups.value.every(group => Boolean(expandedGroups.value[group.key])),
)

function toggleGroup(key: string) {
  expandedGroups.value = {
    ...expandedGroups.value,
    [key]: !expandedGroups.value[key],
  }
}

function toggleAllGroups() {
  const next = !allExpanded.value
  const map: Record<string, boolean> = {}
  for (const group of toolGroups.value) {
    map[group.key] = next
  }
  expandedGroups.value = map
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '尚未调用'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

async function copyText(text: string, key: 'endpoint' | 'token' | 'snippet', label: string) {
  if (!text) return
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    } else {
      throw new Error('Clipboard API unavailable')
    }
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    document.execCommand('copy')
    document.body.removeChild(area)
  }
  copiedKey.value = key
  if (copyTimer) window.clearTimeout(copyTimer)
  copyTimer = window.setTimeout(() => {
    if (copiedKey.value === key) copiedKey.value = ''
  }, 1800)
  showToast(`已复制${label}`, 'success')
}

async function fetchConfig(silent = false) {
  if (!silent) loading.value = true
  loadError.value = ''
  try {
    config.value = await api<McpConfigPayload>('/api/mcp/config')
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : '加载 MCP 配置失败'
  } finally {
    loading.value = false
  }
}

async function toggleEnabled() {
  if (!config.value || saving.value) return
  const next = !config.value.enabled
  saving.value = true
  try {
    config.value = await api<McpConfigPayload>('/api/mcp/config', 'PUT', { enabled: next })
    showToast(next ? '已启用 MCP 服务' : '已停用 MCP 服务', next ? 'success' : 'info')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '更新 MCP 服务状态失败', 'error')
  } finally {
    saving.value = false
  }
}

async function handleRotateToken() {
  if (!config.value || rotating.value) return
  const ok = await confirm({
    title: '重新生成访问密钥',
    message: '重新生成后旧密钥将立即失效，已连接的 AI 客户端需同步更新。',
    confirmText: '重新生成',
    danger: true,
  })
  if (!ok) return
  rotating.value = true
  try {
    config.value = await api<McpConfigPayload>('/api/mcp/token/rotate', 'POST', {})
    revealToken.value = true
    showToast('已重新生成访问密钥，旧密钥已失效', 'success')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '重新生成密钥失败', 'error')
  } finally {
    rotating.value = false
  }
}

onMounted(() => {
  void fetchConfig()
})

onBeforeUnmount(() => {
  if (copyTimer) window.clearTimeout(copyTimer)
})
</script>

<template>
  <section class="mcp-panel" aria-label="MCP 服务配置">
    <p v-if="loadError" class="mcp-error" role="alert">
      <span>{{ loadError }}</span>
      <button type="button" class="btn-sm" @click="fetchConfig()">重试</button>
    </p>

    <div v-else-if="loading && !config" class="mcp-loading">
      <span class="spinner" aria-hidden="true" />
      <span>正在加载 MCP 服务配置…</span>
    </div>

    <template v-else-if="config">
      <!-- 1. Service Status & Master Switch Card -->
      <article class="mcp-card">
        <div class="mcp-card-head">
          <div class="mcp-card-title-group">
            <div class="mcp-title-row">
              <h3>MCP 服务状态</h3>
              <span class="mcp-status-badge" :class="{ 'is-active': config.enabled }" role="status">
                <span class="mcp-status-dot" aria-hidden="true" />
                <span>{{ config.enabled ? '运行中' : '已停用' }}</span>
              </span>
            </div>
            <p class="mcp-card-sub">
              允许 Claude、Cursor、Orca、Antigravity 等 AI 客户端通过标准 MCP 协议读写本地知识库。
            </p>
          </div>

          <div class="mcp-switch-wrap">
            <button
              type="button"
              role="switch"
              class="mcp-switch"
              :class="{ 'is-on': config.enabled }"
              :aria-checked="config.enabled"
              aria-label="启用 MCP 服务"
              :disabled="saving"
              @click="toggleEnabled"
            >
              <span class="mcp-switch-thumb" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div class="mcp-endpoint-row">
          <span class="mcp-field-label">端点地址</span>
          <code class="mcp-mono-field">{{ config.endpointUrl }}</code>
          <button
            type="button"
            class="btn-sm"
            aria-label="复制端点地址"
            @click="copyText(config.endpointUrl, 'endpoint', '端点地址')"
          >
            <AppIcon :name="copiedKey === 'endpoint' ? 'check' : 'copy'" :size="13" />
            <span>{{ copiedKey === 'endpoint' ? '已复制' : '复制' }}</span>
          </button>
        </div>

        <div class="mcp-stats-row">
          <span class="mcp-stat-item">
            <span class="mcp-stat-label">累计调用</span>
            <strong class="mcp-stat-value">{{ config.callCount }} 次</strong>
          </span>
          <span class="mcp-stat-dot" aria-hidden="true">·</span>
          <span class="mcp-stat-item">
            <span class="mcp-stat-label">最近调用</span>
            <span class="mcp-stat-value">{{ formatTime(config.lastUsedAt) }}</span>
          </span>
          <button
            type="button"
            class="btn-ghost btn-sm mcp-refresh-btn"
            aria-label="刷新 MCP 状态"
            @click="fetchConfig(true)"
          >
            <AppIcon name="refresh" :size="13" />
            <span>刷新</span>
          </button>
        </div>
      </article>

      <!-- 2. Bearer Token Management Card -->
      <article class="mcp-card">
        <div class="mcp-card-head">
          <div class="mcp-card-title-group">
            <h3>访问密钥（Bearer Token）</h3>
            <p class="mcp-card-sub">
              所有 <code>/mcp</code> 请求均需携带此密钥（支持 <code>Authorization: Bearer</code> 或 <code>X-API-Key</code>）。
            </p>
          </div>
        </div>

        <div class="mcp-token-row">
          <code class="mcp-mono-field mcp-token-value" data-testid="mcp-token-value">{{ displayToken }}</code>
          <div class="mcp-token-actions">
            <button
              type="button"
              class="btn-sm"
              @click="revealToken = !revealToken"
            >
              <AppIcon :name="revealToken ? 'eye-off' : 'eye'" :size="13" />
              <span>{{ revealToken ? '隐藏' : '显示' }}</span>
            </button>
            <button
              type="button"
              class="btn-sm"
              @click="copyText(config.token, 'token', '访问密钥')"
            >
              <AppIcon :name="copiedKey === 'token' ? 'check' : 'copy'" :size="13" />
              <span>{{ copiedKey === 'token' ? '已复制' : '复制密钥' }}</span>
            </button>
            <button
              type="button"
              class="btn-danger btn-sm"
              :disabled="rotating"
              @click="handleRotateToken"
            >
              <AppIcon name="rotate-ccw" :size="13" />
              <span>重新生成密钥</span>
            </button>
          </div>
        </div>

        <div v-if="config.tokenUpdatedAt" class="mcp-meta-hint">
          密钥更新于 {{ formatTime(config.tokenUpdatedAt) }}
        </div>
      </article>

      <!-- 3. One-Click Client Config Snippet Card -->
      <article class="mcp-card">
        <div class="mcp-card-head mcp-snippet-head">
          <div class="mcp-card-title-group">
            <h3>一键接入客户端配置</h3>
            <p class="mcp-card-sub">
              粘贴到 Claude Desktop、Cursor、Orca 或 Antigravity 的 MCP 配置文件即可连通。
            </p>
          </div>

          <div class="segmented mcp-segmented" role="tablist" aria-label="接入方式">
            <button
              type="button"
              role="tab"
              :class="{ active: snippetMode === 'http' }"
              :aria-selected="snippetMode === 'http'"
              @click="snippetMode = 'http'"
            >
              Streamable HTTP（推荐）
            </button>
            <button
              type="button"
              role="tab"
              :class="{ active: snippetMode === 'stdio' }"
              :aria-selected="snippetMode === 'stdio'"
              @click="snippetMode = 'stdio'"
            >
              Stdio 本地桥接
            </button>
          </div>
        </div>

        <div class="mcp-code-wrap">
          <button
            type="button"
            class="btn-sm mcp-code-copy"
            @click="copyText(copyableSnippet, 'snippet', ' JSON 配置（已填入完整密钥）')"
          >
            <AppIcon :name="copiedKey === 'snippet' ? 'check' : 'copy'" :size="13" />
            <span>{{ copiedKey === 'snippet' ? '已复制' : '复制 JSON 配置' }}</span>
          </button>
          <pre class="mcp-code-block"><code data-testid="mcp-snippet-code">{{ previewSnippet }}</code></pre>
        </div>

        <div class="mcp-meta-hint">
          {{ revealToken ? '当前已展示完整密钥，请妥善保管配置文件。' : '预览已自动脱敏；点击「复制 JSON 配置」时会自动填入完整真实密钥。' }}
        </div>
      </article>

      <!-- 4. Live-Synced MCP Tool Catalog Card -->
      <article class="mcp-card">
        <div class="mcp-card-head">
          <div class="mcp-card-title-group">
            <div class="mcp-title-row">
              <h3>可用 MCP 工具目录</h3>
              <span class="dialog-tab-badge">{{ config.tools.length }}</span>
            </div>
            <p class="mcp-card-sub">
              实时同步自本地 MCP 服务端工具注册表，后续新增能力将自动在此展示。
            </p>
          </div>

          <button type="button" class="btn-ghost btn-sm" @click="toggleAllGroups">
            {{ allExpanded ? '收起全部' : '展开全部' }}
          </button>
        </div>

        <div class="mcp-tool-groups">
          <section
            v-for="group in toolGroups"
            :key="group.key"
            class="mcp-tool-group"
            :class="{ 'is-open': expandedGroups[group.key] }"
          >
            <button
              type="button"
              class="mcp-tool-group-trigger"
              :aria-expanded="Boolean(expandedGroups[group.key])"
              @click="toggleGroup(group.key)"
            >
              <AppIcon
                :name="expandedGroups[group.key] ? 'chevron-down' : 'chevron-right'"
                :size="14"
              />
              <span class="mcp-tool-group-title">{{ group.label }}</span>
              <span class="mcp-tool-group-desc">{{ group.summary }}</span>
              <span class="mcp-tool-group-count">{{ group.tools.length }} 个</span>
            </button>

            <div v-if="expandedGroups[group.key]" class="mcp-tool-list">
              <div v-for="tool in group.tools" :key="tool.name" class="mcp-tool-row">
                <code class="mcp-tool-name">{{ tool.name }}</code>
                <span class="mcp-tool-desc">{{ tool.description }}</span>
              </div>
            </div>
          </section>
        </div>
      </article>
    </template>
  </section>
</template>
