// Quarto/MkDocs/generic docs publish accessible tabs; this runtime activates them offline
// and automatically unifies any repeating multi-variant tab family (e.g., frameworks, languages, OS, package managers).
import { variantStorageKey } from './frameworkScope'

const KNOWN_FRAMEWORK_LABELS = new Set([
  'pytorch',
  'tensorflow',
  'jax',
  'mxnet',
  'paddle',
  'paddlepaddle',
  'mindspore',
  'keras',
  'flax',
  'onnx',
  'caffe',
  'chainer',
  'theano',
])

export function isSingleFrameworkTabset(el: Element, tabNames: string[]): boolean {
  if (tabNames.length < 2) return false
  const group = (el.getAttribute('data-group') ?? '').trim().toLowerCase()
  if (group === 'framework') return true
  const contentGroup = (el.querySelector(':scope > .tab-content')?.getAttribute('data-group') ?? '').trim().toLowerCase()
  if (contentGroup === 'framework') return true
  let matched = 0
  for (const name of tabNames) {
    if (KNOWN_FRAMEWORK_LABELS.has(name.trim().toLowerCase())) {
      matched += 1
      if (matched >= 2) return true
    }
  }
  return false
}

export class SnapshotTabs {
  private readonly sets: Array<{
    el: HTMLElement
    isVariant: boolean
    tabs: Array<{ link: HTMLElement; panel: HTMLElement; name: string }>
    activeName: string
  }> = []

  readonly frameworkOptions: string[] = []
  activeFramework = ''
  private storageKey = 'learning-library:tab:framework'

  constructor(root: HTMLElement) {
    const rawEntries: Array<{
      el: HTMLElement
      tabs: Array<{ link: HTMLElement; panel: HTMLElement; name: string }>
      chosenName: string
    }> = []

    const labelCounts = new Map<string, number>()
    const labelOrder: string[] = []

    for (const el of root.querySelectorAll<HTMLElement>('.panel-tabset')) {
      const tabs = Array.from(el.querySelectorAll<HTMLElement>(':scope > [role="tablist"] [role="tab"]')).flatMap(link => {
        const id = link.getAttribute('aria-controls')
        const panel = id && el.querySelector<HTMLElement>(':scope > .tab-content > #' + CSS.escape(id))
        return panel ? [{ link, panel, name: link.textContent?.trim() || id }] : []
      })
      if (!tabs.length) continue
      const chosen = tabs.find(t => t.link.getAttribute('aria-selected') === 'true') ?? tabs[0]
      rawEntries.push({ el, tabs, chosenName: chosen.name })
      if (tabs.length >= 2) {
        for (const t of tabs) {
          if (!labelCounts.has(t.name)) labelOrder.push(t.name)
          labelCounts.set(t.name, (labelCounts.get(t.name) ?? 0) + 1)
        }
      }
    }

    // Automatically detect any repeating tab family (labels appearing in >= 2 tabsets) — zero hardcoding!
    // Fallback: when a chapter only has 1 multi-tab .panel-tabset belonging to a framework switcher group
    // (e.g., data-group="framework" or >= 2 known framework labels), unify it into the top framework bar
    // with seamless styling so single-tabset chapters match multi-tabset chapters without catching ordinary tabs.
    const recurring = labelOrder.filter(name => (labelCounts.get(name) ?? 0) >= 2)
    const multiTabEntries = rawEntries.filter(raw => raw.tabs.length >= 2)
    let family: string[] = recurring.length >= 2 ? recurring : []
    if (!family.length && multiTabEntries.length === 1) {
      const single = multiTabEntries[0]
      const names = single.tabs.map(t => t.name)
      if (isSingleFrameworkTabset(single.el, names)) {
        family = names
      }
    }
    const familySet = new Set(family)

    for (const raw of rawEntries) {
      const isVariant = familySet.size > 0 && raw.tabs.some(t => familySet.has(t.name))
      this.sets.push({ el: raw.el, isVariant, tabs: raw.tabs, activeName: raw.chosenName })
    }

    if (family.length >= 2) {
      this.frameworkOptions.push(...family)
      this.storageKey = variantStorageKey(family)
      const saved =
        typeof localStorage !== 'undefined'
          ? localStorage.getItem(this.storageKey) || localStorage.getItem('learning-library:tab:framework')
          : null
      this.activeFramework =
        (saved && this.frameworkOptions.includes(saved) ? saved : this.frameworkOptions[0]) || ''
      for (const s of this.sets) {
        if (s.isVariant) {
          s.el.classList.add('framework-seamless')
          const match = s.tabs.find(t => t.name === this.activeFramework)
          if (match) {
            s.el.hidden = false
            this.paint(s, match.name)
          } else {
            s.el.hidden = true
          }
        } else {
          this.paint(s, s.activeName)
        }
      }
    } else {
      for (const s of this.sets) {
        this.paint(s, s.activeName)
      }
    }
  }

  private paint(set: (typeof this.sets)[number], name: string) {
    set.activeName = name
    for (const tab of set.tabs) {
      const on = tab.name === name
      tab.panel.hidden = !on
      tab.link.setAttribute('aria-selected', String(on))
      tab.link.tabIndex = on ? 0 : -1
    }
  }

  setFramework(name: string) {
    this.activeFramework = name
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(this.storageKey, name)
    }
    for (const s of this.sets) {
      if (!s.isVariant) continue
      const match = s.tabs.find(t => t.name === name)
      if (match) {
        s.el.hidden = false
        this.paint(s, match.name)
      } else {
        s.el.hidden = true
      }
    }
  }

  setSeamless(seamless: boolean) {
    for (const s of this.sets) {
      if (!s.isVariant) continue
      s.el.classList.toggle('framework-seamless', seamless)
    }
  }

  /** Local independent switch for individual tabsets. */
  activate(link: Element, direction?: string) {
    const set = this.sets.find(s => s.tabs.some(t => t.link === link))
    if (!set) return false
    let index = set.tabs.findIndex(t => t.link === link)
    if (direction === 'Home') index = 0
    if (direction === 'End') index = set.tabs.length - 1
    if (direction === 'ArrowRight') index = (index + 1) % set.tabs.length
    if (direction === 'ArrowLeft') index = (index - 1 + set.tabs.length) % set.tabs.length
    const chosen = set.tabs[index]
    this.paint(set, chosen.name)
    if (direction) chosen.link.focus()
    return true
  }

  /** Returns the variant tab label that owns `node`, or null if `node` is in shared prose. */
  variantOf(node: Node | undefined): string | null {
    if (!node) return null
    for (const set of this.sets) {
      if (!set.isVariant) continue
      const tab = set.tabs.find(t => t.panel.contains(node))
      if (tab) return tab.name
    }
    return null
  }

  reveal(node: Node) {
    for (const set of this.sets) {
      const tab = set.tabs.find(t => (set.el.hidden || t.panel.hidden) && t.panel.contains(node))
      if (tab) {
        if (set.isVariant && this.frameworkOptions.includes(tab.name)) {
          this.setFramework(tab.name)
        } else {
          set.el.hidden = false
          this.activate(tab.link)
        }
      }
    }
  }
}
