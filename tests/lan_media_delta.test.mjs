import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'

import {
  scanLanMissingMedia,
  syncMissingLanMedia,
} from '../src/lib/lanTransfer.ts'

function createMemoryBlobFileStore() {
  const files = new Map()
  const writeBlobCalls = []
  return {
    files,
    writeBlobCalls,
    async writeText(relPath, content) {
      files.set(relPath, new TextEncoder().encode(content))
    },
    async writeBytes(relPath, data) {
      files.set(relPath, new Uint8Array(data))
    },
    async writeBlob(relPath, blob) {
      writeBlobCalls.push(relPath)
      const buf = new Uint8Array(await blob.arrayBuffer())
      files.set(relPath, buf)
    },
    async readText(relPath) {
      const b = files.get(relPath)
      return b ? new TextDecoder().decode(b) : null
    },
    async readBytes(relPath) {
      return files.get(relPath) ?? null
    },
    async statSize(relPath) {
      const b = files.get(relPath)
      return b ? b.byteLength : null
    },
    async exists(relPath) {
      return files.has(relPath)
    },
    async deletePath(relPath) {
      files.delete(relPath)
    },
    toPublicUrl(relPath) {
      return `/content/${relPath}`
    },
  }
}

function startMockLanMediaServer(pairCode, remoteFiles) {
  const downloadCounts = new Map()
  const server = http.createServer((req, res) => {
    const code = req.headers['x-pair-code']
    if (code !== pairCode) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === '/lan/media-manifest') {
      const list = Array.from(remoteFiles.entries()).map(([relPath, buf]) => ({
        relPath,
        size: buf.byteLength,
        sha256: crypto.createHash('sha256').update(buf).digest('hex'),
        contentType: relPath.endsWith('.mp4') ? 'video/mp4' : 'image/png',
      }))
      const totalBytes = list.reduce((a, b) => a + b.size, 0)
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' })
      res.end(JSON.stringify({ sourceId: null, totalFiles: list.length, totalBytes, files: list }))
      return
    }
    if (url.pathname === '/lan/media-file') {
      const relPath = url.searchParams.get('path') || ''
      const buf = remoteFiles.get(relPath)
      if (!buf) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Not found' }))
        return
      }
      downloadCounts.set(relPath, (downloadCounts.get(relPath) || 0) + 1)
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(buf.byteLength),
        'Accept-Ranges': 'bytes',
        Connection: 'close',
      })
      res.end(buf)
      return
    }
    res.writeHead(404)
    res.end()
  })

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        downloadCounts,
        close: () =>
          new Promise(r => {
            server.close(() => r())
            server.closeAllConnections?.()
          }),
      })
    })
  })
}

test('scanLanMissingMedia and syncMissingLanMedia use statSize + writeBlob and support cancel/resume', async () => {
  const pairCode = '482910'
  const remoteFiles = new Map([
    ['_media/existing.png', Buffer.from('already-on-phone-12345')],
    ['demo/assets/video-1.mp4', Buffer.alloc(64 * 1024, 0x41)],
    ['demo/assets/video-2.mp4', Buffer.alloc(48 * 1024, 0x42)],
    ['demo/assets/slides.pdf', Buffer.from('%PDF-1.7-complete-file')],
  ])

  const srv = await startMockLanMediaServer(pairCode, remoteFiles)
  try {
    const store = createMemoryBlobFileStore()
    // Pre-seed 1 matching file + 1 mismatched-size file
    await store.writeBytes('_media/existing.png', new Uint8Array(remoteFiles.get('_media/existing.png')))
    await store.writeBytes('demo/assets/slides.pdf', new Uint8Array(Buffer.from('short')))

    // 1. Scan diffs against statSize
    const scan1 = await scanLanMissingMedia(srv.baseUrl, pairCode, { fileStore: store })
    assert.equal(scan1.totalFiles, 4)
    assert.equal(scan1.skippedFiles, 1)
    assert.equal(scan1.missingFiles.length, 3)

    // 2. Start sync and abort right after the first file finishes
    const ac = new AbortController()
    const res1 = await syncMissingLanMedia(srv.baseUrl, pairCode, {
      files: scan1.missingFiles,
      fileStore: store,
      signal: ac.signal,
      onProgress(ev) {
        if (ev.downloadedFiles >= 1) {
          ac.abort()
        }
      },
    })
    assert.equal(res1.cancelled, true)
    assert.equal(res1.downloadedFiles, 1)
    assert.equal(store.writeBlobCalls.length, 1)

    // 3. Resume sync -> skips both the pre-existing file and the 1 already-downloaded file!
    const res2 = await syncMissingLanMedia(srv.baseUrl, pairCode, {
      fileStore: store,
    })
    assert.equal(res2.cancelled, false)
    assert.equal(res2.downloadedFiles, 2)
    assert.equal(res2.skippedFiles, 2)
    assert.equal(res2.failedFiles.length, 0)
    assert.equal(store.writeBlobCalls.length, 3)

    // Verify existing file was NEVER requested over the network and all files match exact remote bytes
    assert.equal(srv.downloadCounts.get('_media/existing.png') || 0, 0)
    for (const [rel, expected] of remoteFiles.entries()) {
      const actual = await store.readBytes(rel)
      assert.ok(actual, `Missing ${rel} after sync`)
      assert.equal(Buffer.compare(Buffer.from(actual), expected), 0, `Content mismatch for ${rel}`)
    }

    // 4. Subsequent scan finds 0 missing files
    const scanDone = await scanLanMissingMedia(srv.baseUrl, pairCode, { fileStore: store })
    assert.equal(scanDone.missingFiles.length, 0)
    assert.equal(scanDone.skippedFiles, 4)

    // 5. Same-size corrupted local file: fast scan skips, deep verifySha256 detects and repairs it
    const origPdf = remoteFiles.get('demo/assets/slides.pdf')
    await store.writeBytes('demo/assets/slides.pdf', new Uint8Array(Buffer.alloc(origPdf.byteLength, 0x58)))
    const fastScan = await scanLanMissingMedia(srv.baseUrl, pairCode, { fileStore: store })
    assert.equal(fastScan.missingFiles.length, 0)
    const deepScan = await scanLanMissingMedia(srv.baseUrl, pairCode, { fileStore: store, verifySha256: true })
    assert.equal(deepScan.missingFiles.length, 1)
    assert.equal(deepScan.missingFiles[0].relPath, 'demo/assets/slides.pdf')
    const repairRes = await syncMissingLanMedia(srv.baseUrl, pairCode, { fileStore: store, verifySha256: true })
    assert.equal(repairRes.downloadedFiles, 1)
    assert.equal(repairRes.failedFiles.length, 0)
    const repaired = await store.readBytes('demo/assets/slides.pdf')
    assert.equal(Buffer.compare(Buffer.from(repaired), origPdf), 0)
  } finally {
    await srv.close()
  }
})

test('syncMissingLanMedia retries transient 503, rejects corrupted SHA-256, continues on 404, and stops on 401', async () => {
  const pairCode = '771234'
  const goodBuf = Buffer.from('good-payload-content-0123456789')
  const flakyBuf = Buffer.from('flaky-recovered-payload-abcdef')
  const corruptExpectedBuf = Buffer.from('expected-bytes-123456')
  const corruptSentBuf = Buffer.from('tampered-bytes-123456') // exact same length!
  let flakyAttempts = 0
  let authExpired = false
  const hitLog = []

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (authExpired || req.headers['x-pair-code'] !== pairCode) {
      res.writeHead(401, { 'Content-Type': 'application/json', Connection: 'close' })
      res.end(JSON.stringify({ error: 'Expired' }))
      return
    }
    if (url.pathname === '/lan/media-manifest') {
      const mk = (relPath, buf) => ({
        relPath,
        size: buf.byteLength,
        sha256: crypto.createHash('sha256').update(buf).digest('hex'),
        contentType: 'application/octet-stream',
      })
      const files = [
        mk('s1/assets/flaky.bin', flakyBuf),
        mk('s1/assets/missing.bin', Buffer.from('not-on-disk')),
        mk('s1/assets/corrupt.bin', corruptExpectedBuf),
        mk('s1/assets/good.bin', goodBuf),
      ]
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' })
      res.end(JSON.stringify({ sourceId: 's1', totalFiles: files.length, totalBytes: 100, files }))
      return
    }
    if (url.pathname === '/lan/media-file') {
      const rel = url.searchParams.get('path') || ''
      hitLog.push(rel)
      if (rel === 's1/assets/flaky.bin') {
        flakyAttempts += 1
        if (flakyAttempts <= 2) {
          res.writeHead(503, { 'Content-Type': 'application/json', Connection: 'close' })
          res.end(JSON.stringify({ error: 'Temporary busy' }))
          return
        }
        res.writeHead(200, { 'Content-Length': String(flakyBuf.byteLength), Connection: 'close' })
        res.end(flakyBuf)
        return
      }
      if (rel === 's1/assets/missing.bin') {
        res.writeHead(404, { 'Content-Type': 'application/json', Connection: 'close' })
        res.end(JSON.stringify({ error: 'Not found' }))
        return
      }
      if (rel === 's1/assets/corrupt.bin') {
        res.writeHead(200, { 'Content-Length': String(corruptSentBuf.byteLength), Connection: 'close' })
        res.end(corruptSentBuf)
        return
      }
      if (rel === 's1/assets/good.bin') {
        res.writeHead(200, { 'Content-Length': String(goodBuf.byteLength), Connection: 'close' })
        res.end(goodBuf)
        return
      }
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    const store = createMemoryBlobFileStore()
    const res = await syncMissingLanMedia(baseUrl, pairCode, {
      fileStore: store,
      maxRetries: 2,
      retryBaseDelayMs: 5,
    })

    // flaky succeeded on 3rd try, good succeeded; missing (404) and corrupt (SHA-256 mismatch) failed
    assert.equal(flakyAttempts, 3)
    assert.equal(res.downloadedFiles, 2)
    assert.equal(res.failedFiles.length, 2)
    assert.ok(res.failedFiles.some(f => f.relPath === 's1/assets/missing.bin'))
    assert.ok(res.failedFiles.some(f => f.relPath === 's1/assets/corrupt.bin' && /SHA-256/.test(f.error)))
    assert.equal(await store.exists('s1/assets/corrupt.bin'), false, 'Corrupted file must not be written')
    assert.equal(Buffer.compare(Buffer.from(await store.readBytes('s1/assets/good.bin')), goodBuf), 0)

    // Now test 401 mid-batch immediately stops remaining files
    const store2 = createMemoryBlobFileStore()
    const files = [
      { relPath: 's1/assets/a.bin', size: 4, sha256: '', contentType: 'application/octet-stream' },
      { relPath: 's1/assets/b.bin', size: 4, sha256: '', contentType: 'application/octet-stream' },
      { relPath: 's1/assets/c.bin', size: 4, sha256: '', contentType: 'application/octet-stream' },
    ]
    authExpired = true
    hitLog.length = 0
    const res401 = await syncMissingLanMedia(baseUrl, pairCode, {
      files,
      fileStore: store2,
      maxRetries: 2,
      retryBaseDelayMs: 5,
    })
    assert.equal(res401.failedFiles.length, 1)
    assert.match(res401.failedFiles[0].error, /配对码已失效/)
    assert.equal(hitLog.length, 0) // 401 rejected before logging file hit, and only 1 attempt made
  } finally {
    await new Promise(r => {
      server.close(() => r())
      server.closeAllConnections?.()
    })
  }
})
