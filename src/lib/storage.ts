import type { PageState } from '../types/library';
const KEY='learning-library:page-states';
function isState(value: unknown): value is PageState { if(!value||typeof value!=='object') return false; const item=value as Record<string,unknown>; return typeof item.pageId==='string'&&typeof item.progress==='number'&&typeof item.note==='string'&&typeof item.favorite==='boolean' }
export function loadPageStates(): Record<string,PageState> { try { const parsed=JSON.parse(localStorage.getItem(KEY)||'{}'); return Object.fromEntries(Object.entries(parsed).filter(([,value])=>isState(value))) as Record<string,PageState> } catch { return {} } }
export function savePageState(state:PageState):void { const next=loadPageStates(); next[state.pageId]={...state,progress:Math.max(0,Math.min(100,state.progress)),updatedAt:state.updatedAt||new Date().toISOString()}; localStorage.setItem(KEY,JSON.stringify(next)) }
