import katex from 'katex'
import renderMathInElement from 'katex/contrib/auto-render'
import 'katex/dist/katex.min.css'

const settings = {trust:false, strict:'ignore'} as const
export const delimiters = [
  {left:'$$',right:'$$',display:true}, {left:'\\[',right:'\\]',display:true},
  {left:'\\(',right:'\\)',display:false}, {left:'$',right:'$',display:false},
] as const

export function parseMathSource(raw:string) {
  const source = raw.trim()
  for (const delimiter of delimiters) {
    if (source.startsWith(delimiter.left) && source.endsWith(delimiter.right) && source.length > delimiter.left.length + delimiter.right.length) {
      return {
        tex: source.slice(delimiter.left.length, -delimiter.right.length),
        display: delimiter.display,
      }
    }
  }
  return null
}

export function formulaPreview(tex:string, display:boolean) {
  return katex.renderToString(tex,{...settings,displayMode:display,throwOnError:true})
}

export function typesetNote(root:HTMLElement) {
  renderMathInElement(root,{
    ...settings, throwOnError:false, delimiters,
    ignoredTags:['script','noscript','style','textarea','pre','code','kbd','samp','math','svg'],
    ignoredClasses:['math','katex','katex-display','katex-error','no-math'],
  })
}

export function typesetSnapshot(root:HTMLElement) {
  for(const node of root.querySelectorAll<HTMLElement>('.math')) {
    if(node.closest('code,pre,math,.katex') || node.querySelector('math,.katex')) continue
    const raw=node.textContent?.trim() || ''
    const parsed=parseMathSource(raw)
    const tex=node.dataset.tex || parsed?.tex || raw
    node.dataset.tex=tex
    katex.render(tex,node,{...settings,throwOnError:false,displayMode:node.classList.contains('display') || !!parsed?.display})
  }
  typesetNote(root)
}
