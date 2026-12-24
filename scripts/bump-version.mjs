#!/usr/bin/env node
/**
 * Single-source-of-truth version synchronizer & verifier for learning-library.
 *
 * Canonical version source: package.json (`version`).
 * Synchronized targets:
 *   - src-tauri/tauri.conf.json  ("version")
 *   - src-tauri/Cargo.toml       ([package] version)
 *   - android/app/build.gradle   (androidVersionName, androidVersionCode)
 *   - src/lib/appUpdate.ts       (BUNDLED_APP_INFO.versionName, versionCode)
 *
 * Usage:
 *   node scripts/bump-version.mjs --check [--tag v0.9.3]
 *   node scripts/bump-version.mjs --dry-run
 *   node scripts/bump-version.mjs 0.9.4 [--version-code 26] [--dry-run]
 *   node scripts/bump-version.mjs --version-code 26 [--dry-run]
 */

import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_ROOT = path.resolve(__dirname, '..')

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

export function normalizeVersion(raw) {
  const cleaned = String(raw ?? '').trim().replace(/^v/i, '')
  if (!SEMVER_RE.test(cleaned)) {
    throw new Error(`Invalid semver version: "${raw}" (expected X.Y.Z)`)
  }
  return cleaned
}

export function normalizeVersionCode(raw) {
  const num = Number(raw)
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`Invalid Android versionCode: "${raw}" (expected positive integer)`)
  }
  return num
}

/**
 * Replace `[package] version = "..."` inside Cargo.toml without touching
 * dependency versions or other sections.
 */
export function updateCargoTomlVersion(content, version) {
  const lines = content.split(/\r?\n/)
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  let inPackage = false
  let replaced = false
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (trimmed.startsWith('[')) {
      inPackage = trimmed === '[package]'
      continue
    }
    if (inPackage && /^version\s*=\s*"[^"]*"/.test(trimmed)) {
      lines[i] = lines[i].replace(/(version\s*=\s*")[^"]*(")/, `$1${version}$2`)
      replaced = true
      break
    }
  }
  if (!replaced) {
    throw new Error('Could not find [package] version in src-tauri/Cargo.toml')
  }
  return lines.join(eol)
}

export function readCargoTomlVersion(content) {
  const lines = content.split(/\r?\n/)
  let inPackage = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('[')) {
      inPackage = trimmed === '[package]'
      continue
    }
    if (inPackage) {
      const m = trimmed.match(/^version\s*=\s*"([^"]*)"/)
      if (m) return m[1]
    }
  }
  return null
}

export function readGradleVersions(content) {
  const codeMatch = content.match(/androidVersionCode'\)\s*\?:\s*(\d+)/)
  const nameMatch = content.match(/androidVersionName'\)\s*\?:\s*'([^']+)'/)
  return {
    versionCode: codeMatch ? Number(codeMatch[1]) : null,
    versionName: nameMatch ? nameMatch[1] : null,
  }
}

export function updateGradleVersions(content, versionName, versionCode) {
  let out = content
  if (!/androidVersionName'\)\s*\?:\s*'[^']+'/.test(out)) {
    throw new Error('Could not find androidVersionName default in android/app/build.gradle')
  }
  if (!/androidVersionCode'\)\s*\?:\s*\d+/.test(out)) {
    throw new Error('Could not find androidVersionCode default in android/app/build.gradle')
  }
  out = out.replace(
    /(androidVersionName'\)\s*\?:\s*')[^']+(')/,
    `$1${versionName}$2`,
  )
  out = out.replace(
    /(androidVersionCode'\)\s*\?:\s*)\d+/,
    `$1${versionCode}`,
  )
  return out
}

export function readAppUpdateVersions(content) {
  const blockMatch = content.match(/export\s+const\s+BUNDLED_APP_INFO\s*=\s*\{[\s\S]*?\}/)
  if (!blockMatch) return { versionName: null, versionCode: null }
  const block = blockMatch[0]
  const nameMatch = block.match(/versionName:\s*'([^']+)'/)
  const codeMatch = block.match(/versionCode:\s*(\d+)/)
  return {
    versionName: nameMatch ? nameMatch[1] : null,
    versionCode: codeMatch ? Number(codeMatch[1]) : null,
  }
}

export function updateAppUpdateVersions(content, versionName, versionCode) {
  const blockRe = /(export\s+const\s+BUNDLED_APP_INFO\s*=\s*\{[\s\S]*?\})/
  const m = content.match(blockRe)
  if (!m) {
    throw new Error('Could not find BUNDLED_APP_INFO in src/lib/appUpdate.ts')
  }
  const origBlock = m[1]
  if (!/versionName:\s*'[^']+'/.test(origBlock) || !/versionCode:\s*\d+/.test(origBlock)) {
    throw new Error('BUNDLED_APP_INFO is missing versionName or versionCode')
  }
  const updatedBlock = origBlock
    .replace(/(versionName:\s*')[^']+(')/, `$1${versionName}$2`)
    .replace(/(versionCode:\s*)\d+/, `$1${versionCode}`)
  return content.replace(origBlock, updatedBlock)
}

export function updateJsonVersionPreservingStyle(content, version) {
  // Preserve single-line vs multi-line JSON style
  const parsed = JSON.parse(content)
  if (typeof parsed.version !== 'string') {
    throw new Error('JSON file is missing string "version" field')
  }
  if (!/"version"\s*:\s*"[^"]*"/.test(content)) {
    throw new Error('Could not locate "version" property in JSON text')
  }
  return content.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`)
}

export function readRepoVersionState(rootDir = DEFAULT_ROOT) {
  const files = {
    packageJson: path.join(rootDir, 'package.json'),
    tauriConf: path.join(rootDir, 'src-tauri', 'tauri.conf.json'),
    cargoToml: path.join(rootDir, 'src-tauri', 'Cargo.toml'),
    buildGradle: path.join(rootDir, 'android', 'app', 'build.gradle'),
    appUpdate: path.join(rootDir, 'src', 'lib', 'appUpdate.ts'),
  }
  const raw = Object.fromEntries(
    Object.entries(files).map(([k, p]) => [k, readFileSync(p, 'utf8')]),
  )
  const pkgVersion = JSON.parse(raw.packageJson).version
  const tauriVersion = JSON.parse(raw.tauriConf).version
  const cargoVersion = readCargoTomlVersion(raw.cargoToml)
  const gradle = readGradleVersions(raw.buildGradle)
  const appUpdate = readAppUpdateVersions(raw.appUpdate)

  return {
    files,
    raw,
    versions: {
      packageJson: pkgVersion,
      tauriConf: tauriVersion,
      cargoToml: cargoVersion,
      gradleVersionName: gradle.versionName,
      gradleVersionCode: gradle.versionCode,
      appUpdateVersionName: appUpdate.versionName,
      appUpdateVersionCode: appUpdate.versionCode,
    },
  }
}

export function checkVersionConsistency(rootDir = DEFAULT_ROOT, options = {}) {
  const state = readRepoVersionState(rootDir)
  const v = state.versions
  const errors = []

  let canonical = ''
  try {
    canonical = normalizeVersion(v.packageJson)
  } catch (err) {
    errors.push(`package.json: ${err.message}`)
  }

  if (options.tag) {
    try {
      const tagVer = normalizeVersion(options.tag)
      if (canonical && tagVer !== canonical) {
        errors.push(`Git tag (${options.tag} -> ${tagVer}) does not match package.json (${canonical})`)
      }
    } catch (err) {
      errors.push(`--tag: ${err.message}`)
    }
  }

  if (canonical) {
    if (v.tauriConf !== canonical) {
      errors.push(`src-tauri/tauri.conf.json version (${v.tauriConf}) != package.json (${canonical})`)
    }
    if (v.cargoToml !== canonical) {
      errors.push(`src-tauri/Cargo.toml version (${v.cargoToml}) != package.json (${canonical})`)
    }
    if (v.gradleVersionName !== canonical) {
      errors.push(`android/app/build.gradle versionName (${v.gradleVersionName}) != package.json (${canonical})`)
    }
    if (v.appUpdateVersionName !== canonical) {
      errors.push(`src/lib/appUpdate.ts versionName (${v.appUpdateVersionName}) != package.json (${canonical})`)
    }
  }

  if (!Number.isInteger(v.gradleVersionCode) || v.gradleVersionCode <= 0) {
    errors.push(`android/app/build.gradle versionCode (${v.gradleVersionCode}) must be a positive integer`)
  }
  if (!Number.isInteger(v.appUpdateVersionCode) || v.appUpdateVersionCode <= 0) {
    errors.push(`src/lib/appUpdate.ts versionCode (${v.appUpdateVersionCode}) must be a positive integer`)
  }
  if (
    Number.isInteger(v.gradleVersionCode) &&
    Number.isInteger(v.appUpdateVersionCode) &&
    v.gradleVersionCode !== v.appUpdateVersionCode
  ) {
    errors.push(
      `src/lib/appUpdate.ts versionCode (${v.appUpdateVersionCode}) != android/app/build.gradle versionCode (${v.gradleVersionCode})`,
    )
  }

  return {
    ok: errors.length === 0,
    version: canonical || String(v.packageJson || ''),
    versionCode: v.gradleVersionCode,
    versions: v,
    errors,
  }
}

export function syncVersions(rootDir = DEFAULT_ROOT, options = {}) {
  const state = readRepoVersionState(rootDir)
  const currentVersion = normalizeVersion(state.versions.packageJson)
  const currentCode = normalizeVersionCode(state.versions.gradleVersionCode ?? state.versions.appUpdateVersionCode ?? 1)

  const targetVersion = options.version ? normalizeVersion(options.version) : currentVersion
  let targetCode
  if (options.versionCode !== undefined && options.versionCode !== null) {
    targetCode = normalizeVersionCode(options.versionCode)
  } else if (options.bumpCode || (options.version && targetVersion !== currentVersion && !options.keepCode)) {
    targetCode = currentCode + 1
  } else {
    targetCode = currentCode
  }

  const nextContents = {
    packageJson: updateJsonVersionPreservingStyle(state.raw.packageJson, targetVersion),
    tauriConf: updateJsonVersionPreservingStyle(state.raw.tauriConf, targetVersion),
    cargoToml: updateCargoTomlVersion(state.raw.cargoToml, targetVersion),
    buildGradle: updateGradleVersions(state.raw.buildGradle, targetVersion, targetCode),
    appUpdate: updateAppUpdateVersions(state.raw.appUpdate, targetVersion, targetCode),
  }

  const changes = []
  for (const [key, nextText] of Object.entries(nextContents)) {
    const filePath = state.files[key]
    const changed = nextText !== state.raw[key]
    changes.push({ key, filePath, relPath: path.relative(rootDir, filePath), changed })
    if (changed && !options.dryRun) {
      writeFileSync(filePath, nextText, 'utf8')
    }
  }

  return {
    dryRun: Boolean(options.dryRun),
    version: targetVersion,
    versionCode: targetCode,
    previousVersion: currentVersion,
    previousVersionCode: currentCode,
    changes,
  }
}

export function parseCliArgs(argv) {
  const opts = {
    check: false,
    dryRun: false,
    bumpCode: false,
    keepCode: false,
    version: null,
    versionCode: null,
    tag: null,
    root: DEFAULT_ROOT,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--check') opts.check = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--bump-code') opts.bumpCode = true
    else if (arg === '--keep-code') opts.keepCode = true
    else if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--version' && argv[i + 1]) opts.version = argv[++i]
    else if (arg === '--version-code' && argv[i + 1]) opts.versionCode = argv[++i]
    else if (arg === '--tag' && argv[i + 1]) opts.tag = argv[++i]
    else if (arg === '--root' && argv[i + 1]) opts.root = path.resolve(argv[++i])
    else if (!arg.startsWith('-') && !opts.version) opts.version = arg
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/bump-version.mjs [version] [options]',
        '',
        'Options:',
        '  --check               Verify all targets match package.json (non-zero on mismatch)',
        '  --tag <vX.Y.Z>        Also verify package.json matches the given Git tag (with --check)',
        '  --dry-run             Preview changes without writing files',
        '  --version <X.Y.Z>     Set a new semver version (auto-increments versionCode unless --keep-code)',
        '  --version-code <N>    Explicitly set Android versionCode',
        '  --bump-code           Increment Android versionCode by +1',
        '  --keep-code           Keep existing Android versionCode when bumping version',
        '  --root <dir>          Repository root directory (defaults to project root)',
      ].join('\n'),
    )
    return
  }

  if (opts.check) {
    const res = checkVersionConsistency(opts.root, { tag: opts.tag })
    if (!res.ok) {
      console.error('[bump-version] Version consistency check FAILED:')
      for (const err of res.errors) {
        console.error(`  - ${err}`)
      }
      process.exitCode = 1
      return
    }
    console.log(
      `[bump-version] OK: version=${res.version}, versionCode=${res.versionCode} across all 5 files` +
        (opts.tag ? ` (tag=${opts.tag})` : ''),
    )
    return
  }

  const res = syncVersions(opts.root, opts)
  const prefix = res.dryRun ? '[bump-version][dry-run]' : '[bump-version]'
  console.log(
    `${prefix} version ${res.previousVersion} -> ${res.version}, versionCode ${res.previousVersionCode} -> ${res.versionCode}`,
  )
  for (const c of res.changes) {
    console.log(`  ${c.changed ? (res.dryRun ? 'WOULD UPDATE' : 'UPDATED') : 'UNCHANGED'}  ${c.relPath}`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    main()
  } catch (err) {
    console.error(`[bump-version] Error: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}
