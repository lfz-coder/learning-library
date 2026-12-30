import { createApp } from 'vue'
import '@fontsource/inter/400.css'
import '@fontsource/inter/600.css'
import '@fontsource/lora/400.css'
import '@fontsource/lora/600.css'
import '@fontsource/lora/700.css'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/600.css'
import '@fontsource/fira-code/400.css'
import '@fontsource/fira-code/600.css'
import 'lxgw-wenkai-lite-webfont/lxgwwenkailite-regular.css'
import 'lxgw-wenkai-lite-webfont/lxgwwenkailite-bold.css'
import App from './App.vue'
import './style.css'
import './styles/materials/index.css'
import { initMagneticInteractions } from './lib/magnetic'
import { initUiSoundInteractions } from './lib/uiSound'
import { initBackend } from './lib/backend'

initMagneticInteractions()
initUiSoundInteractions()

// Global auto-hide scrollbar activity tracker (zero layout thrash, works on every scroll container)
const scrollTimers = new WeakMap<Element, number>()
document.addEventListener(
  'scroll',
  event => {
    const target = event.target
    const el = target === document ? document.documentElement : target instanceof Element ? target : null
    if (!el) return
    el.classList.add('is-scrolling')
    const prev = scrollTimers.get(el)
    if (prev !== undefined) window.clearTimeout(prev)
    scrollTimers.set(
      el,
      window.setTimeout(() => {
        el.classList.remove('is-scrolling')
        scrollTimers.delete(el)
      }, 900),
    )
  },
  { capture: true, passive: true },
)

void initBackend()
  .then(() => { createApp(App).mount('#app') })
  .catch(err => {
    console.error('[learning-library] backend init failed:', err)
    document.getElementById('app')!.textContent = '资料初始化或恢复失败。请保留应用数据，检查可用空间后重启。' + String(err)
  })
