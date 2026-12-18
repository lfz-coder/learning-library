<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,ref,watch} from 'vue'
import {createRichMathAtom,formulaPreview,updateRichMathAtom} from '../lib/math'
import {formulaAt} from '../lib/formulaSelection'
import type {LatexSnippet} from '../lib/editorCompletions'
import SmartTextarea from './SmartTextarea.vue'
import CommandDictionaryModal from './CommandDictionaryModal.vue'
import AppSelect from './AppSelect.vue'

const displayOptions = [
  { value: false, label: '行内' },
  { value: true, label: '独立成行' },
]
const shortcutOptions = [
  { value: 'Ctrl+M', label: 'Ctrl+M' },
  { value: 'Alt+M', label: 'Alt+M' },
  { value: '关闭', label: '关闭' },
]

const SAFE_TOP = 60
const SAFE_BOTTOM = 12
const SAFE_X = 12
const ANCHOR_GAP = 10

const props=defineProps<{
  htmlSource?:boolean
  richMath?:boolean
  floating?:boolean
  hideTrigger?:boolean
  onRichMathApply?:(payload:{tex:string;display:boolean;atom:HTMLElement|null})=>void
  onRichMathCancel?:(restoreFocus:boolean)=>void
}>()
const wrapper=ref<HTMLElement>()
const panelRef=ref<HTMLElement>()
const field=ref<InstanceType<typeof SmartTextarea>>()
const dict=ref<InstanceType<typeof CommandDictionaryModal>>()
const open=ref(false), tex=ref(''), display=ref(false)
const preference='learning-library:formula-shortcut'
const shortcut=ref(localStorage.getItem(preference) ?? 'Ctrl+M')
const templates:Record<string,string>={
  分数:'\\frac{a}{b}', 根号:'\\sqrt{x}', 求和:'\\sum_{i=1}^{n} x_i',
  矩阵:'\\begin{bmatrix}a & b \\\\ c & d\\end{bmatrix}',
}
const replacing=ref(false)
const floatingPlacement=ref<'below'|'above'|'center'>('below')
const floatingStyle=ref<Record<string,string>>({})

let range:Range|undefined
let activeAtom:HTMLElement|null=null
let anchorEl:HTMLElement|null=null
let anchorRange:Range|null=null
let start=0,end=0
let rafId=0
let resizeObserver:ResizeObserver|null=null

function target(){return wrapper.value?.querySelector<HTMLElement>('.formula-target textarea,.formula-target [contenteditable="true"]')}
const preview=computed(()=>{
  try{return {html:formulaPreview(tex.value,display.value),error:''}}
  catch(e){return {html:'',error:e instanceof Error ? e.message.replace('KaTeX parse error: ','') : '公式语法错误'}}
})

function isValidRect(rect:DOMRect|null|undefined):rect is DOMRect{
  return !!rect && (rect.width>0 || rect.height>0 || rect.top>0 || rect.left>0)
}

function getAnchorRect():DOMRect|null{
  if(anchorEl && document.contains(anchorEl)){
    const rect=anchorEl.getBoundingClientRect()
    if(isValidRect(rect)) return rect
  }
  if(anchorRange){
    try{
      const rects=anchorRange.getClientRects()
      if(rects.length>0 && isValidRect(rects[0])) return rects[0]
      const rect=anchorRange.getBoundingClientRect()
      if(isValidRect(rect)) return rect
      const sc=anchorRange.startContainer
      const fallbackEl=sc instanceof Element ? sc : sc.parentElement
      if(fallbackEl && document.contains(fallbackEl)){
        const fbRect=fallbackEl.getBoundingClientRect()
        if(isValidRect(fbRect)){
          return new DOMRect(fbRect.left,fbRect.top,Math.min(fbRect.width,24),Math.min(fbRect.height,28))
        }
      }
    }catch{
      // Detached range; fall back to centered placement
    }
  }
  return null
}

function updateFloatingPosition(){
  if(!props.floating) return
  const vw=window.innerWidth
  const vh=window.innerHeight
  const panel=panelRef.value
  const panelW=panel?.offsetWidth || Math.min(432,vw-SAFE_X*2)
  const panelH=panel?.offsetHeight || 280
  const maxTop=Math.max(SAFE_TOP,vh-SAFE_BOTTOM-panelH)
  const maxLeft=Math.max(SAFE_X,vw-panelW-SAFE_X)
  const anchorRect=getAnchorRect()

  if(!anchorRect){
    floatingPlacement.value='center'
    const left=Math.round(Math.max(SAFE_X,Math.min((vw-panelW)/2,maxLeft)))
    const top=Math.round(Math.max(SAFE_TOP,Math.min((vh-panelH)*0.36,maxTop)))
    floatingStyle.value={top:`${top}px`,left:`${left}px`}
    return
  }

  const idealLeft=anchorRect.left+anchorRect.width/2-panelW/2
  const left=Math.round(Math.max(SAFE_X,Math.min(idealLeft,maxLeft)))

  const spaceBelow=vh-SAFE_BOTTOM-(anchorRect.bottom+ANCHOR_GAP)
  const spaceAbove=(anchorRect.top-ANCHOR_GAP)-SAFE_TOP

  let top:number
  if(spaceBelow>=panelH){
    floatingPlacement.value='below'
    top=anchorRect.bottom+ANCHOR_GAP
  }else if(spaceAbove>=panelH){
    floatingPlacement.value='above'
    top=anchorRect.top-ANCHOR_GAP-panelH
  }else if(spaceBelow>=spaceAbove){
    floatingPlacement.value='below'
    top=Math.min(anchorRect.bottom+ANCHOR_GAP,maxTop)
  }else{
    floatingPlacement.value='above'
    top=Math.max(SAFE_TOP,anchorRect.top-ANCHOR_GAP-panelH)
  }

  top=Math.round(Math.max(SAFE_TOP,Math.min(top,maxTop)))
  floatingStyle.value={top:`${top}px`,left:`${left}px`}
}

function scheduleFloatingPosition(){
  if(!open.value || !props.floating) return
  if(rafId) return
  rafId=window.requestAnimationFrame(()=>{
    rafId=0
    updateFloatingPosition()
  })
}

function onOutsidePointerDown(event:PointerEvent){
  if(!open.value || !props.floating) return
  const targetEl=event.target as Element|null
  if(!targetEl) return
  if(panelRef.value?.contains(targetEl)) return
  if(targetEl.closest('.app-select-popover, .app-select-menu, .dict-dialog, .toolbar-formula-btn, .formula-trigger')) return
  const clickedAtom=targetEl.closest<HTMLElement>('.rich-math-atom')
  if(clickedAtom && wrapper.value?.contains(clickedAtom)) return
  cancel(false)
}

function attachFloatingListeners(){
  window.addEventListener('resize',scheduleFloatingPosition,{passive:true})
  window.addEventListener('scroll',scheduleFloatingPosition,{capture:true,passive:true})
  document.addEventListener('pointerdown',onOutsidePointerDown,true)
}

function detachFloatingListeners(){
  window.removeEventListener('resize',scheduleFloatingPosition)
  window.removeEventListener('scroll',scheduleFloatingPosition,true)
  document.removeEventListener('pointerdown',onOutsidePointerDown,true)
  if(rafId){
    window.cancelAnimationFrame(rafId)
    rafId=0
  }
  resizeObserver?.disconnect()
  resizeObserver=null
}

watch(
  ()=>[open.value,props.floating] as const,
  ([isOpen,isFloating])=>{
    detachFloatingListeners()
    if(isOpen && isFloating){
      attachFloatingListeners()
      void nextTick(()=>{
        updateFloatingPosition()
        if(panelRef.value && typeof ResizeObserver!=='undefined'){
          resizeObserver=new ResizeObserver(()=>scheduleFloatingPosition())
          resizeObserver.observe(panelRef.value)
        }
      })
    }
  },
)

watch(
  ()=>[tex.value,display.value,preview.value.html,preview.value.error] as const,
  ()=>{
    if(open.value && props.floating){
      void nextTick(updateFloatingPosition)
    }
  },
)

onBeforeUnmount(detachFloatingListeners)

function focusField(){
  field.value?.focus({preventScroll:true})
}

function clearSelectedAtom(){
  if(activeAtom){
    activeAtom.classList.remove('rich-math-selected')
    activeAtom=null
  }
  for(const el of wrapper.value?.querySelectorAll('.rich-math-selected') ?? []){
    el.classList.remove('rich-math-selected')
  }
}
function placeCaretAfter(node:Node){
  const sel=window.getSelection()
  if(!sel) return
  const nextRange=document.createRange()
  nextRange.setStartAfter(node)
  nextRange.collapse(true)
  sel.removeAllRanges()
  sel.addRange(nextRange)
}
function openForAtom(atom:HTMLElement){
  clearSelectedAtom()
  activeAtom=atom
  anchorEl=atom
  anchorRange=null
  atom.classList.add('rich-math-selected')
  range=undefined
  const raw=(atom.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? atom.textContent ?? '').trim()
  const match=formulaAt(raw,0,raw.length)
  tex.value=atom.dataset.tex ?? match?.tex ?? raw
  display.value=atom.dataset.mathMode==='display' || atom.matches('.display,.katex-display') || !!match?.display
  replacing.value=true
  if(props.floating) updateFloatingPosition()
  open.value=true
  void nextTick(()=>{
    if(props.floating) updateFloatingPosition()
    focusField()
  })
}
function findAtomAtSelection(el:HTMLElement, currentRange:Range):HTMLElement|null{
  const node=currentRange.commonAncestorContainer
  const parent=node instanceof Element ? node : node.parentElement
  const direct=parent?.closest<HTMLElement>('.rich-math-atom, .math, .katex-display') ?? parent?.closest<HTMLElement>('.katex')
  if(direct && el.contains(direct)) return direct
  if(currentRange.startContainer instanceof Element){
    const atStart=currentRange.startContainer.childNodes[currentRange.startOffset]
    if(atStart instanceof HTMLElement && atStart.matches('.rich-math-atom') && el.contains(atStart)) return atStart
    if(currentRange.collapsed && currentRange.startOffset>0){
      const before=currentRange.startContainer.childNodes[currentRange.startOffset-1]
      if(before instanceof HTMLElement && before.matches('.rich-math-atom') && el.contains(before)) return before
    }
  }
  return null
}
function begin(){
  const el=target()
  if(!el) return
  clearSelectedAtom()
  anchorEl=null
  anchorRange=null
  range=undefined
  replacing.value=false
  tex.value=''
  if(el instanceof HTMLTextAreaElement){
    start=el.selectionStart
    end=el.selectionEnd
    const match=formulaAt(el.value,start,end)
    if(match){
      start=match.start
      end=match.end
      tex.value=match.tex
      display.value=match.display
      replacing.value=true
    }else{
      tex.value=el.value.slice(start,end)
    }
    if(props.htmlSource) tex.value=tex.value.replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&')
  }else{
    const selection=window.getSelection()
    if(selection?.rangeCount && el.contains(selection.getRangeAt(0).commonAncestorContainer)){
      range=selection.getRangeAt(0).cloneRange()
      anchorRange=range.cloneRange()
      const node=range.commonAncestorContainer
      const parent=node instanceof Element ? node : node.parentElement
      const atom=findAtomAtSelection(el,range)
      if(atom && el.contains(atom)){
        if(props.richMath && !props.htmlSource && atom.classList.contains('rich-math-atom')){
          openForAtom(atom)
          return
        }
        anchorEl=atom
        const raw=(atom.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? atom.textContent ?? '').trim()
        const match=formulaAt(raw,0,raw.length)
        tex.value=atom.dataset.tex ?? match?.tex ?? raw
        display.value=atom.dataset.mathMode==='display' || atom.matches('.display,.katex-display') || !!match?.display
        range.selectNode(atom)
        replacing.value=true
      }else{
        const cmLine=parent?.closest<HTMLElement>('.cm-line')
        if(cmLine && el.contains(cmLine)){
          const lineText=cmLine.textContent ?? ''
          const beforeRange=document.createRange()
          beforeRange.selectNodeContents(cmLine)
          beforeRange.setEnd(range.startContainer,range.startOffset)
          const startOff=beforeRange.toString().length
          const endOff=startOff+range.toString().length
          const match=formulaAt(lineText,startOff,endOff)
          if(match){
            const walker=document.createTreeWalker(cmLine,NodeFilter.SHOW_TEXT)
            let acc=0, sNode:Node|null=null, sPos=0, eNode:Node|null=null, ePos=0
            let t=walker.nextNode()
            while(t){
              const len=(t.textContent ?? '').length
              if(!sNode && acc+len>=match.start){ sNode=t; sPos=match.start-acc }
              if(!eNode && acc+len>=match.end){ eNode=t; ePos=match.end-acc; break }
              acc+=len
              t=walker.nextNode()
            }
            if(sNode && eNode){
              range.setStart(sNode,sPos)
              range.setEnd(eNode,ePos)
              tex.value=match.tex
              display.value=match.display
              replacing.value=true
            }
          }else{
            tex.value=range.toString()
          }
        }else{
          const match=node instanceof Text && formulaAt(node.data,range.startOffset,range.endOffset)
          if(match){
            range.setStart(node,match.start)
            range.setEnd(node,match.end)
            tex.value=match.tex
            display.value=match.display
            replacing.value=true
          }else{
            tex.value=range.toString()
          }
        }
      }
    }
  }
  if(props.floating) updateFloatingPosition()
  open.value=true
  void nextTick(()=>{
    if(props.floating) updateFloatingPosition()
    focusField()
  })
}
function insert(){
  const el=target()
  if(!el || !tex.value.trim() || preview.value.error) return
  if(props.richMath && !props.htmlSource && props.onRichMathApply){
    const targetAtom=activeAtom
    clearSelectedAtom()
    props.onRichMathApply({tex:tex.value,display:display.value,atom:targetAtom})
    anchorEl=null
    anchorRange=null
    open.value=false
    return
  }
  if(props.richMath && !props.htmlSource && !(el instanceof HTMLTextAreaElement)){
    if(activeAtom && el.contains(activeAtom)){
      const targetAtom=activeAtom
      updateRichMathAtom(targetAtom,tex.value,display.value)
      clearSelectedAtom()
      el.focus({preventScroll:true})
      placeCaretAfter(targetAtom)
    }else{
      const atom=createRichMathAtom(tex.value,display.value)
      el.focus({preventScroll:true})
      if(!range || !el.contains(range.commonAncestorContainer)){
        range=document.createRange()
        range.selectNodeContents(el)
        range.collapse(false)
      }
      range.deleteContents()
      range.insertNode(atom)
      placeCaretAfter(atom)
    }
    el.dispatchEvent(new Event('input',{bubbles:true}))
    anchorEl=null
    anchorRange=null
    open.value=false
    return
  }
  const value=display.value?'\\['+tex.value+'\\]':'\\('+tex.value+'\\)'
  if(el instanceof HTMLTextAreaElement){
    const escaped=props.htmlSource ? value.replaceAll('&','&amp;').replaceAll('<','&lt;') : value
    el.setRangeText(escaped,start,end,'end')
    el.dispatchEvent(new Event('input',{bubbles:true}))
    el.focus({preventScroll:true})
  }else{
    el.focus({preventScroll:true})
    if(!range){range=document.createRange();range.selectNodeContents(el);range.collapse(false)}
    const sel=window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
    document.execCommand('insertText',false,value)
  }
  anchorEl=null
  anchorRange=null
  open.value=false
}
function keys(e:KeyboardEvent){
  if(open.value || e.isComposing || e.repeat || e.shiftKey || e.metaKey || e.code!=='KeyM') return
  if((shortcut.value==='Ctrl+M' && e.ctrlKey && !e.altKey) || (shortcut.value==='Alt+M' && e.altKey && !e.ctrlKey)){
    e.preventDefault();begin()
  }
}
function localStorageSet(){localStorage.setItem(preference,shortcut.value)}
function refreshShortcut(){shortcut.value=localStorage.getItem(preference)??'Ctrl+M'}
function cancel(restoreFocus=true){
  if(props.richMath && !props.htmlSource && props.onRichMathCancel){
    clearSelectedAtom()
    anchorEl=null
    anchorRange=null
    open.value=false
    props.onRichMathCancel(restoreFocus)
    return
  }
  const prevAtom=activeAtom
  clearSelectedAtom()
  anchorEl=null
  anchorRange=null
  open.value=false
  if(!restoreFocus) return
  const el=target()
  el?.focus({preventScroll:true})
  if(prevAtom && el && el.contains(prevAtom)){
    placeCaretAfter(prevAtom)
  }
}
function pickFromDict(snippet:LatexSnippet){tex.value=snippet.insert;void nextTick(focusField)}

defineExpose({ openForAtom, begin, cancel, clearSelectedAtom, isOpen: open })
</script>
<template><div class="formula-tools" ref="wrapper" @focusin="refreshShortcut" @keydown="keys">
  <div class="formula-target"><slot/></div>
  <button v-if="!hideTrigger" type="button" class="formula-trigger" @mousedown.prevent @click="begin" :aria-expanded="open">
    <span aria-hidden="true">ƒ</span> 插入公式 <kbd v-if="shortcut!=='关闭'">{{shortcut}}</kbd>
  </button>
  <Teleport to="body" :disabled="!floating">
    <div
      v-if="open"
      ref="panelRef"
      class="formula-panel"
      :class="{ 'formula-panel-floating': floating }"
      :data-placement="floating ? floatingPlacement : undefined"
      :style="floating ? floatingStyle : undefined"
      role="dialog"
      aria-label="公式编辑面板"
      @keydown.esc.stop.prevent="cancel(true)"
      @keydown.ctrl.enter.stop.prevent="insert"
    >
      <div class="formula-options">
        <div class="formula-option-item" title="公式显示方式">
          <AppSelect v-model="display" aria-label="公式样式" size="sm" :options="displayOptions" />
        </div>
        <div class="formula-option-item" title="打开公式面板快捷键">
          <AppSelect v-model="shortcut" aria-label="快捷键" size="sm" :options="shortcutOptions" @change="localStorageSet" />
        </div>
        <button type="button" class="btn-ghost btn-sm formula-dict-btn" @click="dict?.open()">命令字典</button>
      </div>
      <div class="formula-presets" role="group" aria-label="常用公式模板">
        <button v-for="(value, name) in templates" :key="name" type="button" class="formula-preset-btn" @click="tex = value; focusField()">
          {{ name }}
        </button>
      </div>
      <label class="formula-field">
        <span class="formula-field-head">
          <span>LaTeX 公式</span>
          <span class="formula-field-hint">Ctrl+Enter 插入</span>
        </span>
        <SmartTextarea ref="field" v-model="tex" always-math rows="2" placeholder="\frac{a}{b}（输入 \ 或中文如「分数」自动补全）" />
      </label>
      <p v-if="preview.error" role="alert">{{ preview.error }}</p>
      <div v-else-if="preview.html" class="formula-preview" aria-label="公式预览" v-html="preview.html" />
      <div class="formula-footer">
        <button type="button" class="btn-ghost btn-sm" @click="cancel(true)">关闭公式面板</button>
        <button type="button" class="btn-primary btn-sm" :disabled="!tex.trim() || !!preview.error" @click="insert">
          {{ replacing ? '替换公式' : '插入到光标处' }}
        </button>
      </div>
    </div>
  </Teleport>
  <CommandDictionaryModal ref="dict" @insert="pickFromDict"/>
</div></template>
