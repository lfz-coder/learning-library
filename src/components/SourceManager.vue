<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch, type ComponentPublicInstance } from 'vue'
import SourceForm from './SourceForm.vue'
import AppIcon from './AppIcon.vue'
import AppActionMenu, { type ActionMenuItem } from './AppActionMenu.vue'
import { useConfirm } from '../composables/useConfirm'
import { useToast } from '../composables/useToast'
import { acceptFromSources, defaultUploadTarget } from '../lib/convertFormats'
import { downloadExport, exportSourceUrl } from '../lib/exportDownload'
import { fetchFrameworks } from '../lib/convertApi'
import { activeImports, canRetryImport, latestImports, statusLabels } from '../lib/importStatus'
import type { ImportTask, SourceConfig, SourceInput } from '../types/library'

const props = defineProps<{
  sources: SourceConfig[]
  tasks: ImportTask[]
  activeId: string
  isBusy: (sourceId: string) => boolean
  saveSource: (input: SourceInput, source?: SourceConfig) => Promise<void>
  /** Source extensions accepted by the converter; empty hides the upload entry. */
  convertSources?: string[]
  uploadFiles?: (files: File[], target: 'html' | 'md' | ((file: File) => 'html' | 'md')) => Promise<ImportTask[]>
}>()

const { showToast } = useToast()
const exportingKey = ref('')
const frameworkPrompt = ref<{ source: SourceConfig; format: 'zip' | 'md'; frameworks: string[] } | null>(null)
const uploadInput = ref<HTMLInputElement>()
const uploading = ref(false)
const uploadAccept = computed(() => acceptFromSources(props.convertSources ?? []))
const canUpload = computed(() => !!props.uploadFiles && (props.convertSources?.length ?? 0) > 0)

async function exportSource(source: SourceConfig, format: 'zip' | 'md', framework?: string) {
  // The manager has its own export menu, so mirror the selector used by the
  // ConvertDonut instead of allowing a multi-framework request to fail after
  // the browser has already started a download.
  if (format === 'md' && framework === undefined) {
    try {
      const frameworks = await fetchFrameworks(source.id)
      if (frameworks.length >= 2) {
        frameworkPrompt.value = { source, format, frameworks }
        return
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : '读取导出范围失败', 'error')
      return
    }
  }
  const key = `${source.id}:${format}`
  if (exportingKey.value) return
  exportingKey.value = key
  try {
    const fallback = `${source.name || source.id}.${format}`
    const filename = await downloadExport(exportSourceUrl(source.id, format, framework), fallback)
    showToast(`已导出 ${filename}`, 'success')
  } catch (e) {
    showToast(e instanceof Error ? e.message : '导出资料源失败', 'error')
  } finally {
    exportingKey.value = ''
  }
}

function chooseFramework(framework?: string) {
  const pending = frameworkPrompt.value
  if (!pending) return
  frameworkPrompt.value = null
  void exportSource(pending.source, pending.format, framework ?? 'all')
}

const activeTasks = computed(() => activeImports(props.tasks))
const latestTasks = computed(() => latestImports(props.tasks))
const importedIds = computed(() => new Set(props.tasks.filter(t => t.status === 'succeeded').map(t => t.sourceId)))

function isImported(source: SourceConfig) {
  return !!source.imported || importedIds.value.has(source.id)
}

function resumeTaskId(sourceId: string) {
  const task = latestTasks.value.get(sourceId)
  return task && canRetryImport(task) ? task.id : undefined
}

function importSource(sourceId: string) {
  const taskId = resumeTaskId(sourceId)
  if (taskId) emit('retry', taskId)
  else emit('import', sourceId)
}

async function downloadBackup() {
  try {
    const res = await fetch('/api/backup')
    if (!res.ok) throw new Error('备份失败')
    const data = await res.json()
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `learning-library-backup-${new Date().toISOString().slice(0, 10)}.json`
    link.click()
    URL.revokeObjectURL(url)
    showToast('已导出全库数据 (JSON)', 'success')
  } catch {
    showToast('导出全库数据失败，请确认本地服务正在运行', 'error')
  }
}

const emit = defineEmits<{
  select: [id: string]
  remove: [id: string]
  import: [sourceId: string]
  retry: [taskId: string]
  cancel: [sourceId: string]
  restored: []
  uploaded: [sourceId: string]
}>()

async function onUploadPicked(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (!files.length || !props.uploadFiles) return
  uploading.value = true
  try {
    const created = await props.uploadFiles(files, defaultUploadTarget)
    if (created[0]?.sourceId) emit('uploaded', created[0].sourceId)
  } catch (e) {
    showToast(e instanceof Error ? e.message : '上传文件失败', 'error')
  } finally {
    uploading.value = false
  }
}

const { confirm } = useConfirm()
const form = ref<{ mode: 'new' | 'edit' | 'clone'; source?: SourceConfig } | null>(null)
const search = ref('')
const backupInput = ref<HTMLInputElement>()
const restoring = ref(false)

async function onBackupFilePicked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    const parsed = JSON.parse(await file.text()) as Record<string, unknown>
    const srcCount = Array.isArray(parsed.sources) ? parsed.sources.length : 0
    const archivedCount = Array.isArray(parsed.archivedSources) ? parsed.archivedSources.length : 0
    const chCount = Array.isArray(parsed.chapterEdits) ? parsed.chapterEdits.length : 0
    const noteCount = Array.isArray(parsed.notes) ? parsed.notes.length : 0
    const stateCount = Array.isArray(parsed.readingStates) ? parsed.readingStates.length : 0
    if (!srcCount && !archivedCount && !chCount && !noteCount && !stateCount) {
      showToast('所选 JSON 文件不包含有效的备份数据', 'error')
      return
    }
    const ok = await confirm({
      title: '从 JSON 备份恢复',
      message: `即将恢复：${srcCount} 个资料源、${archivedCount} 个回收站资料源、${chCount} 篇章节改动、${stateCount} 条笔记与进度、${noteCount} 条原文便利贴。同 ID 的资料源、章节改动、笔记与进度会被备份内容覆盖，其他已有资料保持不变。确定继续吗？`,
      confirmText: '确认恢复',
    })
    if (!ok) return
    restoring.value = true
    const res = await fetch('/api/backup/restore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(parsed),
    })
    const result = await res.json().catch(() => null)
    if (!res.ok) throw new Error(result?.error || '恢复失败')
    const r = result?.restored ?? {}
    showToast(
      `恢复成功：${r.sources ?? 0} 个资料源、${r.chapters ?? 0} 篇章节、${r.states ?? 0} 条笔记与进度、${r.notes ?? 0} 条便利贴`,
      'success',
    )
    emit('restored')
  } catch (e) {
    showToast(e instanceof Error ? e.message : '读取或恢复备份文件失败', 'error')
  } finally {
    restoring.value = false
  }
}

const kindLabels: Record<SourceConfig['kind'], string> = {
  book: '书籍',
  course: '课程',
  website: '网站',
  file: '文件',
}

const matches = computed(() =>
  props.sources.filter(s =>
    (s.name + ' ' + s.description).toLocaleLowerCase().includes(search.value.trim().toLocaleLowerCase()),
  ),
)

const contentEls = new Map<string, HTMLElement>()
const overflowingIds = ref<Set<string>>(new Set())
let resizeObserver: ResizeObserver | null = null

function isContentOverflowing(el: HTMLElement): boolean {
  return el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1
}

function updateOverflow(id: string, el: HTMLElement) {
  const overflowing = isContentOverflowing(el)
  const had = overflowingIds.value.has(id)
  if (overflowing === had) return
  const next = new Set(overflowingIds.value)
  if (overflowing) next.add(id)
  else next.delete(id)
  overflowingIds.value = next
}

function measureAllOverflows() {
  let changed = false
  const next = new Set(overflowingIds.value)
  for (const [id, el] of contentEls) {
    const overflowing = isContentOverflowing(el)
    if (overflowing !== next.has(id)) {
      changed = true
      if (overflowing) next.add(id)
      else next.delete(id)
    }
  }
  for (const id of Array.from(next)) {
    if (!contentEls.has(id)) {
      next.delete(id)
      changed = true
    }
  }
  if (changed) overflowingIds.value = next
}

function setContentRef(id: string, el: Element | ComponentPublicInstance | null) {
  const prev = contentEls.get(id)
  if (prev && prev !== el) {
    resizeObserver?.unobserve(prev)
    contentEls.delete(id)
  }
  if (el instanceof HTMLElement) {
    contentEls.set(id, el)
    resizeObserver?.observe(el)
    updateOverflow(id, el)
  } else if (prev && overflowingIds.value.has(id)) {
    const next = new Set(overflowingIds.value)
    next.delete(id)
    overflowingIds.value = next
  }
}

onMounted(() => {
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(entries => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement
        const id = el.dataset.sourceId
        if (id) updateOverflow(id, el)
      }
    })
    for (const el of contentEls.values()) {
      resizeObserver.observe(el)
    }
  }
  measureAllOverflows()
  if (typeof document !== 'undefined' && 'fonts' in document) {
    void (document as Document & { fonts: FontFaceSet }).fonts.ready.then(() => {
      measureAllOverflows()
    })
  }
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
  contentEls.clear()
})

watch(
  () =>
    matches.value
      .map(s => `${s.id}\0${s.name}\0${s.description ?? ''}\0${s.homepage ?? ''}\0${props.isBusy(s.id) ? 1 : 0}`)
      .join('\n'),
  () => {
    measureAllOverflows()
  },
  { flush: 'post' },
)

async function archive(source: SourceConfig) {
  const ok = await confirm({
    title: '移入回收站',
    message: '将「' + source.name + '」移入回收站？恢复后可以继续阅读原章节和笔记。',
    confirmText: '移入回收站',
    danger: true,
  })
  if (ok) {
    form.value = null
    emit('remove', source.id)
  }
}

const backupMenuItems = computed<ActionMenuItem[]>(() => [
  {
    id: 'export-json',
    label: '导出全库数据 (JSON)',
    description: '含资料源配置、自建章节、学习进度与便利贴（不含离线快照与图片）',
    icon: 'download',
    onSelect: () => void downloadBackup(),
  },
  {
    id: 'restore-json',
    label: '从 JSON 备份恢复',
    description: '仅支持上方导出的 .json 备份文件',
    icon: 'rotate-ccw',
    disabled: restoring.value,
    onSelect: () => backupInput.value?.click(),
  },
])

const addMenuItems = computed<ActionMenuItem[]>(() => [
  {
    id: 'new-source',
    label: '新建在线 / 空白资料源',
    description: '输入在线网址抓取，或创建本地空白资料源',
    icon: 'book',
    onSelect: () => { form.value = { mode: 'new' } },
  },
  {
    id: 'upload-local',
    label: uploading.value ? '上传中…' : '上传本地文档',
    description: '将文档导入为独立新资料源（支持 PDF / DOCX / EPUB / MD / HTML）',
    icon: 'upload',
    disabled: uploading.value,
    onSelect: () => uploadInput.value?.click(),
  },
])

function exportMenuItems(s: SourceConfig): ActionMenuItem[] {
  return [
    {
      id: 'zip',
      label: exportingKey.value === `${s.id}:zip` ? '正在打包 ZIP…' : '导出离线知识包 (ZIP)',
      description: '保留目录层级、本地图片与全部笔记',
      icon: 'folder',
      disabled: !!exportingKey.value,
      onSelect: () => void exportSource(s, 'zip'),
    },
    {
      id: 'md',
      label: exportingKey.value === `${s.id}:md` ? '正在生成 MD…' : '导出单文件合集 (MD)',
      description: '整本合并为单份 Markdown，适合打印或给 AI',
      icon: 'file-text',
      disabled: !!exportingKey.value,
      onSelect: () => void exportSource(s, 'md'),
    },
  ]
}

function moreMenuItems(s: SourceConfig): ActionMenuItem[] {
  const items: ActionMenuItem[] = [
    {
      id: 'edit',
      label: '编辑资料源',
      description: isImported(s) ? '修改名称、类型与简介' : '修改名称、地址与抓取参数',
      icon: 'edit',
      onSelect: () => { form.value = { mode: 'edit', source: s } },
    },
  ]
  if (isImported(s)) {
    items.push({
      id: 'clone',
      label: '另存为新副本',
      description: '基于原配置新建独立副本，不覆盖当前笔记',
      icon: 'copy',
      onSelect: () => { form.value = { mode: 'clone', source: s } },
    })
  } else if (s.homepage && !props.isBusy(s.id) && resumeTaskId(s.id)) {
    items.push({
      id: 'restart',
      label: '重新导入',
      description: '创建新任务，从头抓取章节',
      icon: 'rotate-ccw',
      onSelect: () => emit('import', s.id),
    })
  } else if (s.kind === 'file' && canUpload.value && !props.isBusy(s.id)) {
    items.push({
      id: 'reupload',
      label: '重新上传文件',
      description: '上传新文件并生成新的资料源',
      icon: 'upload',
      onSelect: () => uploadInput.value?.click(),
    })
  }
  items.push({
    id: 'delete',
    label: '删除资料源',
    description: '移入回收站，可随时恢复',
    icon: 'trash',
    danger: true,
    dividerBefore: true,
    onSelect: () => void archive(s),
  })
  return items
}
</script>
<template>
  <section class="source-manager">
    <div class="source-toolbar">
      <div class="search-box" style="max-width: 280px">
        <AppIcon name="search" :size="14" />
        <input
          v-model="search"
          type="search"
          class="module-search"
          aria-label="搜索资料源"
          placeholder="搜索资料源…"
        />
      </div>
      <div class="manage-actions">
        <AppActionMenu
          :items="backupMenuItems"
          icon="database"
          :label="restoring ? '恢复中…' : '数据备份'"
          aria-label="数据备份"
          title="导出全库数据 (JSON) 或从 JSON 备份恢复"
          variant="ghost"
          size="md"
          :menu-width="290"
          align="right"
          show-chevron
          :disabled="restoring"
        />
        <input ref="backupInput" type="file" accept="application/json,.json" style="display: none" @change="onBackupFilePicked" />

        <AppActionMenu
          v-if="canUpload"
          :items="addMenuItems"
          icon="plus"
          :label="uploading ? '上传中…' : '添加资料'"
          aria-label="添加资料"
          title="新建在线 / 空白资料源，或上传本地文档"
          variant="primary"
          size="md"
          :menu-width="280"
          align="right"
          show-chevron
          :disabled="uploading"
        />
        <button
          v-else
          type="button"
          class="btn-primary add-source"
          @click="form = { mode: 'new' }"
        >
          <AppIcon name="plus" :size="14" />
          <span>添加资料</span>
        </button>
        <input
          v-if="canUpload"
          ref="uploadInput"
          type="file"
          multiple
          :accept="uploadAccept"
          style="display: none"
          @change="onUploadPicked"
        />
      </div>
    </div>

    <div class="source-scroll">
      <SourceForm
        v-if="form"
        :key="form.mode + ':' + (form.source?.id || 'new')"
        :source="form.mode === 'edit' ? form.source : undefined"
        :clone-from="form.mode === 'clone' ? form.source : undefined"
        :locked-import="form.mode === 'edit' && !!form.source && isImported(form.source)"
        :importing="form.mode === 'edit' && !!form.source && isBusy(form.source.id)"
        :save="saveSource"
        @close="form = null"
      />

      <div class="source-grid">
        <article
          v-for="s in matches"
          :key="s.id"
          class="source-card source"
          :class="{ active: s.id === activeId }"
        >
          <div
            :ref="el => setContentRef(s.id, el)"
            :data-source-id="s.id"
            class="source-card-content"
            :class="{ 'is-overflowing': overflowingIds.has(s.id) }"
          >
            <div class="source-card-head">
              <strong class="source-card-title" :title="s.name">{{ s.name }}</strong>
              <div class="source-card-badges">
                <span
                  v-if="isImported(s) && !isBusy(s.id)"
                  class="status-pill"
                  data-status="succeeded"
                  title="已存为独立本地副本，防止重复导入覆盖笔记与便利贴"
                >
                  ✓ 本地副本
                </span>
                <span class="kind-tag">{{ kindLabels[s.kind] }}</span>
              </div>
            </div>
            <p v-if="s.description" class="source-card-desc" :title="s.description">{{ s.description }}</p>
            <div v-if="s.homepage" class="source-card-url" :title="s.homepage">{{ s.homepage }}</div>
          </div>

          <div v-if="isBusy(s.id)" class="source-import-live" aria-live="polite">
            <div class="source-import-head">
              <span class="manage-actions" style="gap: 6px">
                <span class="spinner" aria-hidden="true" />
                <strong>{{ statusLabels[activeTasks.get(s.id)?.status ?? 'queued'] }}</strong>
              </span>
              <b>{{ activeTasks.get(s.id)?.progress ?? 0 }}%</b>
            </div>
            <div class="progress-track">
              <div
                class="progress-bar-inner animated"
                :style="{ width: Math.max(8, Math.min(100, activeTasks.get(s.id)?.progress ?? 8)) + '%' }"
              />
            </div>
            <small v-if="activeTasks.get(s.id)?.message" class="source-import-msg">{{ activeTasks.get(s.id)?.message }}</small>
          </div>

          <div class="source-card-footer">
            <div class="source-card-primary">
              <button
                type="button"
                class="btn-sm"
                :class="s.id === activeId ? 'btn-primary' : ''"
                @click="form = null; emit('select', s.id)"
              >
                {{ s.id === activeId ? '当前阅读中' : '切换阅读' }}
              </button>
              <button
                v-if="isBusy(s.id)"
                type="button"
                class="btn-sm"
                :disabled="!activeTasks.has(s.id) || activeTasks.get(s.id)?.status === 'cancelling'"
                @click="emit('cancel', s.id)"
              >
                取消导入
              </button>
              <button
                v-else-if="!isImported(s) && s.homepage"
                type="button"
                class="btn-sm"
                @click="importSource(s.id)"
              >
                {{ resumeTaskId(s.id) ? '继续导入' : '开始在线导入' }}
              </button>
            </div>

            <div class="source-card-secondary">
              <AppActionMenu
                :items="exportMenuItems(s)"
                icon="download"
                aria-label="导出资料源"
                title="导出资料源（ZIP / 合集 MD）"
                variant="icon"
                align="right"
              />
              <AppActionMenu
                :items="moreMenuItems(s)"
                icon="more"
                aria-label="更多操作"
                title="编辑、另存为新副本或删除"
                variant="icon"
                align="right"
              />
            </div>
          </div>
        </article>
      </div>
    </div>

    <div v-if="frameworkPrompt" class="modal-backdrop" role="presentation" @click.self="frameworkPrompt = null">
      <div class="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="source-framework-title">
        <h3 id="source-framework-title">选择导出范围</h3>
        <p>该资料源包含多个框架版本，请选择要导出的内容。</p>
        <div class="manage-actions" role="group" aria-label="导出范围">
          <button type="button" class="btn-primary" @click="chooseFramework()">全部版本</button>
          <button
            v-for="name in frameworkPrompt.frameworks"
            :key="name"
            type="button"
            class="btn-ghost"
            @click="chooseFramework(name)"
          >{{ name }}</button>
          <button type="button" class="btn-ghost" @click="frameworkPrompt = null">取消</button>
        </div>
      </div>
    </div>
  </section>
</template>
