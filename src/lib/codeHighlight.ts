import hljs from 'highlight.js/lib/core'
import python from 'highlight.js/lib/languages/python'
import cpp from 'highlight.js/lib/languages/cpp'
import c from 'highlight.js/lib/languages/c'
import glsl from 'highlight.js/lib/languages/glsl'
import javascript from 'highlight.js/lib/languages/javascript'
import typescript from 'highlight.js/lib/languages/typescript'
import bash from 'highlight.js/lib/languages/bash'
import sql from 'highlight.js/lib/languages/sql'
import json from 'highlight.js/lib/languages/json'
import yaml from 'highlight.js/lib/languages/yaml'
import xml from 'highlight.js/lib/languages/xml'
import css from 'highlight.js/lib/languages/css'
import rust from 'highlight.js/lib/languages/rust'
import go from 'highlight.js/lib/languages/go'
import java from 'highlight.js/lib/languages/java'
import latex from 'highlight.js/lib/languages/latex'
import markdown from 'highlight.js/lib/languages/markdown'

hljs.registerLanguage('python', python)
hljs.registerLanguage('py', python)
hljs.registerLanguage('cpp', cpp)
hljs.registerLanguage('c++', cpp)
hljs.registerLanguage('cxx', cpp)
hljs.registerLanguage('cuda', cpp)
hljs.registerLanguage('c', c)
hljs.registerLanguage('glsl', glsl)
hljs.registerLanguage('javascript', javascript)
hljs.registerLanguage('js', javascript)
hljs.registerLanguage('jsx', javascript)
hljs.registerLanguage('typescript', typescript)
hljs.registerLanguage('ts', typescript)
hljs.registerLanguage('tsx', typescript)
hljs.registerLanguage('bash', bash)
hljs.registerLanguage('sh', bash)
hljs.registerLanguage('shell', bash)
hljs.registerLanguage('zsh', bash)
hljs.registerLanguage('sql', sql)
hljs.registerLanguage('json', json)
hljs.registerLanguage('yaml', yaml)
hljs.registerLanguage('yml', yaml)
hljs.registerLanguage('html', xml)
hljs.registerLanguage('xml', xml)
hljs.registerLanguage('css', css)
hljs.registerLanguage('rust', rust)
hljs.registerLanguage('rs', rust)
hljs.registerLanguage('go', go)
hljs.registerLanguage('java', java)
hljs.registerLanguage('latex', latex)
hljs.registerLanguage('tex', latex)
hljs.registerLanguage('markdown', markdown)
hljs.registerLanguage('md', markdown)

const LANG_LABELS: Record<string, string> = {
  py: 'Python',
  python: 'Python',
  js: 'JavaScript',
  javascript: 'JavaScript',
  ts: 'TypeScript',
  typescript: 'TypeScript',
  tsx: 'TSX',
  jsx: 'JSX',
  sh: 'Bash',
  bash: 'Bash',
  zsh: 'Shell',
  shell: 'Shell',
  c: 'C',
  cpp: 'C++',
  'c++': 'C++',
  cxx: 'C++',
  cuda: 'CUDA',
  glsl: 'GLSL',
  sql: 'SQL',
  json: 'JSON',
  yaml: 'YAML',
  yml: 'YAML',
  html: 'HTML',
  xml: 'XML',
  css: 'CSS',
  rust: 'Rust',
  rs: 'Rust',
  go: 'Go',
  java: 'Java',
  md: 'Markdown',
  markdown: 'Markdown',
  tex: 'LaTeX',
  latex: 'LaTeX',
}

export const CODE_LANGUAGE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'python', label: 'Python' },
  { value: 'cpp', label: 'C++' },
  { value: 'c', label: 'C' },
  { value: 'cuda', label: 'CUDA' },
  { value: 'glsl', label: 'GLSL' },
  { value: 'javascript', label: 'JavaScript' },
  { value: 'typescript', label: 'TypeScript' },
  { value: 'bash', label: 'Bash / Shell' },
  { value: 'sql', label: 'SQL' },
  { value: 'json', label: 'JSON' },
  { value: 'yaml', label: 'YAML' },
  { value: 'html', label: 'HTML / XML' },
  { value: 'css', label: 'CSS' },
  { value: 'rust', label: 'Rust' },
  { value: 'go', label: 'Go' },
  { value: 'java', label: 'Java' },
  { value: 'latex', label: 'LaTeX' },
  { value: 'markdown', label: 'Markdown' },
  { value: 'plaintext', label: '纯文本' },
]

export function detectCodeLanguage(codeEl: Element | null, preEl: Element): string {
  const scaffold = preEl.closest<HTMLElement>('.code-copy-outer-scaffold')
  for (const attr of [preEl.getAttribute('data-lang'), scaffold?.getAttribute('data-lang')]) {
    const clean = attr?.trim().toLowerCase()
    if (clean) {
      if (LANG_LABELS[clean]) return clean
      const byLabel = Object.entries(LANG_LABELS).find(([, label]) => label.toLowerCase() === clean)
      if (byLabel) return byLabel[0]
      return clean
    }
  }
  const classes = [...Array.from(codeEl?.classList ?? []), ...Array.from(preEl.classList)]
  for (const cls of classes) {
    if (cls.startsWith('language-')) return cls.slice('language-'.length).toLowerCase()
    if (cls.startsWith('lang-')) return cls.slice('lang-'.length).toLowerCase()
    if (LANG_LABELS[cls.toLowerCase()]) return cls.toLowerCase()
  }
  return ''
}

export function extractPreText(pre: HTMLElement): string {
  // Preserve newlines even when contenteditable wrapped pasted lines in <div>, <p>, <br>, or sibling <code> blocks inside <pre>.
  const multiCodeLines = pre.querySelectorAll(':scope > code').length > 1
  const parts: string[] = []
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? '')
      return
    }
    if (!(node instanceof Element)) return
    const tag = node.tagName.toLowerCase()
    if (tag === 'button') return
    if (tag === 'br') {
      parts.push('\n')
      return
    }
    const isBlock = tag === 'div' || tag === 'p' || (multiCodeLines && tag === 'code' && node.parentElement === pre)
    if (isBlock) {
      if (parts.length && !parts[parts.length - 1].endsWith('\n')) {
        parts.push('\n')
      }
      // Empty block containing only a single <br> represents one blank line
      if (node.childNodes.length === 1 && node.firstChild instanceof Element && node.firstChild.tagName.toLowerCase() === 'br') {
        parts.push('\n')
        return
      }
    }
    for (const child of node.childNodes) walk(child)
    if (isBlock && parts.length && !parts[parts.length - 1].endsWith('\n')) {
      parts.push('\n')
    }
  }
  walk(pre)
  return parts.join('').replace(/\r\n?/g, '\n').replace(/\n$/, '')
}

const AUTO_DETECT_LANGUAGES = [
  'python',
  'cpp',
  'c',
  'glsl',
  'javascript',
  'typescript',
  'rust',
  'go',
  'java',
  'bash',
  'json',
  'yaml',
  'sql',
  'html',
  'css',
]

const copyFeedbackTimers = new WeakMap<HTMLButtonElement, number>()

async function writeClipboardText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fallback to execCommand below when clipboard API is blocked or unavailable
    }
  }
  if (typeof document === 'undefined') return false
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.left = '-9999px'
  textarea.style.top = '0'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  try {
    textarea.select()
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    textarea.remove()
  }
}

export async function copyCodeFromButton(buttonEl: HTMLButtonElement): Promise<boolean> {
  const scaffold = buttonEl.closest<HTMLElement>('.code-copy-outer-scaffold') ?? buttonEl.parentElement
  const codeEl = scaffold?.querySelector<HTMLElement>('pre code')
  const preEl = scaffold?.querySelector<HTMLElement>('pre')
  const text = codeEl ? (codeEl.textContent ?? '') : (preEl ? extractPreText(preEl) : null)
  if (text === null) return false

  const ok = await writeClipboardText(text)
  const prevTimer = copyFeedbackTimers.get(buttonEl)
  if (prevTimer !== undefined) window.clearTimeout(prevTimer)
  buttonEl.dataset.feedback = ok ? '已复制' : '复制失败'
  const timer = window.setTimeout(() => {
    delete buttonEl.dataset.feedback
    copyFeedbackTimers.delete(buttonEl)
  }, 1600)
  copyFeedbackTimers.set(buttonEl, timer)
  return ok
}

/**
 * Enhances all <pre><code> blocks inside a rendered snapshot or preview using highlight.js.
 * Consolidates stray contenteditable sibling nodes inside <pre> into one clean <code> so
 * every line is highlighted consistently while preserving exact textContent.
 */
export function highlightCodeBlocks(root: HTMLElement): void {
  for (const pre of root.querySelectorAll<HTMLElement>('pre')) {
    if (pre.closest('.cell-output, .rich-mermaid')) continue
    const existingCode = pre.querySelector('code')
    const text = extractPreText(pre)
    if (!text.trim()) continue

    const rawLang = detectCodeLanguage(existingCode, pre)
    if (rawLang === 'mermaid') continue
    let html = ''
    let resolvedLang = rawLang

    if (rawLang && rawLang !== 'plaintext' && hljs.getLanguage(rawLang)) {
      html = hljs.highlight(text, { language: rawLang, ignoreIllegals: true }).value
    } else if (!rawLang && text.length >= 12) {
      const auto = hljs.highlightAuto(text, AUTO_DETECT_LANGUAGES)
      if (auto.relevance >= 3 && auto.language) {
        html = auto.value
        resolvedLang = auto.language
      }
    }

    const displayLang =
      resolvedLang && resolvedLang !== 'plaintext'
        ? (LANG_LABELS[resolvedLang.toLowerCase()] ?? resolvedLang.toUpperCase())
        : ''
    const scaffold = pre.closest<HTMLElement>('.code-copy-outer-scaffold') ?? pre
    if (displayLang) scaffold.dataset.lang = displayLang

    const code = existingCode && pre.children.length === 1 && pre.firstElementChild === existingCode
      ? existingCode
      : document.createElement('code')
    if (code.parentElement !== pre) {
      if (resolvedLang) code.className = `language-${resolvedLang}`
      pre.replaceChildren(code)
    }

    if (html) {
      code.classList.add('hljs')
      code.innerHTML = html
    } else if (code.textContent !== text) {
      code.textContent = text
    }
  }
}
