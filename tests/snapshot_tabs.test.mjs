import test from 'node:test'
import assert from 'node:assert/strict'

import { SnapshotTabs, isSingleFrameworkTabset } from '../src/lib/snapshotTabs.ts'
import { variantStorageKey } from '../src/lib/frameworkScope.ts'

// Minimal DOM & globals shim so SnapshotTabs can be tested directly in Node without jsdom.
function createFakeElement({
  tag = 'div',
  id = '',
  classes = [],
  attrs = {},
  textContent = '',
} = {}) {
  const classSet = new Set(classes)
  const attrMap = new Map(Object.entries(attrs))
  if (id) attrMap.set('id', id)
  const children = []
  let focused = false

  const el = {
    tagName: tag.toUpperCase(),
    id,
    textContent,
    hidden: false,
    tabIndex: 0,
    children,
    classList: {
      add: (...names) => names.forEach(n => classSet.add(n)),
      remove: (...names) => names.forEach(n => classSet.delete(n)),
      contains: name => classSet.has(name),
      toggle: (name, force) => {
        if (force === undefined) {
          if (classSet.has(name)) {
            classSet.delete(name)
            return false
          }
          classSet.add(name)
          return true
        }
        if (force) classSet.add(name)
        else classSet.delete(name)
        return Boolean(force)
      },
    },
    getAttribute: name => (attrMap.has(name) ? attrMap.get(name) : null),
    setAttribute: (name, value) => attrMap.set(name, String(value)),
    focus: () => {
      focused = true
    },
    get _focused() {
      return focused
    },
    contains(node) {
      if (node === el) return true
      return children.some(c => c.contains(node))
    },
    appendChild(child) {
      children.push(child)
      return child
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] ?? null
    },
    querySelectorAll(selector) {
      if (selector === '.panel-tabset') {
        const out = []
        const walk = node => {
          for (const c of node.children) {
            if (c.classList.contains('panel-tabset')) out.push(c)
            walk(c)
          }
        }
        walk(el)
        return out
      }
      if (selector === ':scope > [role="tablist"] [role="tab"]') {
        const tablist = children.find(c => c.getAttribute('role') === 'tablist')
        if (!tablist) return []
        const out = []
        const walk = node => {
          for (const c of node.children) {
            if (c.getAttribute('role') === 'tab') out.push(c)
            walk(c)
          }
        }
        walk(tablist)
        return out
      }
      if (selector === ':scope > .tab-content') {
        const content = children.find(c => c.classList.contains('tab-content'))
        return content ? [content] : []
      }
      if (selector.startsWith(':scope > .tab-content > #')) {
        const targetId = selector.slice(':scope > .tab-content > #'.length)
        const content = children.find(c => c.classList.contains('tab-content'))
        if (!content) return []
        const match = content.children.find(c => c.id === targetId)
        return match ? [match] : []
      }
      return []
    },
  }
  return el
}

function buildTabset({ group = '', contentGroup = '', tabs = [] }) {
  const attrs = group ? { 'data-group': group } : {}
  const tabset = createFakeElement({ classes: ['panel-tabset'], attrs })
  const tablist = createFakeElement({ tag: 'ul', classes: ['nav', 'nav-tabs'], attrs: { role: 'tablist' } })
  const contentAttrs = contentGroup ? { 'data-group': contentGroup } : {}
  const content = createFakeElement({ classes: ['tab-content'], attrs: contentAttrs })
  tabset.appendChild(tablist)
  tabset.appendChild(content)

  const links = []
  const panels = []
  tabs.forEach((tab, idx) => {
    const id = tab.id || `tab-${idx + 1}`
    const li = createFakeElement({ tag: 'li' })
    const link = createFakeElement({
      tag: 'a',
      textContent: tab.name,
      attrs: {
        role: 'tab',
        'aria-controls': id,
        'aria-selected': idx === 0 ? 'true' : 'false',
      },
    })
    li.appendChild(link)
    tablist.appendChild(li)

    const panel = createFakeElement({
      id,
      classes: ['tab-pane'],
      textContent: tab.body || tab.name,
      attrs: { role: 'tabpanel' },
    })
    content.appendChild(panel)
    links.push(link)
    panels.push(panel)
  })
  return { tabset, tablist, content, links, panels }
}

function withFakeBrowserGlobals(fn) {
  const store = new Map()
  const prevCss = globalThis.CSS
  const prevStorage = globalThis.localStorage
  globalThis.CSS = { escape: s => String(s) }
  globalThis.localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
    clear: () => store.clear(),
  }
  try {
    fn(store)
  } finally {
    if (prevCss === undefined) delete globalThis.CSS
    else globalThis.CSS = prevCss
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
  }
}

test('single .panel-tabset with data-group="framework" promotes to top framework bar and seamless mode', () => {
  withFakeBrowserGlobals(store => {
    const root = createFakeElement()
    const ts = buildTabset({
      group: 'framework',
      contentGroup: 'framework',
      tabs: [
        { id: 't1', name: 'PyTorch', body: 'https://d2l.discourse.group/t/1796' },
        { id: 't2', name: 'TensorFlow', body: 'https://d2l.discourse.group/t/1795' },
        { id: 't3', name: 'JAX', body: 'https://d2l.discourse.group/t/17984' },
        { id: 't4', name: 'MXNet', body: 'https://d2l.discourse.group/t/1797' },
      ],
    })
    root.appendChild(ts.tabset)

    const tabs = new SnapshotTabs(root)
    assert.deepEqual(tabs.frameworkOptions, ['PyTorch', 'TensorFlow', 'JAX', 'MXNet'])
    assert.equal(tabs.activeFramework, 'PyTorch')
    assert.equal(ts.tabset.classList.contains('framework-seamless'), true)
    assert.equal(ts.panels[0].hidden, false)
    assert.equal(ts.panels[1].hidden, true)

    tabs.setFramework('JAX')
    assert.equal(tabs.activeFramework, 'JAX')
    assert.equal(ts.panels[0].hidden, true)
    assert.equal(ts.panels[2].hidden, false)
    assert.equal(store.get(variantStorageKey(['PyTorch', 'TensorFlow', 'JAX', 'MXNet'])), 'JAX')

    // Compare mode toggle turns seamless off and back on.
    tabs.setSeamless(false)
    assert.equal(ts.tabset.classList.contains('framework-seamless'), false)
    tabs.setSeamless(true)
    assert.equal(ts.tabset.classList.contains('framework-seamless'), true)
  })
})

test('single .panel-tabset with known framework labels (without data-group) promotes cleanly', () => {
  withFakeBrowserGlobals(() => {
    const root = createFakeElement()
    const ts = buildTabset({
      tabs: [
        { id: 'pt', name: 'PyTorch' },
        { id: 'tf', name: 'TensorFlow' },
      ],
    })
    root.appendChild(ts.tabset)

    const tabs = new SnapshotTabs(root)
    assert.deepEqual(tabs.frameworkOptions, ['PyTorch', 'TensorFlow'])
    assert.equal(ts.tabset.classList.contains('framework-seamless'), true)
  })
})

test('single non-framework .panel-tabset is NOT promoted to framework bar or seamless mode', () => {
  withFakeBrowserGlobals(() => {
    const root = createFakeElement()
    const ts = buildTabset({
      tabs: [
        { id: 'a', name: '概述' },
        { id: 'b', name: '示例' },
        { id: 'c', name: '习题' },
      ],
    })
    root.appendChild(ts.tabset)

    const tabs = new SnapshotTabs(root)
    assert.deepEqual(tabs.frameworkOptions, [])
    assert.equal(tabs.activeFramework, '')
    assert.equal(ts.tabset.classList.contains('framework-seamless'), false)
    assert.equal(ts.panels[0].hidden, false)
    assert.equal(ts.panels[1].hidden, true)

    // Local independent tab activation still works.
    assert.equal(tabs.activate(ts.links[1]), true)
    assert.equal(ts.panels[0].hidden, true)
    assert.equal(ts.panels[1].hidden, false)
  })
})

test('single tabset with only 1 framework label or 1 tab is not misclassified', () => {
  withFakeBrowserGlobals(() => {
    const mixed = buildTabset({
      tabs: [
        { id: 'a', name: 'PyTorch' },
        { id: 'b', name: '说明' },
      ],
    })
    assert.equal(isSingleFrameworkTabset(mixed.tabset, ['PyTorch', '说明']), false)

    const onlyOne = buildTabset({
      group: 'framework',
      tabs: [{ id: 'a', name: 'PyTorch' }],
    })
    const root = createFakeElement()
    root.appendChild(onlyOne.tabset)
    const tabs = new SnapshotTabs(root)
    assert.deepEqual(tabs.frameworkOptions, [])
    assert.equal(onlyOne.tabset.classList.contains('framework-seamless'), false)
  })
})

test('multi-tabset repeating non-framework variant family still unifies without hardcoding', () => {
  withFakeBrowserGlobals(() => {
    const root = createFakeElement()
    const ts1 = buildTabset({ tabs: [{ id: 'm1', name: 'macOS' }, { id: 'l1', name: 'Linux' }] })
    const ts2 = buildTabset({ tabs: [{ id: 'm2', name: 'macOS' }, { id: 'l2', name: 'Linux' }] })
    root.appendChild(ts1.tabset)
    root.appendChild(ts2.tabset)

    const tabs = new SnapshotTabs(root)
    assert.deepEqual(tabs.frameworkOptions, ['macOS', 'Linux'])
    assert.equal(ts1.tabset.classList.contains('framework-seamless'), true)
    assert.equal(ts2.tabset.classList.contains('framework-seamless'), true)
    tabs.setFramework('Linux')
    assert.equal(ts1.panels[1].hidden, false)
    assert.equal(ts2.panels[1].hidden, false)
  })
})
