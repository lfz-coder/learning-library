import test from 'node:test'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

import {
  BUNDLED_APP_INFO,
  compareSemver,
  extractVersionCodeHint,
  isNewerRelease,
  parseSemver,
  pickApkAssetFromGithubRelease,
} from '../src/lib/appUpdate.ts'
import {
  normalizeLanBaseUrl,
  normalizePairCode,
} from '../src/lib/lanTransfer.ts'

test('bundled update metadata matches the package and Android release defaults', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
  const gradle = read('../android/app/build.gradle')
  assert.equal(BUNDLED_APP_INFO.versionName, JSON.parse(read('../package.json')).version)
  assert.equal(BUNDLED_APP_INFO.versionName, gradle.match(/androidVersionName'\) \?: '([^']+)'/)[1])
  assert.equal(BUNDLED_APP_INFO.versionCode, Number(gradle.match(/androidVersionCode'\) \?: (\d+)/)[1]))
})

test('parseSemver & compareSemver handle standard and v-prefixed versions', () => {
  assert.deepEqual(parseSemver('v0.4.0'), [0, 4, 0])
  assert.deepEqual(parseSemver('1.2.10'), [1, 2, 10])
  assert.equal(parseSemver('invalid'), null)

  assert.ok(compareSemver('0.4.0', '0.3.0') > 0)
  assert.ok(compareSemver('v1.0.0', '0.9.9') > 0)
  assert.equal(compareSemver('0.4.0', 'v0.4.0'), 0)
  assert.ok(compareSemver('0.3.9', '0.4.0') < 0)
})

test('isNewerRelease prioritizes versionCode and falls back to semver', () => {
  assert.equal(
    isNewerRelease({ versionName: '0.3.0', versionCode: 3 }, { versionName: '0.4.0', versionCode: 4 }),
    true,
  )
  assert.equal(
    isNewerRelease({ versionName: '0.4.0', versionCode: 4 }, { versionName: '0.4.0', versionCode: 4 }),
    false,
  )
  assert.equal(
    isNewerRelease({ versionName: '0.4.0', versionCode: 4 }, { versionName: '0.3.0', versionCode: 3 }),
    false,
  )
  // GitHub release without versionCode falls back to semver
  assert.equal(
    isNewerRelease({ versionName: '0.4.0', versionCode: 4 }, { versionName: '0.5.0', versionCode: 0 }),
    true,
  )
  assert.equal(
    isNewerRelease({ versionName: '0.4.0', versionCode: 4 }, { versionName: '0.4.0', versionCode: 0 }),
    false,
  )
  // Same versionName but higher versionCode (rebuild)
  assert.equal(
    isNewerRelease({ versionName: '0.4.0', versionCode: 4 }, { versionName: '0.4.0', versionCode: 5 }),
    true,
  )
})

test('extractVersionCodeHint parses versionCode metadata from release notes', () => {
  assert.equal(extractVersionCodeHint('Release M4 (versionCode: 4)'), 4)
  assert.equal(extractVersionCodeHint('versionCode=12'), 12)
  assert.equal(extractVersionCodeHint('no code here'), 0)
})

test('pickApkAssetFromGithubRelease selects signed release APK and respects private token API URL', () => {
  const release = {
    tag_name: 'v0.5.0',
    assets: [
      {
        name: 'app-debug.apk',
        browser_download_url: 'https://github.com/lfz-coder/learning-library/releases/download/v0.5.0/app-debug.apk',
        url: 'https://api.github.com/repos/lfz-coder/learning-library/releases/assets/101',
        size: 12000000,
      },
      {
        name: 'app-release.apk',
        browser_download_url: 'https://github.com/lfz-coder/learning-library/releases/download/v0.5.0/app-release.apk',
        url: 'https://api.github.com/repos/lfz-coder/learning-library/releases/assets/102',
        size: 11000000,
      },
    ],
  }

  const pub = pickApkAssetFromGithubRelease(release, false)
  assert.ok(pub)
  assert.equal(pub.filename, 'app-release.apk')
  assert.equal(pub.acceptOctetStream, false)
  assert.match(pub.downloadUrl, /releases\/download\/v0\.5\.0\/app-release\.apk$/)

  const priv = pickApkAssetFromGithubRelease(release, true)
  assert.ok(priv)
  assert.equal(priv.filename, 'app-release.apk')
  assert.equal(priv.acceptOctetStream, true)
  assert.match(priv.downloadUrl, /api\.github\.com\/repos\/.*\/assets\/102$/)
})

test('normalizeLanBaseUrl and normalizePairCode validate and normalize user inputs', () => {
  assert.equal(normalizeLanBaseUrl('192.168.1.20:8788/'), 'http://192.168.1.20:8788')
  assert.equal(normalizeLanBaseUrl('http://10.0.2.2:8788/lan/ping'), 'http://10.0.2.2:8788')
  assert.throws(() => normalizeLanBaseUrl(''), /局域网连接地址/)
  assert.throws(() => normalizeLanBaseUrl('ftp://192.168.1.1:21'), /仅支持/)

  assert.equal(normalizePairCode('123 456'), '123456')
  assert.equal(normalizePairCode('009812'), '009812')
  assert.throws(() => normalizePairCode('12345'), /6 位数字/)
  assert.throws(() => normalizePairCode('abcdef'), /6 位数字/)
})

test('updates skip unusable APKs and pass GitHub SHA-256 to the installer', () => {
  const url = 'https://api.github.com/repos/lfz-coder/learning-library/releases/assets/103'
  const assets = ['debug.apk', 'app-release-unsigned.apk'].map(name => ({ name, url }))
  assert.equal(pickApkAssetFromGithubRelease({ assets }, false), null)
  assets.push({ name: 'release.apk', url: 'https://example.org/file.apk' })
  assert.equal(pickApkAssetFromGithubRelease({ assets }, true), null)
  assets.push({ name: 'stable.apk', url, digest: 'sha256:' + 'AB'.repeat(32) })
  assert.equal(pickApkAssetFromGithubRelease({ assets }, true).sha256, 'ab'.repeat(32))
})
