<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import type { SourceConfig, SourceInput } from '../types/library'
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

// "file" is never user-selectable; it only appears when editing an uploaded source.
const kindOptions = computed<Array<{ value: SourceConfig['kind']; label: string }>>(() => {
  const options: Array<{ value: SourceConfig['kind']; label: string }> = [
    { value: 'book', label: '书籍' },
    { value: 'course', label: '课程' },
    { value: 'website', label: '网站' },
  ]
  return seed?.kind === 'file' ? [...options, { value: 'file', label: '文件' }] : options
})
const form = reactive({
  name: props.cloneFrom ? `${props.cloneFrom.name}（新副本）` : (seed?.name ?? ''),
  homepage: seed?.homepage ?? '',
  description: seed?.description ?? '',
  kind: (seed?.kind ?? 'website') as SourceConfig['kind'],
  crawlPattern: seed?.crawlPattern ?? '',
  adapter: seed?.adapter ?? 'auto',
  pageConcurrency: seed?.pageConcurrency ?? 4,
  rateLimit: seed?.rateLimit ?? 0,
  timeout: seed?.timeout ?? 25,
  retries: seed?.retries ?? 2,
  proxy: seed?.proxy ?? '',
  importMode: seed?.importMode ?? 'auto',
  browserProfile: seed?.browserProfile ?? '',
})

const saving = ref(false)
const error = ref('')
const nameInput = ref<HTMLInputElement>()

function focusName() {
  nameInput.value?.focus({ preventScroll: true })
}

defineExpose({ focusName })

async function submit() {
  if (saving.value) return
  saving.value = true
  error.value = ''
  try {
    const payload: SourceInput = (props.lockedImport || props.importing) && props.source
      ? {
          name: form.name.trim(),
          kind: form.kind,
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
        }
      : {
          ...form,
          name: form.name.trim(),
          homepage: form.homepage.trim(),
          description: form.description.trim(),
          crawlPattern: form.crawlPattern.trim(),
          adapter: form.adapter.trim() || 'auto',
          proxy: form.proxy.trim(),
          importMode: form.importMode,
          browserProfile: form.browserProfile.trim(),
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
      当前正在导入，可修改名称、类型和简介。
    </p>
    <p v-else-if="lockedImport" class="source-lock-tip">
      此资料源已存为本地副本，仅支持修改名称、类型与简介（绝不覆盖原有章节和笔记）；如需换源或重新抓取，请使用「另存为新副本」。
    </p>
    <p v-else-if="cloneFrom" class="source-lock-tip">
      正在基于「{{ cloneFrom.name }}」创建全新独立副本，原资料源及所有笔记、便利贴保持不变。
    </p>

    <div class="source-form-grid">
      <label>资料源名称<input ref="nameInput" v-model="form.name" required placeholder="例如：动手学深度学习 / 个人笔记本" /></label>
      <label>
        类型
        <AppSelect v-model="form.kind" aria-label="类型" :options="kindOptions" />
      </label>
    </div>

    <label>
      在线地址（{{ importing || lockedImport ? '已锁定' : '可选，留空则为纯本地自建资料库' }}）
      <input v-model="form.homepage" type="url" :disabled="importing || lockedImport" placeholder="https://example.com" />
    </label>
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
      <button type="submit" class="btn-primary" :disabled="saving">
        {{ cloneFrom ? '创建新副本' : '保存资料源' }}
      </button>
    </div>
  </form>
</template>
