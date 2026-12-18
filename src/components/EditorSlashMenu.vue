<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import AppIcon, { type IconName } from './AppIcon.vue'

export interface SlashCommandItem {
  id: string
  label: string
  description: string
  category: '基础排版' | '学习结构块' | '图表与媒体'
  icon?: IconName
  glyph?: string
  keywords: string[]
}

const SLASH_COMMANDS: SlashCommandItem[] = [
  {
    id: 'h1',
    label: '一级标题',
    description: '章节大标题 (H1)',
    category: '基础排版',
    glyph: 'H1',
    keywords: ['h1', 'heading1', 'biaoti1', 'yiji', '标题', '一级标题'],
  },
  {
    id: 'h2',
    label: '二级标题',
    description: '小节标题 (H2)',
    category: '基础排版',
    glyph: 'H2',
    keywords: ['h2', 'heading2', 'biaoti2', 'erji', '标题', '二级标题'],
  },
  {
    id: 'h3',
    label: '三级标题',
    description: '子小节标题 (H3)',
    category: '基础排版',
    glyph: 'H3',
    keywords: ['h3', 'heading3', 'biaoti3', 'sanji', '标题', '三级标题'],
  },
  {
    id: 'bulletList',
    label: '无序列表',
    description: '项目符号列表',
    category: '基础排版',
    icon: 'list',
    keywords: ['ul', 'bullet', 'list', 'wuxu', 'liebiao', '无序列表'],
  },
  {
    id: 'orderedList',
    label: '有序列表',
    description: '数字编号列表',
    category: '基础排版',
    icon: 'list-ordered',
    keywords: ['ol', 'ordered', 'number', 'youxu', 'liebiao', '有序列表'],
  },
  {
    id: 'taskList',
    label: '任务清单',
    description: '可勾选待办清单',
    category: '基础排版',
    icon: 'check-square',
    keywords: ['task', 'todo', 'check', 'renwu', 'qingdan', '任务清单', '待办'],
  },
  {
    id: 'blockquote',
    label: '引用块',
    description: '摘录或文献引用',
    category: '基础排版',
    icon: 'quote',
    keywords: ['quote', 'blockquote', 'yinyong', '引用'],
  },
  {
    id: 'codeBlock',
    label: '代码块',
    description: '多语言语法高亮代码',
    category: '基础排版',
    icon: 'terminal',
    keywords: ['code', 'pre', 'daima', '代码块'],
  },
  {
    id: 'hr',
    label: '分割线',
    description: '柔和水平分隔线',
    category: '基础排版',
    icon: 'minus',
    keywords: ['hr', 'divider', 'line', 'fengexian', '分割线'],
  },
  {
    id: 'callout-theorem',
    label: '定理框',
    description: '数学定理 / 核心命题卡片',
    category: '学习结构块',
    glyph: '◆',
    keywords: ['theorem', 'callout', 'dingli', 'tishikuang', '定理', '提示框'],
  },
  {
    id: 'callout-proof',
    label: '证明框',
    description: '推导过程与严谨证明',
    category: '学习结构块',
    glyph: '∎',
    keywords: ['proof', 'callout', 'zhengming', 'tishikuang', '证明', '提示框'],
  },
  {
    id: 'callout-tip',
    label: '提示框',
    description: '技巧建议与经验总结',
    category: '学习结构块',
    glyph: '✦',
    keywords: ['tip', 'callout', 'tishi', 'jianyi', '提示', '提示框'],
  },
  {
    id: 'callout-note',
    label: '注意框',
    description: '概念补充与关键说明',
    category: '学习结构块',
    glyph: '◈',
    keywords: ['note', 'callout', 'zhuyi', 'shuoming', '注意', '提示框'],
  },
  {
    id: 'callout-warning',
    label: '警告框',
    description: '易错点与边界警示',
    category: '学习结构块',
    glyph: '▲',
    keywords: ['warning', 'warn', 'callout', 'jinggao', '警告', '提示框'],
  },
  {
    id: 'details',
    label: '折叠块',
    description: '可展开/收起的解答或长推导',
    category: '学习结构块',
    glyph: '▾',
    keywords: ['details', 'toggle', 'collapse', 'zhedie', 'zhankai', '折叠块', '解答'],
  },
  {
    id: 'mermaid',
    label: 'Mermaid 图表',
    description: '流程图 / 时序图 / 类图 / 状态图',
    category: '图表与媒体',
    glyph: '◇',
    keywords: ['mermaid', 'diagram', 'flowchart', 'sequence', 'liuchengtu', 'shixutu', 'tubiao', '流程图', '架构图', '图表'],
  },
  {
    id: 'math',
    label: '数学公式',
    description: '行内或块级 KaTeX 公式',
    category: '图表与媒体',
    glyph: 'ƒ',
    keywords: ['math', 'formula', 'katex', 'latex', 'gongshi', '公式', '数学公式'],
  },
  {
    id: 'table',
    label: '表格',
    description: '插入 3×3 可视化表格',
    category: '图表与媒体',
    icon: 'table',
    keywords: ['table', 'grid', 'biaoge', '表格'],
  },
  {
    id: 'image',
    label: '图片',
    description: '上传本地图片到当前资料库',
    category: '图表与媒体',
    icon: 'image',
    keywords: ['image', 'img', 'photo', 'tupian', '图片'],
  },
  {
    id: 'video',
    label: '视频',
    description: '上传本地视频或嵌入播放',
    category: '图表与媒体',
    icon: 'video',
    keywords: ['video', 'mp4', 'shipin', '视频'],
  },
  {
    id: 'audio',
    label: '音频',
    description: '上传本地音频素材',
    category: '图表与媒体',
    icon: 'music',
    keywords: ['audio', 'mp3', 'yinpin', '音频'],
  },
]

const props = defineProps<{
  open: boolean
  query: string
  anchorX: number
  anchorY: number
  anchorBottom: number
  selectedIndex: number
  activeCalloutType?: string | null
  inDetails?: boolean
  inTable?: boolean
}>()

const emit = defineEmits<{
  select: [item: SlashCommandItem]
  hover: [index: number]
}>()

const menuEl = ref<HTMLElement>()

const contextualCommands = computed(() => {
  return SLASH_COMMANDS.map(item => {
    if (props.activeCalloutType && item.id.startsWith('callout-')) {
      const targetType = item.id.slice('callout-'.length)
      return {
        ...item,
        description:
          targetType === props.activeCalloutType
            ? '当前已为此提示框类型'
            : `切换当前提示框为${item.label}`,
      }
    }
    if (props.inDetails && item.id === 'details') {
      return {
        ...item,
        description: '当前已在折叠块内（不支持嵌套）',
      }
    }
    if (props.inTable && item.id === 'table') {
      return {
        ...item,
        description: '当前已在表格内（不支持嵌套）',
      }
    }
    return item
  })
})

const filteredItems = computed(() => {
  const q = props.query.trim().toLowerCase()
  const source = contextualCommands.value
  if (!q) return source
  return source.filter(item => {
    if (item.label.toLowerCase().includes(q)) return true
    if (item.description.toLowerCase().includes(q)) return true
    if (item.category.toLowerCase().includes(q)) return true
    return item.keywords.some(k => k.toLowerCase().includes(q))
  })
})

const menuStyle = computed(() => {
  const width = 276
  const estHeight = Math.min(340, Math.max(88, filteredItems.value.length * 42 + 44))
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const pad = 12

  const left = Math.max(pad, Math.min(props.anchorX, vw - width - pad))
  const spaceBelow = vh - props.anchorBottom - pad
  const placeAbove = spaceBelow < estHeight && props.anchorY > estHeight + pad
  const top = placeAbove
    ? Math.max(pad, props.anchorY - estHeight - 6)
    : Math.max(pad, Math.min(props.anchorBottom + 6, vh - estHeight - pad))

  return {
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
    width: `${width}px`,
  }
})

watch(
  () => [props.open, props.selectedIndex, props.query],
  () => {
    if (!props.open) return
    void nextTick(() => {
      const active = menuEl.value?.querySelector<HTMLElement>('.slash-menu-item.active')
      active?.scrollIntoView({ block: 'nearest' })
    })
  },
)

defineExpose({
  getFilteredItems: () => filteredItems.value,
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      ref="menuEl"
      class="slash-menu-popover"
      :style="menuStyle"
      role="listbox"
      aria-label="斜杠命令菜单"
      @mousedown.prevent
    >
      <div class="slash-menu-header">
        <span>插入内容块</span>
        <span class="slash-menu-hint">↑↓ 选择 · Enter 确认 · Esc 关闭</span>
      </div>
      <div v-if="filteredItems.length" class="slash-menu-list">
        <button
          v-for="(item, idx) in filteredItems"
          :key="item.id"
          type="button"
          class="slash-menu-item"
          :class="{ active: idx === selectedIndex }"
          role="option"
          :aria-selected="idx === selectedIndex"
          @mouseenter="emit('hover', idx)"
          @mousedown.prevent
          @click="emit('select', item)"
        >
          <span class="slash-menu-icon" aria-hidden="true">
            <AppIcon v-if="item.icon" :name="item.icon" :size="14" />
            <span v-else class="slash-menu-glyph">{{ item.glyph }}</span>
          </span>
          <span class="slash-menu-text">
            <span class="slash-menu-label">{{ item.label }}</span>
            <span class="slash-menu-desc">{{ item.description }}</span>
          </span>
          <span class="slash-menu-cat">{{ item.category }}</span>
        </button>
      </div>
      <div v-else class="slash-menu-empty">未找到匹配「/{{ query }}」的命令</div>
    </div>
  </Teleport>
</template>
