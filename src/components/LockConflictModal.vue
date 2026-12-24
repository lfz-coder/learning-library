<script setup lang="ts">
import { computed, ref } from 'vue'
import type { LockConflictInfo } from '../lib/desktopBridge'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  conflict: LockConflictInfo | null
}>()

const emit = defineEmits<{
  action: [choice: 'quit' | 'readonly' | 'force']
}>()

const busyAction = ref<'quit' | 'readonly' | 'force' | null>(null)
const errorText = ref('')

const formattedHeartbeat = computed(() => {
  const raw = props.conflict?.heartbeatAt || props.conflict?.startedAt || ''
  if (!raw) return '刚刚'
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return raw
  return date.toLocaleString('zh-CN', { hour12: false })
})

function choose(action: 'quit' | 'readonly' | 'force') {
  if (busyAction.value) return
  busyAction.value = action
  errorText.value = ''
  emit('action', action)
}

function resetBusy(error?: string) {
  busyAction.value = null
  if (error) errorText.value = error
}

defineExpose({ resetBusy })
</script>

<template>
  <Teleport to="body">
    <div
      v-if="conflict"
      class="lock-conflict-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="lock-conflict-title"
      data-testid="lock-conflict-modal"
    >
      <div class="lock-conflict-card">
        <div class="lock-conflict-head">
          <span class="lock-conflict-icon" aria-hidden="true">
            <AppIcon name="database" :size="18" />
          </span>
          <div>
            <h2 id="lock-conflict-title" class="lock-conflict-title">资料目录正被其他实例使用</h2>
            <p class="lock-conflict-subtitle">
              为防止多设备或同步盘并发写入导致数据库损坏，已暂停自动挂载。
            </p>
          </div>
        </div>

        <dl class="lock-conflict-meta">
          <div class="lock-conflict-row">
            <dt>占用设备</dt>
            <dd>{{ conflict.host }}（{{ conflict.os }}）</dd>
          </div>
          <div v-if="conflict.pid" class="lock-conflict-row">
            <dt>进程 PID</dt>
            <dd><code>{{ conflict.pid }}</code></dd>
          </div>
          <div class="lock-conflict-row">
            <dt>最近心跳</dt>
            <dd>{{ formattedHeartbeat }}</dd>
          </div>
          <div class="lock-conflict-row">
            <dt>资料目录</dt>
            <dd><code class="lock-conflict-path">{{ conflict.dataDir }}</code></dd>
          </div>
        </dl>

        <p v-if="errorText" role="alert" class="lock-conflict-error">{{ errorText }}</p>

        <div class="lock-conflict-actions">
          <button
            type="button"
            class="btn-sm lock-btn-neutral"
            :disabled="busyAction !== null"
            data-testid="lock-conflict-quit"
            @click="choose('quit')"
          >
            {{ busyAction === 'quit' ? '正在退出…' : '取消退出' }}
          </button>
          <button
            type="button"
            class="btn-sm lock-btn-readonly"
            :disabled="busyAction !== null"
            data-testid="lock-conflict-readonly"
            @click="choose('readonly')"
          >
            {{ busyAction === 'readonly' ? '进入只读…' : '只读浏览' }}
          </button>
          <button
            type="button"
            class="btn-primary btn-sm lock-btn-force"
            :disabled="busyAction !== null"
            data-testid="lock-conflict-force"
            @click="choose('force')"
          >
            {{ busyAction === 'force' ? '接管中…' : '强制接管' }}
          </button>
        </div>

        <p class="lock-conflict-footnote">
          提示：若另一台电脑已关闭或 U 盘异常拔出，可选择「强制接管」；若仅需临时查阅资料，建议选择「只读浏览」。
        </p>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.lock-conflict-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(15, 23, 42, 0.34);
  backdrop-filter: blur(6px);
}

.lock-conflict-card {
  width: min(480px, 100%);
  padding: 22px 24px 20px;
  border-radius: 16px;
  background: var(--surface, #ffffff);
  color: var(--ink, #1f2328);
  border: 1px solid var(--border, rgba(15, 23, 42, 0.08));
  box-shadow: 0 18px 48px rgba(15, 23, 42, 0.16);
}

.lock-conflict-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 16px;
}

.lock-conflict-icon {
  flex-shrink: 0;
  width: 36px;
  height: 36px;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--accent, #2563eb) 10%, transparent);
  color: var(--accent, #2563eb);
}

.lock-conflict-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
}

.lock-conflict-subtitle {
  margin: 4px 0 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--ink-soft, #57606a);
}

.lock-conflict-meta {
  margin: 0 0 16px;
  padding: 12px 14px;
  border-radius: 12px;
  background: var(--bg-soft, rgba(15, 23, 42, 0.03));
  border: 1px solid var(--border, rgba(15, 23, 42, 0.06));
  display: grid;
  gap: 8px;
}

.lock-conflict-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 12.5px;
}

.lock-conflict-row dt {
  color: var(--ink-soft, #6e7781);
  flex-shrink: 0;
}

.lock-conflict-row dd {
  margin: 0;
  text-align: right;
  word-break: break-all;
}

.lock-conflict-path {
  font-size: 11.5px;
  opacity: 0.9;
}

.lock-conflict-error {
  margin: 0 0 12px;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12.5px;
  color: #b42318;
  background: rgba(180, 35, 24, 0.08);
}

.lock-conflict-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}

.lock-conflict-footnote {
  margin: 12px 0 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--ink-soft, #6e7781);
}
</style>
