const guidance = new Map<string, [string, string]>([
  ['browser_fallback', ['已自动切换到浏览器', '网站需要浏览器访问，切换本身无需处理。']],
  ['stealth_fetch', ['已尝试兼容模式', '服务自动调整了访问方式，无需操作。']],
  ['fetch_retry', ['请求遇阻，已安排重试', '若最终失败，请检查网络和原网页。']],
  ['page_skipped', ['已跳过页面', '如需补齐内容，请检查访问权限后重新导入。']],
  ['page_failed', ['页面导入失败', '请确认原网页可以打开，再重试导入。']],
  ['import_failed', ['资料导入失败', '查看下方详情，处理后在「导入任务」中重试。']],
  ['asset_unavailable', ['部分资源无法下载', '请检查正文中的图片或附件是否缺失。']],
  ['file_asset_missing', ['缺少本地附件', '请将引用的附件与文档一起导入。']],
  ['file_asset_invalid', ['附件无法读取', '请检查附件路径和文件格式。']],
  ['file_import_failed', ['文件导入失败', '请检查文件是否完整，再重新导入。']],
  ['filee_failed', ['文件转换失败', '请检查文件格式和转换服务。']],
  ['legacy_snapshot', ['旧版快照读取异常', '如正文显示异常，请重新导入。']],
  ['trash_auto_purge', ['已清理过期回收站资料', '按保留期限自动清理，无需操作。']],
])

export function describeEntry(item: Record<string, unknown>) {
  const code = String(item.code ?? '')
  const message = String(item.message ?? '')
  const level = item.level === 'warn' ? 'warning' : String(item.level ?? 'info')
  let context = item.context
  if (typeof context === 'string') {
    try { context = JSON.parse(context) } catch { context = null }
  }
  const address = context && typeof context === 'object' && 'url' in context ? context.url : item.url
  const url = typeof address === 'string' && address || message.match(/https?:\/\/[^\s，。）」]+/i)?.[0]
  const [summary, advice] = guidance.get(code) ?? [
    level === 'error' ? '发生未识别的错误' : level === 'warning' ? '需要留意的情况' : '运行提示',
    level === 'info' ? '' : '请查看详情并核对对应任务的结果。',
  ]
  const date = String(item.created_at ?? item.createdAt ?? '')
  return {
    id: String(item.id), level, summary, advice, date, url, code, message,
    timestamp: Date.parse(date) || 0,
  }
}

export function taskDate(task: import('../types/library').ImportTask) {
  return task.updatedAt || task.finishedAt || task.startedAt || task.createdAt || ''
}

const formatter = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})

export function formatTime(date: string) {
  const timestamp = Date.parse(date)
  return Number.isFinite(timestamp) ? formatter.format(timestamp) : '时间未知'
}
