import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

// Import first (while document is undefined so @vue/runtime-dom stays SSR-safe),
// then install a minimal DOM shim for mermaid.ts runtime helpers.
const { renderMermaidSvg, __setMermaidLoaderForTest } = await import('../src/lib/mermaid.ts')

if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    documentElement: { dataset: { theme: 'paper' } },
    body: null,
    getElementById: () => null,
  }
}

function createFakeMermaidModule() {
  return {
    default: {
      initialize() {},
      async render(id, source) {
        return { svg: `<svg id="${id}">${source}</svg>` }
      },
    },
  }
}

test('renderMermaidSvg automatically retries transient dynamic import errors', async () => {
  let calls = 0
  __setMermaidLoaderForTest(async () => {
    calls += 1
    if (calls < 2) {
      throw new TypeError('Failed to fetch dynamically imported module: http://localhost:5178/node_modules/.vite/deps/mermaid.js?v=5de27e11')
    }
    return createFakeMermaidModule()
  })

  try {
    const res = await renderMermaidSvg('flowchart LR\n  A --> B')
    assert.ok('svg' in res, `expected svg, got ${JSON.stringify(res)}`)
    assert.match(res.svg, /<svg/)
    assert.equal(calls, 2)
  } finally {
    __setMermaidLoaderForTest(null)
  }
})

test('renderMermaidSvg clears rejected loader cache so subsequent renders recover', async () => {
  let calls = 0
  let shouldFail = true
  __setMermaidLoaderForTest(async () => {
    calls += 1
    if (shouldFail) {
      throw new TypeError('Failed to fetch dynamically imported module: http://localhost:5178/node_modules/.vite/deps/mermaid.js?v=5de27e11')
    }
    return createFakeMermaidModule()
  })

  try {
    const first = await renderMermaidSvg('flowchart LR\n  A --> B')
    assert.ok('error' in first, 'first render should report error when all retries fail')
    assert.equal(calls, 3, 'should attempt 3 times on dynamic import error')

    // Once Vite finishes re-optimizing, the next render must NOT stay poisoned
    shouldFail = false
    const second = await renderMermaidSvg('flowchart LR\n  A --> B')
    assert.ok('svg' in second, `second render should recover, got ${JSON.stringify(second)}`)
    assert.match(second.svg, /<svg/)
    assert.equal(calls, 4)
  } finally {
    __setMermaidLoaderForTest(null)
  }
})

test('vite.config.ts restricts optimizeDeps.entries to index.html and pre-bundles mermaid', () => {
  const viteConfig = fs.readFileSync(path.resolve('vite.config.ts'), 'utf-8')
  assert.match(viteConfig, /optimizeDeps\s*:\s*\{[\s\S]*entries\s*:\s*\[\s*['"]index\.html['"]\s*\]/)
  assert.match(viteConfig, /optimizeDeps\s*:\s*\{[\s\S]*include\s*:\s*\[[^\]]*['"]mermaid['"]/)
})
