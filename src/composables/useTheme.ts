import { ref, watch } from 'vue'
import { Capacitor } from '@capacitor/core'
import { readSoundEnabled, setSoundEnabled } from '../lib/uiSound'

export type ThemeMode =
  | 'koma-paper'
  | 'koma-sky'
  | 'koma-grid'
  | 'koma-night'
  | 'plush-cream'
  | 'plush-cocoa'
  | 'cartoon-peach'
  | 'cartoon-starlight'
  | 'glass-glacier'
  | 'glass-obsidian'
  | 'frosted-mist'
  | 'frosted-dusk'
  | 'light'
  | 'eink'
  | 'paper'
  | 'mist'
  | 'sage'
  | 'rose'
  | 'sepia'
  | 'forest'
  | 'dark'
  | 'mocha'
  | 'midnight'
  | 'dusk'
export type FontFamilyMode = 'serif' | 'sans' | 'wenkai' | 'fangsong'
export type CodeFontMode = 'jetbrains' | 'fira' | 'system'
export type LineHeightMode = 'compact' | 'normal' | 'relaxed'
export type ObjectAnnotateType = 'image' | 'formula' | 'media'
export type DictionaryAccent = 'us' | 'uk'

export interface DictionarySettings {
  enabled: boolean
  accent: DictionaryAccent
}

export const DEFAULT_DICTIONARY_SETTINGS: Readonly<DictionarySettings> = {
  enabled: true,
  accent: 'us',
}

export interface ObjectAnnotateSettings {
  enabled: boolean
  image: boolean
  formula: boolean
  media: boolean
}

export const DEFAULT_OBJECT_ANNOTATE: Readonly<ObjectAnnotateSettings> = {
  enabled: true,
  image: true,
  formula: false,
  media: false,
}

export const THEME_BG_COLORS: Record<ThemeMode, string> = {
  'koma-paper': '#faf5ec',
  'koma-sky': '#eef4fc',
  'koma-grid': '#f6f5f1',
  'koma-night': '#1c1917',
  'plush-cream': '#fbf6f0',
  'plush-cocoa': '#221b18',
  'cartoon-peach': '#fff8f3',
  'cartoon-starlight': '#1b1e34',
  'glass-glacier': '#eef5fc',
  'glass-obsidian': '#0f141e',
  'frosted-mist': '#eef2f6',
  'frosted-dusk': '#181c24',
  light: '#ffffff',
  eink: '#f4f4f1',
  paper: '#faf8f3',
  mist: '#eef3f7',
  sage: '#eef4ee',
  rose: '#faf2f3',
  sepia: '#f4ead8',
  forest: '#121f1a',
  dark: '#161b18',
  mocha: '#1d1815',
  midnight: '#121822',
  dusk: '#181622',
}

export const DARK_THEME_MODES: ReadonlySet<ThemeMode> = new Set<ThemeMode>([
  'koma-night',
  'plush-cocoa',
  'cartoon-starlight',
  'glass-obsidian',
  'frosted-dusk',
  'forest',
  'dark',
  'mocha',
  'midnight',
  'dusk',
])

function syncMetaThemeColor(mode: ThemeMode) {
  if (typeof document === 'undefined') return
  const color = THEME_BG_COLORS[mode] ?? '#faf8f3'
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (!meta) {
    meta = document.createElement('meta')
    meta.name = 'theme-color'
    document.head.appendChild(meta)
  }
  meta.content = color
}

const VALID_THEMES: ReadonlySet<string> = new Set<ThemeMode>([
  'koma-paper',
  'koma-sky',
  'koma-grid',
  'koma-night',
  'plush-cream',
  'plush-cocoa',
  'cartoon-peach',
  'cartoon-starlight',
  'glass-glacier',
  'glass-obsidian',
  'frosted-mist',
  'frosted-dusk',
  'light',
  'eink',
  'paper',
  'mist',
  'sage',
  'rose',
  'sepia',
  'forest',
  'dark',
  'mocha',
  'midnight',
  'dusk',
])
const VALID_FONTS: ReadonlySet<string> = new Set<FontFamilyMode>(['serif', 'sans', 'wenkai', 'fangsong'])
const VALID_CODE_FONTS: ReadonlySet<string> = new Set<CodeFontMode>(['jetbrains', 'fira', 'system'])
const VALID_LEADINGS: ReadonlySet<string> = new Set<LineHeightMode>(['compact', 'normal', 'relaxed'])

const THEME_KEY = 'learning-library:theme'
const KOMA_MIGRATED_KEY = 'learning-library:koma-migrated-v060'
const SIZE_KEY = 'learning-library:text-size'
const MEASURE_KEY = 'learning-library:measure'
const FONT_KEY = 'learning-library:font-family'
const CODE_FONT_KEY = 'learning-library:code-font'
const LEADING_KEY = 'learning-library:line-height'
const CODE_WRAP_KEY = 'learning-library:code-wrap'
const OBJECT_ANNOTATE_KEY = 'learning-library:object-annotate'
const DICTIONARY_KEY = 'learning-library:dictionary'

function readValid<T extends string>(key: string, valid: ReadonlySet<string>, fallback: T): T {
  const stored = localStorage.getItem(key)
  return stored && valid.has(stored) ? (stored as T) : fallback
}

function readObjectAnnotate(): ObjectAnnotateSettings {
  try {
    const raw = localStorage.getItem(OBJECT_ANNOTATE_KEY)
    if (!raw) return { ...DEFAULT_OBJECT_ANNOTATE }
    const parsed = JSON.parse(raw) as Partial<ObjectAnnotateSettings>
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_OBJECT_ANNOTATE }
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_OBJECT_ANNOTATE.enabled,
      image: typeof parsed.image === 'boolean' ? parsed.image : DEFAULT_OBJECT_ANNOTATE.image,
      formula: typeof parsed.formula === 'boolean' ? parsed.formula : DEFAULT_OBJECT_ANNOTATE.formula,
      media: typeof parsed.media === 'boolean' ? parsed.media : DEFAULT_OBJECT_ANNOTATE.media,
    }
  } catch {
    return { ...DEFAULT_OBJECT_ANNOTATE }
  }
}

function readDictionarySettings(): DictionarySettings {
  try {
    const raw = localStorage.getItem(DICTIONARY_KEY)
    if (!raw) return { ...DEFAULT_DICTIONARY_SETTINGS }
    const parsed = JSON.parse(raw) as Partial<DictionarySettings>
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_DICTIONARY_SETTINGS }
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_DICTIONARY_SETTINGS.enabled,
      accent: parsed.accent === 'uk' ? 'uk' : 'us',
    }
  } catch {
    return { ...DEFAULT_DICTIONARY_SETTINGS }
  }
}

function isMobileDefaultThemeEnv(): boolean {
  if (Capacitor.isNativePlatform()) return true
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(max-width: 768px)').matches
  }
  return false
}

function getDefaultTheme(): ThemeMode {
  return isMobileDefaultThemeEnv() ? 'koma-paper' : 'paper'
}

function readInitialTheme(): ThemeMode {
  const fallback = getDefaultTheme()
  const stored = localStorage.getItem(THEME_KEY)
  if (isMobileDefaultThemeEnv() && !localStorage.getItem(KOMA_MIGRATED_KEY)) {
    localStorage.setItem(KOMA_MIGRATED_KEY, '1')
    if (!stored || stored === 'paper') {
      return 'koma-paper'
    }
  }
  return stored && VALID_THEMES.has(stored) ? (stored as ThemeMode) : fallback
}

export function useTheme() {
  const theme = ref<ThemeMode>(readInitialTheme())
  const textSize = ref(localStorage.getItem(SIZE_KEY) || '标准')
  const measure = ref(localStorage.getItem(MEASURE_KEY) || '标准')
  const fontFamily = ref<FontFamilyMode>(readValid(FONT_KEY, VALID_FONTS, 'serif'))
  const codeFont = ref<CodeFontMode>(readValid(CODE_FONT_KEY, VALID_CODE_FONTS, 'jetbrains'))
  const lineHeight = ref<LineHeightMode>(readValid(LEADING_KEY, VALID_LEADINGS, 'normal'))
  const codeWrap = ref(localStorage.getItem(CODE_WRAP_KEY) === '1')
  const objectAnnotate = ref<ObjectAnnotateSettings>(readObjectAnnotate())
  const dictionary = ref<DictionarySettings>(readDictionarySettings())
  const soundEnabled = ref<boolean>(readSoundEnabled())

  watch(
    theme,
    value => {
      localStorage.setItem(THEME_KEY, value)
      document.documentElement.dataset.theme = value
      syncMetaThemeColor(value)
    },
    { immediate: true },
  )
  watch(textSize, value => localStorage.setItem(SIZE_KEY, value))
  watch(measure, value => localStorage.setItem(MEASURE_KEY, value))
  watch(fontFamily, value => localStorage.setItem(FONT_KEY, value))
  watch(codeFont, value => localStorage.setItem(CODE_FONT_KEY, value))
  watch(lineHeight, value => localStorage.setItem(LEADING_KEY, value))
  watch(codeWrap, value => localStorage.setItem(CODE_WRAP_KEY, value ? '1' : '0'))
  watch(
    objectAnnotate,
    value => {
      try {
        localStorage.setItem(OBJECT_ANNOTATE_KEY, JSON.stringify(value))
      } catch { /* ignore */ }
    },
    { deep: true },
  )
  watch(
    dictionary,
    value => {
      try {
        localStorage.setItem(DICTIONARY_KEY, JSON.stringify(value))
      } catch { /* ignore */ }
    },
    { deep: true },
  )
  watch(soundEnabled, value => setSoundEnabled(value), { immediate: true })

  function resetAppearance() {
    theme.value = getDefaultTheme()
    textSize.value = '标准'
    measure.value = '标准'
    fontFamily.value = 'serif'
    codeFont.value = 'jetbrains'
    lineHeight.value = 'normal'
    codeWrap.value = false
    objectAnnotate.value = { ...DEFAULT_OBJECT_ANNOTATE }
    dictionary.value = { ...DEFAULT_DICTIONARY_SETTINGS }
    soundEnabled.value = true
  }

  return { theme, textSize, measure, fontFamily, codeFont, lineHeight, codeWrap, objectAnnotate, dictionary, soundEnabled, resetAppearance }
}
