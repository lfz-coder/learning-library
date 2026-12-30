import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BUILTIN_SOURCE_KINDS,
  buildKindSelectOptions,
  getSourceKindIcon,
  getSourceKindLabel,
  getSourceKindMeta,
  getSourceKindSearchText,
  inferKindForFormat,
  inferKindFromProbe,
  inferKindFromUrl,
  isUploadSource,
  normalizeSourceKind,
} from '../src/lib/sourceKinds.ts'

test('BUILTIN_SOURCE_KINDS defines 9 canonical kinds in exact order with icons and labels', () => {
  assert.deepEqual(
    BUILTIN_SOURCE_KINDS.map(k => [k.value, k.label, k.icon]),
    [
      ['book', '书籍', 'book'],
      ['course', '课程', 'graduation-cap'],
      ['paper', '论文', 'scroll-text'],
      ['docs', '文档', 'book-text'],
      ['article', '文章', 'newspaper'],
      ['video', '视频', 'video'],
      ['audio', '音频', 'headphones'],
      ['notes', '笔记', 'notebook-pen'],
      ['website', '网站', 'globe'],
    ],
  )
  for (const item of BUILTIN_SOURCE_KINDS) {
    assert.ok(item.description.length > 0)
    assert.ok(item.aliases.length >= 2)
  }
})

test('getSourceKindMeta / Label / Icon handle canonical, legacy, whitespace, unknown, and empty values', () => {
  assert.equal(normalizeSourceKind('  PAPER '), 'paper')
  assert.equal(getSourceKindLabel('  PAPER '), '论文')
  assert.equal(getSourceKindIcon('  PAPER '), 'scroll-text')

  assert.equal(normalizeSourceKind('web'), 'website')
  assert.equal(getSourceKindLabel('web'), '网站')
  assert.equal(getSourceKindIcon('web'), 'globe')

  assert.equal(normalizeSourceKind('file'), 'file')
  assert.equal(getSourceKindLabel('file'), '文件')
  assert.equal(getSourceKindIcon('file'), 'file-text')

  assert.equal(normalizeSourceKind('thesis'), 'thesis')
  assert.equal(getSourceKindLabel('thesis'), 'thesis')
  assert.equal(getSourceKindIcon('thesis'), 'tag')

  assert.equal(normalizeSourceKind(''), 'website')
  assert.equal(getSourceKindLabel(undefined), '网站')
  assert.equal(getSourceKindMeta(null).value, 'website')
})

test('buildKindSelectOptions returns 9 canonical options and appends legacy or custom current kind', () => {
  const base = buildKindSelectOptions('book')
  assert.equal(base.length, 9)
  assert.equal(base[0].value, 'book')
  assert.equal(base[0].icon, 'book')
  assert.equal(base[8].value, 'website')

  const fromWeb = buildKindSelectOptions('web')
  assert.equal(fromWeb.length, 9)

  const fromFile = buildKindSelectOptions('file')
  assert.equal(fromFile.length, 10)
  assert.equal(fromFile[9].value, 'file')
  assert.equal(fromFile[9].label, '文件')
  assert.equal(fromFile[9].icon, 'file-text')

  const fromCustom = buildKindSelectOptions('thesis')
  assert.equal(fromCustom.length, 10)
  assert.equal(fromCustom[9].value, 'thesis')
  assert.equal(fromCustom[9].label, 'thesis')
  assert.equal(fromCustom[9].icon, 'tag')
})

test('getSourceKindSearchText exposes Chinese label, key, and common aliases', () => {
  const audioText = getSourceKindSearchText('audio')
  assert.match(audioText, /音频/)
  assert.match(audioText, /audio/)
  assert.match(audioText, /播客/)

  const docsText = getSourceKindSearchText('docs')
  assert.match(docsText, /文档/)
  assert.match(docsText, /手册/)
  assert.match(docsText, /wiki/)

  assert.equal(getSourceKindSearchText('thesis'), 'thesis')
})

test('isUploadSource distinguishes upload origin, legacy file, manual notes, and legacy Android EPUB/PDF', () => {
  assert.equal(isUploadSource({ kind: 'paper', sourceOrigin: 'upload', homepage: '' }), true)
  assert.equal(isUploadSource({ kind: 'file', homepage: '' }), true)
  assert.equal(isUploadSource({ kind: 'notes', sourceOrigin: '', homepage: '' }), false)
  assert.equal(isUploadSource({ kind: 'notes', sourceOrigin: '', homepage: '' }, { localMode: true }), false)
  // Legacy Android EPUB/PDF had kind: 'book', homepage: '', sourceOrigin: undefined
  assert.equal(isUploadSource({ kind: 'book', homepage: '' }, { localMode: false }), false)
  assert.equal(isUploadSource({ kind: 'book', homepage: '' }, { localMode: true }), true)
  // Explicitly manual book with sourceOrigin: '' on Android is NOT upload
  assert.equal(isUploadSource({ kind: 'book', sourceOrigin: '', homepage: '' }, { localMode: true }), false)
  // Online book with homepage is never upload
  assert.equal(isUploadSource({ kind: 'book', homepage: 'https://zh.d2l.ai/' }, { localMode: true }), false)
  assert.equal(isUploadSource(null), false)
})

test('inferKindFromUrl infers content kind synchronously across common learning URLs', () => {
  assert.equal(inferKindFromUrl(''), 'notes')
  assert.equal(inferKindFromUrl('   '), 'notes')
  assert.equal(inferKindFromUrl('https://www.bilibili.com/video/BV1xx411c7mD'), 'video')
  assert.equal(inferKindFromUrl('https://youtu.be/dQw4w9WgXcQ'), 'video')
  assert.equal(inferKindFromUrl('https://example.com/lecture.mp4'), 'video')
  assert.equal(inferKindFromUrl('https://soundcloud.com/artist/track'), 'audio')
  assert.equal(inferKindFromUrl('https://example.com/podcast.mp3?token=1'), 'audio')
  assert.equal(inferKindFromUrl('https://arxiv.org/abs/2401.00001'), 'paper')
  assert.equal(inferKindFromUrl('https://openreview.net/forum?id=abc'), 'paper')
  assert.equal(inferKindFromUrl('https://example.com/whitepaper.pdf'), 'paper')
  assert.equal(inferKindFromUrl('https://blog.csdn.net/small_entreprene/category_12855243.html'), 'article')
  assert.equal(inferKindFromUrl('https://juejin.cn/post/7123456'), 'article')
  assert.equal(inferKindFromUrl('https://zhuanlan.zhihu.com/p/123456'), 'article')
  assert.equal(inferKindFromUrl('https://docs.python.org/3/'), 'docs')
  assert.equal(inferKindFromUrl('https://learnopengl-cn.github.io/01%20Getting%20started/01%20OpenGL/'), 'docs')
  assert.equal(inferKindFromUrl('https://fastapi.tiangolo.com/guide/intro/'), 'docs')
  assert.equal(inferKindFromUrl('https://en.wikipedia.org/w/index.php?title=Attention'), 'docs')
  assert.equal(inferKindFromUrl('https://peertube.example/w/abc123XYZ'), 'video')
  assert.equal(inferKindFromUrl('https://example.org/'), 'website')
})

test('inferKindFromProbe upgrades multi-episode videos to course and refines by media kind or finalUrl', () => {
  assert.equal(
    inferKindFromProbe('https://www.bilibili.com/video/BV1xx411c7mD', {
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      kind: 'video',
      title: '系列课',
      platform: 'bilibili',
      candidates: [],
      canHostLocally: true,
      videoProbe: {
        supported: true,
        platform: 'bilibili',
        url: 'https://www.bilibili.com/video/BV1xx411c7mD',
        qualities: [],
        episodes: [
          { id: '1', index: 1, title: 'P1', duration: 100, url: 'https://www.bilibili.com/video/BV1xx411c7mD?p=1' },
          { id: '2', index: 2, title: 'P2', duration: 100, url: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2' },
        ],
      },
    }),
    'course',
  )

  assert.equal(
    inferKindFromProbe('https://www.bilibili.com/video/BV1xx411c7mD', {
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      kind: 'video',
      title: '单集演讲',
      platform: 'bilibili',
      candidates: [],
      canHostLocally: true,
      videoProbe: {
        supported: true,
        platform: 'bilibili',
        url: 'https://www.bilibili.com/video/BV1xx411c7mD',
        qualities: [],
        episodes: [{ id: '1', index: 1, title: 'P1', duration: 100, url: 'https://www.bilibili.com/video/BV1xx411c7mD' }],
      },
    }),
    'video',
  )

  assert.equal(
    inferKindFromProbe('https://example.com/page', {
      url: 'https://example.com/page',
      kind: 'audio',
      title: '播客',
      platform: 'soundcloud',
      candidates: [],
      canHostLocally: true,
    }),
    'audio',
  )

  assert.equal(
    inferKindFromProbe('https://short.link/xyz', {
      url: 'https://short.link/xyz',
      finalUrl: 'https://arxiv.org/abs/1706.03762',
      kind: 'article',
      title: 'Attention Is All You Need',
      platform: 'web',
      candidates: [],
      canHostLocally: false,
    }),
    'paper',
  )
})

test('inferKindForFormat maps file extensions and local import formats to semantic kinds', () => {
  assert.equal(inferKindForFormat('epub'), 'book')
  assert.equal(inferKindForFormat('.PDF'), 'book')
  assert.equal(inferKindForFormat('mp4'), 'video')
  assert.equal(inferKindForFormat('video'), 'video')
  assert.equal(inferKindForFormat('mp3'), 'audio')
  assert.equal(inferKindForFormat('audio'), 'audio')
  assert.equal(inferKindForFormat('docx'), 'docs')
  assert.equal(inferKindForFormat('md'), 'docs')
  assert.equal(inferKindForFormat('html'), 'docs')
  assert.equal(inferKindForFormat('txt'), 'docs')
  assert.equal(inferKindForFormat('hwpx'), 'docs')
  assert.equal(inferKindForFormat('unknown'), 'docs')
})
