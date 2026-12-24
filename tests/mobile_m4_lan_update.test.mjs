import test from 'node:test'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

import {
  buildDesktopUpgradeGuidance,
  BUNDLED_APP_INFO,
  compareSemver,
  detectDesktopPlatform,
  extractVersionCodeHint,
  isNewerRelease,
  parseSemver,
  pickApkAssetFromGithubRelease,
  pickDesktopAssetFromGithubRelease,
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

test('pickDesktopAssetFromGithubRelease distinguishes portable vs standard installer per platform', () => {
  const release = {
    tag_name: 'v1.0.0',
    html_url: 'https://github.com/lfz-coder/learning-library/releases/tag/v1.0.0',
    assets: [
      {
        name: 'learning-library-v1.0.0-win-x64-setup.exe',
        browser_download_url: 'https://example.com/win-setup.exe',
        size: 110_000_000,
      },
      {
        name: 'learning-library-v1.0.0-win-x64-portable.zip',
        browser_download_url: 'https://example.com/win-portable.zip',
        size: 120_000_000,
      },
      {
        name: 'learning-library-v1.0.0-macos-arm64.dmg',
        browser_download_url: 'https://example.com/mac-arm64.dmg',
        size: 115_000_000,
      },
      {
        name: 'learning-library-v1.0.0-macos-arm64-portable.zip',
        browser_download_url: 'https://example.com/mac-arm64-portable.zip',
        size: 125_000_000,
      },
      {
        name: 'learning-library-v1.0.0-linux-x64.AppImage',
        browser_download_url: 'https://example.com/linux.AppImage',
        size: 118_000_000,
      },
      {
        name: 'learning-library-v1.0.0-linux-x64-portable.tar.gz',
        browser_download_url: 'https://example.com/linux-portable.tar.gz',
        size: 122_000_000,
      },
    ],
  }

  const macPortable = pickDesktopAssetFromGithubRelease(release, 'macos-arm64', 'portable', false)
  assert.equal(macPortable?.assetKind, 'desktop-portable')
  assert.match(macPortable?.filename || '', /macos-arm64-portable\.zip$/)

  const macStd = pickDesktopAssetFromGithubRelease(release, 'macos-arm64', 'standard', false)
  assert.equal(macStd?.assetKind, 'desktop-installer')
  assert.match(macStd?.filename || '', /macos-arm64\.dmg$/)

  const winPortable = pickDesktopAssetFromGithubRelease(release, 'win-x64', 'portable', false)
  assert.equal(winPortable?.assetKind, 'desktop-portable')
  assert.match(winPortable?.filename || '', /win-x64-portable\.zip$/)

  const linuxStd = pickDesktopAssetFromGithubRelease(release, 'linux-x64', 'standard', false)
  assert.equal(linuxStd?.assetKind, 'desktop-installer')
  assert.match(linuxStd?.filename || '', /linux-x64\.AppImage$/)

  assert.equal(detectDesktopPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Win32'), 'win-x64')
  assert.equal(detectDesktopPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel'), 'macos-x64')
  assert.equal(detectDesktopPlatform('Mozilla/5.0 (X11; Linux x86_64)', 'Linux x86_64'), 'linux-x64')

  assert.match(buildDesktopUpgradeGuidance('portable'), /data\//)
  assert.match(buildDesktopUpgradeGuidance('standard'), /覆盖安装/)
})
