import { computed, ref } from 'vue'

export type LatexCategory = '常用结构' | '矩阵与方程' | '深度学习' | '希腊字母' | '运算与关系' | '自定义'

export interface LatexSnippet {
  id?: string
  cmd: string
  label: string
  category: LatexCategory
  aliases?: string[]
  insert: string
  /** Cursor offset from the start of `insert` after inserting. Defaults to end. */
  cursorOffset?: number
  previewTex: string
  custom?: boolean
}

export interface SlashCommand {
  cmd: string
  label: string
  desc: string
  insert: string
  cursorOffset?: number
}

export const LATEX_CATEGORIES: Array<'全部' | LatexCategory> = [
  '全部',
  '常用结构',
  '深度学习',
  '矩阵与方程',
  '希腊字母',
  '运算与关系',
  '自定义',
]

export const LATEX_SNIPPETS: LatexSnippet[] = [
  // 常用结构
  { cmd: '\\frac', label: '分数', category: '常用结构', aliases: ['fenshu', 'div', 'fraction'], insert: '\\frac{}{}', cursorOffset: 6, previewTex: '\\frac{a}{b}' },
  { cmd: '\\sqrt', label: '根号 / 开方', category: '常用结构', aliases: ['genhao', 'root'], insert: '\\sqrt{}', cursorOffset: 6, previewTex: '\\sqrt{x}' },
  { cmd: '\\sum', label: '求和', category: '常用结构', aliases: ['qiuhe', 'sigma'], insert: '\\sum_{i=1}^{n} ', cursorOffset: 15, previewTex: '\\sum_{i=1}^{n}' },
  { cmd: '\\prod', label: '连乘', category: '常用结构', aliases: ['liancheng'], insert: '\\prod_{i=1}^{n} ', cursorOffset: 16, previewTex: '\\prod_{i=1}^{n}' },
  { cmd: '\\int', label: '定积分', category: '常用结构', aliases: ['jifen', 'integral'], insert: '\\int_{a}^{b} ', cursorOffset: 13, previewTex: '\\int_{a}^{b}' },
  { cmd: '\\lim', label: '极限', category: '常用结构', aliases: ['jixian', 'limit'], insert: '\\lim_{x \\to \\infty} ', cursorOffset: 20, previewTex: '\\lim_{x \\to \\infty}' },
  { cmd: '\\partial', label: '偏导数', category: '常用结构', aliases: ['piandao', 'pd'], insert: '\\partial ', previewTex: '\\frac{\\partial y}{\\partial x}' },
  { cmd: '\\nabla', label: '梯度算子', category: '常用结构', aliases: ['tidu', 'grad', 'gradient'], insert: '\\nabla ', previewTex: '\\nabla_{\\theta} \\mathcal{L}' },
  { cmd: '\\mathbf', label: '粗体向量 / 矩阵', category: '常用结构', aliases: ['xiangliang', 'bold', 'vec'], insert: '\\mathbf{}', cursorOffset: 8, previewTex: '\\mathbf{x}' },
  { cmd: '\\mathbb', label: '黑板粗体（实数集）', category: '常用结构', aliases: ['shishu', 'real', 'set'], insert: '\\mathbb{R}', cursorOffset: 9, previewTex: '\\mathbb{R}^d' },
  { cmd: '\\mathcal', label: '花体（损失/分布）', category: '常用结构', aliases: ['huati', 'loss', 'cal'], insert: '\\mathcal{L}', cursorOffset: 10, previewTex: '\\mathcal{L}' },
  { cmd: '\\text', label: '公式内中文/文本', category: '常用结构', aliases: ['wenben', 'txt'], insert: '\\text{}', cursorOffset: 6, previewTex: '\\text{文本}' },
  { cmd: '\\hat', label: '预测值 / 帽号', category: '常用结构', aliases: ['yuce', 'mao'], insert: '\\hat{}', cursorOffset: 5, previewTex: '\\hat{y}' },
  { cmd: '\\tilde', label: '波浪号', category: '常用结构', aliases: ['bolang'], insert: '\\tilde{}', cursorOffset: 7, previewTex: '\\tilde{x}' },
  { cmd: '\\bar', label: '均值横线', category: '常用结构', aliases: ['junzhi', 'mean'], insert: '\\bar{}', cursorOffset: 5, previewTex: '\\bar{x}' },
  { cmd: '\\vec', label: '向量箭头', category: '常用结构', aliases: ['jiantou'], insert: '\\vec{}', cursorOffset: 5, previewTex: '\\vec{v}' },
  { cmd: '\\left', label: '自适应大括号', category: '常用结构', aliases: ['kuohao', 'paren'], insert: '\\left(  \\right)', cursorOffset: 7, previewTex: '\\left(\\frac{a}{b}\\right)' },

  // 深度学习与概率
  { cmd: '\\softmax', label: 'Softmax 激活', category: '深度学习', aliases: ['soft', 'jihuo'], insert: '\\operatorname{softmax}()', cursorOffset: 23, previewTex: '\\operatorname{softmax}(\\mathbf{z})' },
  { cmd: '\\relu', label: 'ReLU 激活函数', category: '深度学习', aliases: ['jihuo'], insert: '\\operatorname{ReLU}(x) = \\max(0, x)', previewTex: '\\operatorname{ReLU}(x)' },
  { cmd: '\\norm', label: 'L2 范数', category: '深度学习', aliases: ['fanshu', 'l2'], insert: '\\|\\|_2', cursorOffset: 2, previewTex: '\\|\\mathbf{x}\\|_2' },
  { cmd: '\\expect', label: '数学期望 E[·]', category: '深度学习', aliases: ['qiwang', 'exp', 'expectation'], insert: '\\mathbb{E}\\left[  \\right]', cursorOffset: 17, previewTex: '\\mathbb{E}[X]' },
  { cmd: '\\prob', label: '条件概率 P(y|x)', category: '深度学习', aliases: ['gailv', 'probability'], insert: 'P(y \\mid x)', cursorOffset: 2, previewTex: 'P(y \\mid x)' },
  { cmd: '\\kl', label: 'KL 散度', category: '深度学习', aliases: ['sandu', 'divergence'], insert: 'D_{\\mathrm{KL}}(P \\parallel Q)', previewTex: 'D_{\\mathrm{KL}}(P \\parallel Q)' },
  { cmd: '\\argmax', label: '取最大值参数', category: '深度学习', aliases: ['arg', 'max'], insert: '\\arg\\max_{} ', cursorOffset: 10, previewTex: '\\arg\\max_{\\theta}' },
  { cmd: '\\argmin', label: '取最小值参数', category: '深度学习', aliases: ['arg', 'min'], insert: '\\arg\\min_{} ', cursorOffset: 10, previewTex: '\\arg\\min_{\\theta}' },
  { cmd: '\\attn', label: 'Scaled Dot-Product Attention', category: '深度学习', aliases: ['attention', 'zhuyili', '注意力'], insert: '\\operatorname{softmax}\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right)V', previewTex: '\\operatorname{softmax}\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right)V' },
  { cmd: '\\exp', label: '指数函数 exp', category: '深度学习', aliases: ['zhishu'], insert: '\\exp()', cursorOffset: 5, previewTex: '\\exp(x)' },
  { cmd: '\\log', label: '对数函数 log', category: '深度学习', aliases: ['duishu'], insert: '\\log ', previewTex: '\\log x' },
  { cmd: '\\top', label: '矩阵转置 ⊤', category: '深度学习', aliases: ['zhuanzhi', 'transpose'], insert: '^\\top', previewTex: '\\mathbf{W}^\\top' },
  { cmd: '\\odot', label: '逐元素乘 (Hadamard)', category: '深度学习', aliases: ['hadamard', 'elementwise'], insert: '\\odot ', previewTex: '\\mathbf{a} \\odot \\mathbf{b}' },
  { cmd: '\\otimes', label: '外积 / 张量积', category: '深度学习', aliases: ['tensor', 'outer'], insert: '\\otimes ', previewTex: 'a \\otimes b' },

  // 矩阵与方程
  { cmd: '\\bmatrix', label: '方括号矩阵', category: '矩阵与方程', aliases: ['juzhen', 'matrix'], insert: '\\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}', cursorOffset: 16, previewTex: '\\begin{bmatrix}a & b\\\\ c & d\\end{bmatrix}' },
  { cmd: '\\pmatrix', label: '圆括号矩阵', category: '矩阵与方程', aliases: ['juzhen', 'matrix'], insert: '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', cursorOffset: 16, previewTex: '\\begin{pmatrix}a & b\\\\ c & d\\end{pmatrix}' },
  { cmd: '\\cases', label: '分段函数', category: '矩阵与方程', aliases: ['fenduan', 'piecewise'], insert: '\\begin{cases} a, & x > 0 \\\\ b, & x \\le 0 \\end{cases}', cursorOffset: 14, previewTex: '\\begin{cases}a, & x>0\\\\ b, & x\\le 0\\end{cases}' },
  { cmd: '\\aligned', label: '多行等号对齐', category: '矩阵与方程', aliases: ['duiqi', 'align', 'fangcheng'], insert: '\\begin{aligned}\n  y &= ax + b \\\\\n    &= c\n\\end{aligned}', cursorOffset: 18, previewTex: '\\begin{aligned}y &= ax+b\\end{aligned}' },

  // 希腊字母
  { cmd: '\\alpha', label: '阿尔法 α', category: '希腊字母', aliases: ['a'], insert: '\\alpha ', previewTex: '\\alpha' },
  { cmd: '\\beta', label: '贝塔 β', category: '希腊字母', aliases: ['b'], insert: '\\beta ', previewTex: '\\beta' },
  { cmd: '\\gamma', label: '伽马 γ', category: '希腊字母', aliases: ['g'], insert: '\\gamma ', previewTex: '\\gamma' },
  { cmd: '\\delta', label: '德尔塔 δ', category: '希腊字母', aliases: ['d'], insert: '\\delta ', previewTex: '\\delta' },
  { cmd: '\\epsilon', label: '极小量 ε', category: '希腊字母', aliases: ['eps'], insert: '\\epsilon ', previewTex: '\\epsilon' },
  { cmd: '\\eta', label: '学习率 η', category: '希腊字母', aliases: ['lr', 'xuexilv'], insert: '\\eta ', previewTex: '\\eta' },
  { cmd: '\\theta', label: '模型参数 θ', category: '希腊字母', aliases: ['canshu', 'param'], insert: '\\theta ', previewTex: '\\theta' },
  { cmd: '\\lambda', label: '正则系数 λ', category: '希腊字母', aliases: ['zhengze', 'reg'], insert: '\\lambda ', previewTex: '\\lambda' },
  { cmd: '\\mu', label: '均值 μ', category: '希腊字母', aliases: ['mean'], insert: '\\mu ', previewTex: '\\mu' },
  { cmd: '\\sigma', label: '标准差 / Sigmoid σ', category: '希腊字母', aliases: ['std', 'sigmoid'], insert: '\\sigma ', previewTex: '\\sigma' },
  { cmd: '\\omega', label: '权重/角频率 ω', category: '希腊字母', aliases: ['w'], insert: '\\omega ', previewTex: '\\omega' },
  { cmd: '\\pi', label: '圆周率 π', category: '希腊字母', aliases: ['pai'], insert: '\\pi ', previewTex: '\\pi' },

  // 运算与关系
  { cmd: '\\cdot', label: '点乘 ·', category: '运算与关系', aliases: ['dot', 'diancheng'], insert: '\\cdot ', previewTex: 'a \\cdot b' },
  { cmd: '\\times', label: '叉乘 / 维度 ×', category: '运算与关系', aliases: ['cross', 'weidu'], insert: '\\times ', previewTex: 'm \\times n' },
  { cmd: '\\approx', label: '约等于 ≈', category: '运算与关系', aliases: ['yuedengyu'], insert: '\\approx ', previewTex: '\\approx' },
  { cmd: '\\leq', label: '小于等于 ≤', category: '运算与关系', aliases: ['le', 'xiaoyu'], insert: '\\leq ', previewTex: '\\leq' },
  { cmd: '\\geq', label: '大于等于 ≥', category: '运算与关系', aliases: ['ge', 'dayu'], insert: '\\geq ', previewTex: '\\geq' },
  { cmd: '\\neq', label: '不等于 ≠', category: '运算与关系', aliases: ['ne', 'budeng'], insert: '\\neq ', previewTex: '\\neq' },
  { cmd: '\\in', label: '属于 ∈', category: '运算与关系', aliases: ['shuyu'], insert: '\\in ', previewTex: 'x \\in X' },
  { cmd: '\\infty', label: '无穷大 ∞', category: '运算与关系', aliases: ['wuqiong', 'inf'], insert: '\\infty ', previewTex: '\\infty' },
  { cmd: '\\to', label: '映射 / 趋近 →', category: '运算与关系', aliases: ['arrow', 'jiantou'], insert: '\\to ', previewTex: 'x \\to y' },
  { cmd: '\\Rightarrow', label: '推出双箭头 ⇒', category: '运算与关系', aliases: ['tuichu', 'implies'], insert: '\\Rightarrow ', previewTex: '\\Rightarrow' },
  { cmd: '\\forall', label: '任意 ∀', category: '运算与关系', aliases: ['renyi'], insert: '\\forall ', previewTex: '\\forall' },
  { cmd: '\\exists', label: '存在 ∃', category: '运算与关系', aliases: ['cunzai'], insert: '\\exists ', previewTex: '\\exists' },
]

export const SLASH_COMMANDS: SlashCommand[] = [
  { cmd: 'h2', label: '二级标题', desc: '插入 ## 章节小标题（自动进入右侧大纲）', insert: '## ', cursorOffset: 3 },
  { cmd: 'h3', label: '三级标题', desc: '插入 ### 子标题', insert: '### ', cursorOffset: 4 },
  { cmd: 'math', label: '独立公式块', desc: '插入居中显示的 $$ ... $$ LaTeX 公式', insert: '$$\n\n$$', cursorOffset: 3 },
  { cmd: 'code', label: 'Python 代码块', desc: '插入带一键复制按钮的代码块', insert: '```python\n\n```', cursorOffset: 10 },
  { cmd: 'quote', label: '引用块', desc: '插入 > 重点摘要或定理引用', insert: '> ', cursorOffset: 2 },
  { cmd: 'list', label: '无序列表', desc: '插入 - 列表项', insert: '- ', cursorOffset: 2 },
  { cmd: 'ol', label: '有序列表', desc: '插入 1. 步骤列表', insert: '1. ', cursorOffset: 3 },
  { cmd: 'hr', label: '分割线', desc: '插入水平分割线 ---', insert: '---\n', cursorOffset: 4 },
]

// User-customizable command dictionary (persisted in localStorage)
const CUSTOM_KEY = 'learning-library:custom-commands'

function loadCustomCommands(): LatexSnippet[] {
  try {
    const raw = localStorage.getItem(CUSTOM_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((x): x is LatexSnippet => !!x && typeof x.cmd === 'string' && typeof x.insert === 'string')
  } catch {
    return []
  }
}

const customCommands = ref<LatexSnippet[]>(loadCustomCommands())

function persistCustom() {
  try {
    localStorage.setItem(CUSTOM_KEY, JSON.stringify(customCommands.value))
  } catch {
    /* ignore storage quota errors */
  }
}

export function useCommandDictionary() {
  const allCommands = computed<LatexSnippet[]>(() => [...customCommands.value, ...LATEX_SNIPPETS])

  function addCustomCommand(input: { cmd: string; label: string; insert: string }) {
    const rawCmd = input.cmd.trim()
    const cmd = rawCmd.startsWith('\\') ? rawCmd : '\\' + rawCmd
    const snippet: LatexSnippet = {
      id: 'custom-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      cmd,
      label: input.label.trim() || cmd,
      category: '自定义',
      insert: input.insert,
      previewTex: input.insert,
      custom: true,
    }
    customCommands.value = [snippet, ...customCommands.value.filter(c => c.cmd !== cmd)]
    persistCustom()
  }

  function removeCustomCommand(id: string) {
    customCommands.value = customCommands.value.filter(c => c.id !== id)
    persistCustom()
  }

  return { allCommands, customCommands, addCustomCommand, removeCustomCommand }
}

export function searchLatexDictionary(list: LatexSnippet[], rawQuery: string): LatexSnippet[] {
  const q = rawQuery.trim().toLowerCase()
  if (!q || q === '\\') return list
  const bare = q.startsWith('\\') ? q.slice(1) : q
  return list
    .map(item => {
      const cmdLower = item.cmd.toLowerCase()
      const cmdBare = cmdLower.slice(1)
      const labelLower = item.label.toLowerCase()
      const aliases = item.aliases ?? []
      let score = 0
      if (cmdLower === q || cmdBare === bare) score = 100
      else if (cmdLower.startsWith(q) || cmdBare.startsWith(bare)) score = 80
      else if (labelLower.startsWith(bare) || aliases.some(a => a.startsWith(bare))) score = 60
      else if (cmdBare.includes(bare) || labelLower.includes(bare) || aliases.some(a => a.includes(bare))) score = 40
      return { item, score }
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(x => x.item)
}

export interface MathContext {
  tex: string
  display: boolean
  start: number
  end: number
  cmdStart: number | null
  cmdPrefix: string
  /** True if triggered explicitly by `\` or keyword/Chinese query */
  explicitTrigger: boolean
}

function extractMathQuery(before: string, caret: number): { cmdStart: number | null; cmdPrefix: string; explicitTrigger: boolean } {
  // 1. Explicit `\` command (e.g., `\`, `\fr`, `\sum`)
  const slashMatch = before.match(/(\\[a-zA-Z]*)$/)
  if (slashMatch) {
    return { cmdStart: caret - slashMatch[1].length, cmdPrefix: slashMatch[1], explicitTrigger: true }
  }
  // 2. Chinese keyword inside math (e.g. `分数`, `矩阵`, `梯度`)
  const zhMatch = before.match(/([\u4e00-\u9fa5]+)$/)
  if (zhMatch) {
    return { cmdStart: caret - zhMatch[1].length, cmdPrefix: zhMatch[1], explicitTrigger: true }
  }
  // 3. 2+ ASCII word inside math (e.g. `frac`, `alpha`, `softmax`)
  const wordMatch = before.match(/(?:^|[\s+\-=({[,])([a-zA-Z]{2,})$/)
  if (wordMatch) {
    return { cmdStart: caret - wordMatch[1].length, cmdPrefix: wordMatch[1], explicitTrigger: true }
  }
  return { cmdStart: null, cmdPrefix: '', explicitTrigger: false }
}

/**
 * Detects whether the caret is currently inside a LaTeX math span
 * ($...$, $$...$$, \(...\), \[...\]) and extracts any trailing command/keyword prefix.
 */
export function detectMathContext(value: string, caret: number, alwaysMath = false): MathContext | null {
  if (alwaysMath) {
    const before = value.slice(0, caret)
    const q = extractMathQuery(before, caret)
    return {
      tex: value,
      display: false,
      start: 0,
      end: value.length,
      ...q,
    }
  }

  const pattern = /\$\$([\s\S]*?)\$\$|\\\[([\s\S]*?)\\\]|\\\(([\s\S]*?)\\\)|(?<!\\)\$([^$\n]*?)(?<!\\)\$/g
  for (const m of value.matchAll(pattern)) {
    const fullStart = m.index
    const fullEnd = fullStart + m[0].length
    const isDouble = m[0].startsWith('$$') || m[0].startsWith('\\[')
    const delimLen = m[0].startsWith('$') && !m[0].startsWith('$$') ? 1 : 2
    const innerStart = fullStart + delimLen
    const innerEnd = fullEnd - delimLen
    if (caret >= innerStart && caret <= innerEnd) {
      const tex = m[1] ?? m[2] ?? m[3] ?? m[4] ?? ''
      const before = value.slice(innerStart, caret)
      const q = extractMathQuery(before, caret)
      return {
        tex,
        display: isDouble,
        start: innerStart,
        end: innerEnd,
        ...q,
      }
    }
  }
  return null
}

export interface SlashContext {
  start: number
  end: number
  prefix: string
}

export function detectSlashContext(value: string, caret: number): SlashContext | null {
  const lineStart = value.lastIndexOf('\n', caret - 1) + 1
  const before = value.slice(lineStart, caret)
  const match = before.match(/(?:^|\s)(\/[a-z0-9]*)$/i)
  if (!match) return null
  const token = match[1]
  return {
    start: caret - token.length,
    end: caret,
    prefix: token.slice(1).toLowerCase(),
  }
}

/**
 * Computes pixel coordinates of the caret inside a textarea relative to the textarea's top-left corner.
 */
export function getCaretCoordinates(textarea: HTMLTextAreaElement, position: number): { top: number; left: number; lineHeight: number } {
  const div = document.createElement('div')
  const style = window.getComputedStyle(textarea)
  const props = [
    'boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
    'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize', 'lineHeight',
    'fontFamily', 'textAlign', 'textTransform', 'textIndent', 'letterSpacing', 'wordSpacing', 'tabSize',
  ] as const

  div.style.position = 'fixed'
  div.style.visibility = 'hidden'
  div.style.whiteSpace = 'pre-wrap'
  div.style.wordWrap = 'break-word'
  div.style.overflow = 'hidden'
  div.style.top = '-9999px'
  div.style.left = '-9999px'

  for (const prop of props) {
    div.style[prop] = style[prop]
  }
  div.textContent = textarea.value.slice(0, position)
  const span = document.createElement('span')
  span.textContent = textarea.value.slice(position) || '.'
  div.appendChild(span)
  document.body.appendChild(div)

  const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5 || 20
  const top = span.offsetTop - textarea.scrollTop
  const left = span.offsetLeft - textarea.scrollLeft
  document.body.removeChild(div)
  return { top, left, lineHeight }
}
