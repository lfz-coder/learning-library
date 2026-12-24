import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  checkVersionConsistency,
  syncVersions,
  updateCargoTomlVersion,
} from '../scripts/bump-version.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '..')
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'bump-version.mjs')

function createFixtureRepo({
  pkgVersion = '0.9.3',
  tauriVersion = '0.9.3',
  cargoVersion = '0.9.3',
  gradleName = '0.9.3',
  gradleCode = 25,
  appUpdateName = '0.9.3',
  appUpdateCode = 25,
} = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bump-version-test-'))
  mkdirSync(path.join(dir, 'src-tauri'), { recursive: true })
  mkdirSync(path.join(dir, 'android', 'app'), { recursive: true })
  mkdirSync(path.join(dir, 'src', 'lib'), { recursive: true })

  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'learning-library', version: pkgVersion }),
    'utf8',
  )
  writeFileSync(
    path.join(dir, 'src-tauri', 'tauri.conf.json'),
    JSON.stringify({ productName: '阅格 Koma', version: tauriVersion }, null, 2),
    'utf8',
  )
  writeFileSync(
    path.join(dir, 'src-tauri', 'Cargo.toml'),
    [
      '[package]',
      'name = "learning-library-desktop"',
      `version = "${cargoVersion}"`,
      'edition = "2021"',
      '',
      '[dependencies]',
      'serde = { version = "1", features = ["derive"] }',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(
    path.join(dir, 'android', 'app', 'build.gradle'),
    [
      `def resolvedVersionCode = (project.findProperty('androidVersionCode') ?: ${gradleCode}) as Integer`,
      `def resolvedVersionName = (project.findProperty('androidVersionName') ?: '${gradleName}') as String`,
    ].join('\n'),
    'utf8',
  )
  writeFileSync(
    path.join(dir, 'src', 'lib', 'appUpdate.ts'),
    [
      'export const BUNDLED_APP_INFO = {',
      "  applicationId: 'com.lfzcoder.learninglibrary',",
      `  versionName: '${appUpdateName}',`,
      `  versionCode: ${appUpdateCode},`,
      '  canRequestPackageInstalls: false,',
      '}',
    ].join('\n'),
    'utf8',
  )
  return dir
}

test('real workspace passes bump-version --check', () => {
  const res = checkVersionConsistency(REPO_ROOT)
  assert.equal(res.ok, true, `Expected workspace versions to match: ${res.errors.join('; ')}`)
  const out = execFileSync(process.execPath, [SCRIPT_PATH, '--check'], { encoding: 'utf8' })
  assert.match(out, /\[bump-version\] OK:/)
})

test('checkVersionConsistency detects mismatches across all targets and --tag', () => {
  const dir = createFixtureRepo({
    pkgVersion: '1.0.0',
    tauriVersion: '0.9.3',
    cargoVersion: '0.9.2',
    gradleName: '0.9.3',
    gradleCode: 25,
    appUpdateName: '0.9.3',
    appUpdateCode: 24,
  })
  try {
    const res = checkVersionConsistency(dir, { tag: 'v1.0.1' })
    assert.equal(res.ok, false)
    assert.equal(res.errors.length, 6)
    assert.ok(res.errors.some(e => e.includes('Git tag')))
    assert.ok(res.errors.some(e => e.includes('tauri.conf.json')))
    assert.ok(res.errors.some(e => e.includes('Cargo.toml')))
    assert.ok(res.errors.some(e => e.includes('build.gradle')))
    assert.ok(res.errors.some(e => e.includes('appUpdate.ts versionName')))
    assert.ok(res.errors.some(e => e.includes('appUpdate.ts versionCode')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('syncVersions --dry-run reports changes without modifying files', () => {
  const dir = createFixtureRepo()
  try {
    const res = syncVersions(dir, { version: '1.0.0', dryRun: true })
    assert.equal(res.dryRun, true)
    assert.equal(res.version, '1.0.0')
    assert.equal(res.versionCode, 26)
    assert.ok(res.changes.every(c => c.changed))
    // Verify disk untouched
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '0.9.3')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('syncVersions updates all 5 files cleanly without touching Cargo dependency versions', () => {
  const dir = createFixtureRepo()
  try {
    const res = syncVersions(dir, { version: 'v1.2.0', dryRun: false })
    assert.equal(res.version, '1.2.0')
    assert.equal(res.versionCode, 26)

    const check = checkVersionConsistency(dir, { tag: 'v1.2.0' })
    assert.equal(check.ok, true, check.errors.join('; '))

    const cargo = readFileSync(path.join(dir, 'src-tauri', 'Cargo.toml'), 'utf8')
    assert.match(cargo, /version = "1\.2\.0"/)
    assert.match(cargo, /serde = \{ version = "1"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('updateCargoTomlVersion only mutates [package] section', () => {
  const sample = '[workspace]\nversion = "9.9.9"\n[package]\nname = "app"\nversion = "0.1.0"\n'
  const updated = updateCargoTomlVersion(sample, '0.2.0')
  assert.match(updated, /\[workspace\]\nversion = "9\.9\.9"/)
  assert.match(updated, /\[package\]\nname = "app"\nversion = "0\.2\.0"/)
})
