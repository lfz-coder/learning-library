import test from 'node:test'
import assert from 'node:assert/strict'

// Minimal DOM shim so PassageIndex can be unit-tested directly in Node without jsdom.
class FakeNode {
  constructor() {
    this.childNodes = []
    this.parentNode = null
  }
  appendChild(child) {
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  contains(node) {
    if (node === this) return true
    return this.childNodes.some(c => c.contains(node))
  }
}

class FakeText extends FakeNode {
  constructor(data) {
    super()
    this.data = data
  }
}

class FakeElement extends FakeNode {
  constructor(tag, { attrs = {}, rect = null } = {}) {
    super()
    this.tagName = tag.toUpperCase()
    this._attrs = new Map(Object.entries(attrs))
    this._rect = rect
  }
  hasAttribute(name) {
    return this._attrs.has(name)
  }
  getAttribute(name) {
    return this._attrs.has(name) ? this._attrs.get(name) : null
  }
  matches(selector) {
    const tag = this.tagName.toLowerCase()
    return selector.split(',').some(part => part.trim() === tag)
  }
  querySelector() {
    return null
  }
  getBoundingClientRect() {
    return this._rect ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
  }
}

function nodeOrder(root) {
  const list = []
  const walk = node => {
    list.push(node)
    for (const child of node.childNodes) walk(child)
  }
  walk(root)
  return list
}

function installDomGlobals(root, getCharRects) {
  globalThis.Text = FakeText
  globalThis.Element = FakeElement
  globalThis.Range = { START_TO_START: 0 }
  globalThis.window = {
    getComputedStyle: () => ({ display: 'inline' }),
  }

  class FakeRange {
    constructor() {
      this.startContainer = null
      this.startOffset = 0
      this.endContainer = null
      this.endOffset = 0
      this.collapsed = true
      this.commonAncestorContainer = root
    }
    setStart(node, offset) {
      this.startContainer = node
      this.startOffset = offset
      this._syncCollapsed()
    }
    setEnd(node, offset) {
      this.endContainer = node
      this.endOffset = offset
      this._syncCollapsed()
    }
    collapse() {
      this.endContainer = this.startContainer
      this.endOffset = this.startOffset
      this.collapsed = true
    }
    selectNode(node) {
      const parent = node.parentNode
      const idx = parent ? parent.childNodes.indexOf(node) : 0
      this.startContainer = parent ?? node
      this.startOffset = idx
      this.endContainer = parent ?? node
      this.endOffset = idx + 1
      this.collapsed = false
    }
    _syncCollapsed() {
      this.collapsed = this.startContainer === this.endContainer && this.startOffset === this.endOffset
    }
    compareBoundaryPoints(_how, other) {
      const order = nodeOrder(root)
      const posOf = (container, offset) => {
        if (container instanceof FakeText) return [order.indexOf(container), offset]
        const target = container.childNodes[offset]
        if (target) return [order.indexOf(target), 0]
        return [order.indexOf(container) + 1_000_000, offset]
      }
      const [aNode, aOff] = posOf(this.startContainer, this.startOffset)
      const [bNode, bOff] = posOf(other.startContainer, other.startOffset)
      if (aNode !== bNode) return aNode < bNode ? -1 : 1
      return aOff === bOff ? 0 : aOff < bOff ? -1 : 1
    }
    getClientRects() {
      return getCharRects(this.startContainer, this.startOffset, this.endOffset)
    }
  }

  globalThis.document = {
    createRange: () => new FakeRange(),
  }
  return FakeRange
}

const { PassageIndex } = await import('../src/lib/selectionAnchor.ts')

test('endRect skips trailing newline/whitespace across text nodes to return last visible glyph rect', () => {
  const root = new FakeElement('div')
  const ul = new FakeElement('ul')
  const li = new FakeElement('li')
  const liText = new FakeText('等下次退出时再继续清即可。')
  const trailingNl = new FakeText('\n')
  li.appendChild(liText)
  ul.appendChild(li)
  ul.appendChild(trailingNl)
  root.appendChild(ul)

  installDomGlobals(root, (node, start, end) => {
    const slice = node.data.slice(start, end)
    // Collapsed newline renders no client rect in browsers
    if (!slice.trim()) return []
    return [{ left: 100 + start * 14, top: 40, right: 100 + end * 14, bottom: 60, width: (end - start) * 14, height: 20 }]
  })

  const index = new PassageIndex(root)
  const quoteWithNewline = '等下次退出时再继续清即可。\n'
  const loc = index.locateWithStatus(undefined, quoteWithNewline)
  assert.ok(loc, 'should locate historical quote ending with \\n')

  const rect = index.endRect(loc.start, loc.length)
  assert.ok(rect, 'endRect must not return null when quote ends with \\n')
  assert.equal(rect.width, 14)
  assert.equal(rect.height, 20)
  // Last visible char is '。' at index 12 -> right = 100 + 13 * 14 = 282
  assert.equal(rect.right, 100 + 13 * 14)
})

test('endRect falls back to rects() when single-char rects are zero-sized or empty', () => {
  const root = new FakeElement('div')
  const p = new FakeElement('p')
  const textNode = new FakeText('hello\u200b')
  p.appendChild(textNode)
  root.appendChild(p)

  installDomGlobals(root, (node, start, end) => {
    // Single-char probe returns empty, whole-node range returns a valid rect
    if (end - start === 1) return []
    return [{ left: 10, top: 20, right: 70, bottom: 38, width: 60, height: 18 }]
  })

  const index = new PassageIndex(root)
  const rect = index.endRect(0, index.text.length)
  assert.ok(rect, 'endRect should fall back to rects() last box')
  assert.equal(rect.right, 70)
  assert.equal(rect.bottom, 38)
})

test('capture trims leading and trailing whitespace/newlines and keeps anchor fields consistent', () => {
  const root = new FakeElement('div')
  const ul = new FakeElement('ul')
  const li1 = new FakeElement('li')
  const t1 = new FakeText('前文段落。')
  const nl1 = new FakeText('\n')
  const li2 = new FakeElement('li')
  const t2 = new FakeText('中途杀掉清缓存进程会影响新进程吗？等下次退出时再继续清即可。')
  const nl2 = new FakeText('\n')
  const li3 = new FakeElement('li')
  const t3 = new FakeText('注册全局单例')

  li1.appendChild(t1)
  li2.appendChild(t2)
  li3.appendChild(t3)
  ul.appendChild(li1)
  ul.appendChild(nl1)
  ul.appendChild(li2)
  ul.appendChild(nl2)
  ul.appendChild(li3)
  root.appendChild(ul)

  const FakeRange = installDomGlobals(root, () => [])
  const index = new PassageIndex(root)

  // Simulate selection starting on trailing \n of li1 and ending after \n of li2
  const range = new FakeRange()
  range.setStart(nl1, 0)
  range.setEnd(nl2, 1)

  const passage = index.capture(range)
  assert.ok(passage, 'capture should succeed')
  assert.equal(passage.quote, t2.data)
  assert.equal(passage.anchor.exact, t2.data)
  assert.ok(!/^\s|\s$/.test(passage.quote), 'quote must not have leading/trailing whitespace')
  assert.equal(index.text.slice(passage.anchor.start, passage.anchor.start + passage.anchor.exact.length), passage.anchor.exact)
  assert.equal(passage.anchor.prefix, '前文段落。\n')
  assert.equal(passage.anchor.suffix, '\n注册全局单例')
})
