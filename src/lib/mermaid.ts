import { DARK_THEME_MODES, type ThemeMode } from '../composables/useTheme'

export interface MermaidTemplate {
  key: 'flowchart' | 'sequence' | 'class' | 'state'
  label: string
  code: string
}

export const MERMAID_TEMPLATES: MermaidTemplate[] = [
  {
    key: 'flowchart',
    label: '流程图',
    code: `flowchart LR
  A[输入张量 X] --> B[线性层 W·X + b]
  B --> C{激活函数 ReLU}
  C --> D[输出预测 ŷ]
  D --> E[交叉熵损失 L]`,
  },
  {
    key: 'sequence',
    label: '时序图',
    code: `sequenceDiagram
  participant U as 客户端
  participant S as 服务端
  participant D as 数据库
  U->>S: POST /api/chapters
  S->>D: 持久化章节内容
  D-->>S: 返回写入确认
  S-->>U: 200 OK`,
  },
  {
    key: 'class',
    label: '类图',
    code: `classDiagram
  class Module {
    +forward(x)
    +parameters()
  }
  class Linear {
    +Tensor weight
    +Tensor bias
    +forward(x)
  }
  Module <|-- Linear`,
  },
  {
    key: 'state',
    label: '状态图',
    code: `stateDiagram-v2
  [*] --> 待处理
  待处理 --> 训练中: 开始迭代
  训练中 --> 已收敛: 损失稳定
  训练中 --> 待处理: 重置参数
  已收敛 --> [*]`,
  },
]

export const DEFAULT_MERMAID_CODE = MERMAID_TEMPLATES[0].code

export function getActiveThemeName(): string {
  return document.documentElement.dataset.theme || 'paper'
}

export function isDarkThemeName(theme = getActiveThemeName()): boolean {
  return DARK_THEME_MODES.has(theme as ThemeMode)
}

function readCssVar(name: string, fallback: string): string {
  try {
    const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
    return val || fallback
  } catch {
    return fallback
  }
}

let mermaidModulePromise: Promise<typeof import('mermaid')> | null = null
let lastConfiguredThemeKey = ''
let renderSeq = 0

async function getMermaid() {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid')
  }
  const mod = await mermaidModulePromise
  const mermaid = mod.default

  const themeName = getActiveThemeName()
  const dark = isDarkThemeName(themeName)
  const bg = readCssVar('--bg-elevated', dark ? '#1f1d29' : '#fbfaf7')
  const surface = readCssVar('--surface', dark ? '#272435' : '#f3f1eb')
  const ink = readCssVar('--ink', dark ? '#e5e0f0' : '#2c2b28')
  const muted = readCssVar('--muted', dark ? '#a29bb5' : '#6e6a62')
  const line = readCssVar('--line-strong', dark ? '#4a4461' : '#cfc9bc')
  const accent = readCssVar('--accent', dark ? '#a88bfa' : '#3a6650')
  const accentSoft = readCssVar('--accent-soft', dark ? '#342c4c' : '#e6f0ea')

  const configKey = `${themeName}|${bg}|${surface}|${ink}|${accent}`
  if (configKey !== lastConfiguredThemeKey) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: dark ? 'dark' : 'base',
      fontFamily: 'var(--font-ui, Inter, system-ui, sans-serif)',
      themeVariables: {
        darkMode: dark,
        background: 'transparent',
        primaryColor: surface,
        primaryTextColor: ink,
        primaryBorderColor: accent,
        secondaryColor: accentSoft,
        secondaryTextColor: ink,
        secondaryBorderColor: line,
        tertiaryColor: bg,
        tertiaryTextColor: ink,
        tertiaryBorderColor: line,
        lineColor: muted,
        textColor: ink,
        mainBkg: surface,
        nodeBorder: accent,
        clusterBkg: bg,
        clusterBorder: line,
        titleColor: ink,
        edgeLabelBackground: bg,
        actorBkg: surface,
        actorBorder: accent,
        actorTextColor: ink,
        actorLineColor: line,
        signalColor: muted,
        signalTextColor: ink,
        labelBoxBkgColor: bg,
        labelBoxBorderColor: line,
        labelTextColor: ink,
        noteBkgColor: accentSoft,
        noteTextColor: ink,
        noteBorderColor: accent,
      },
    })
    lastConfiguredThemeKey = configKey
  }

  return mermaid
}

export async function renderMermaidSvg(
  code: string,
  idPrefix = 'll-mmd',
): Promise<{ svg: string } | { error: string }> {
  const source = (code || '').trim()
  if (!source) {
    return { error: '请输入 Mermaid 图表代码' }
  }
  const id = `${idPrefix}-${++renderSeq}`
  try {
    const mermaid = await getMermaid()
    const result = await mermaid.render(id, source)
    return { svg: result.svg }
  } catch (err) {
    // Clean up any temporary error container Mermaid might leave in body
    const stray = document.getElementById(`d${id}`) || document.getElementById(id)
    if (stray && stray.parentElement === document.body) {
      stray.remove()
    }
    const rawMsg = err instanceof Error ? err.message : String(err || 'Mermaid 语法错误')
    const cleanMsg = rawMsg.replace(/^Error:\s*/i, '').split('\n')[0].trim() || 'Mermaid 语法解析失败'
    return { error: cleanMsg }
  }
}

/**
 * Finds `.rich-mermaid` containers and standalone `pre > code.language-mermaid` blocks
 * inside a reading-mode container, lazily loads Mermaid, and renders theme-matched SVGs.
 */
export async function renderMermaidBlocks(container: HTMLElement): Promise<boolean> {
  const richBlocks = Array.from(container.querySelectorAll<HTMLElement>('.rich-mermaid'))
  const bareCodes = Array.from(
    container.querySelectorAll<HTMLElement>('pre > code.language-mermaid, pre > code.lang-mermaid'),
  ).filter(code => !code.closest('.rich-mermaid'))

  if (!richBlocks.length && !bareCodes.length) {
    return false
  }

  const targets: HTMLElement[] = [...richBlocks]

  // Upgrade standalone <pre><code class="language-mermaid"> into .rich-mermaid structure
  for (const codeEl of bareCodes) {
    const pre = codeEl.parentElement
    if (!pre) continue
    const src = (codeEl.textContent || '').trim()
    const wrapper = document.createElement('div')
    wrapper.className = 'rich-mermaid'
    wrapper.dataset.mermaid = src
    pre.replaceWith(wrapper)
    pre.classList.add('rich-mermaid-source')
    wrapper.appendChild(pre)
    targets.push(wrapper)
  }

  const activeTheme = getActiveThemeName()
  let renderedAny = false

  for (const block of targets) {
    const source = (
      block.dataset.mermaidSrc ||
      block.dataset.mermaid ||
      block.querySelector('code')?.textContent ||
      ''
    ).trim()
    if (!source) continue
    block.dataset.mermaidSrc = source

    if (block.dataset.renderedTheme === activeTheme && block.querySelector('.rich-mermaid-canvas svg')) {
      continue
    }

    let canvas = block.querySelector<HTMLElement>(':scope > .rich-mermaid-canvas')
    if (!canvas) {
      canvas = document.createElement('div')
      canvas.className = 'rich-mermaid-canvas'
      block.prepend(canvas)
    }

    const res = await renderMermaidSvg(source, 'snap-mmd')
    if (!block.isConnected) continue

    if ('svg' in res) {
      canvas.innerHTML = res.svg
      block.classList.add('is-rendered')
      block.classList.remove('has-error')
      block.dataset.renderedTheme = activeTheme
      const existingErr = block.querySelector(':scope > .rich-mermaid-error')
      existingErr?.remove()
      renderedAny = true
    } else {
      canvas.innerHTML = ''
      block.classList.remove('is-rendered')
      block.classList.add('has-error')
      let errEl = block.querySelector<HTMLElement>(':scope > .rich-mermaid-error')
      if (!errEl) {
        errEl = document.createElement('div')
        errEl.className = 'rich-mermaid-error'
        block.prepend(errEl)
      }
      errEl.textContent = `Mermaid 渲染提示：${res.error}`
    }
  }

  return renderedAny
}

/**
 * Observes `data-theme` changes on `<html>` and invokes `onChange`.
 * Returns a cleanup function.
 */
export function observeThemeChange(onChange: () => void): () => void {
  const observer = new MutationObserver(mutations => {
    for (const m of mutations) {
      if (m.type === 'attributes' && m.attributeName === 'data-theme') {
        onChange()
        break
      }
    }
  })
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  })
  return () => observer.disconnect()
}
