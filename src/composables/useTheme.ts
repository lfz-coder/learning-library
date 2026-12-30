import { computed, ref, watch } from 'vue'
import { Capacitor } from '@capacitor/core'
import {
  DEFAULT_SOUND_VOLUME,
  readSoundEnabled,
  readSoundVolume,
  setActiveSoundPack,
  setSoundEnabled,
  setSoundVolume,
} from '../lib/uiSound'
import {
  DARK_THEME_MODES,
  THEME_BG_COLORS,
  VALID_THEME_MODES,
  getThemeDescriptor,
  resolveMaterialFamily,
  resolveSoundPackId,
  type MaterialFamily,
  type SoundPackId,
  type ThemeCategoryId,
  type ThemeDescriptor,
  type ThemeMode,
} from '../lib/themeManifest'

export {
  DARK_THEME_MODES,
  THEME_BG_COLORS,
  getThemeDescriptor,
  resolveMaterialFamily,
  resolveSoundPackId,
}
export type { MaterialFamily, SoundPackId, ThemeCategoryId, ThemeDescriptor, ThemeMode }

export type FontFamilyMode = 'serif' | 'sans' | 'wenkai' | 'fangsong'
export type CodeFontMode = 'jetbrains' | 'fira' | 'system'
export type LineHeightMode = 'compact' | 'normal' | 'relaxed'
export type ObjectAnnotateType = 'image' | 'formula' | 'media'
export type DictionaryAccent = 'us' | 'uk'
export type StartupViewMode = 'home' | 'reader'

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

const VALID_FONTS: ReadonlySet<string> = new Set<FontFamilyMode>(['serif', 'sans', 'wenkai', 'fangsong'])
const VALID_CODE_FONTS: ReadonlySet<string> = new Set<CodeFontMode>(['jetbrains', 'fira', 'system'])
const VALID_LEADINGS: ReadonlySet<string> = new Set<LineHeightMode>(['compact', 'normal', 'relaxed'])
const VALID_STARTUP_VIEWS: ReadonlySet<string> = new Set<StartupViewMode>(['home', 'reader'])

const THEME_KEY = 'learning-library:theme'
const STARTUP_VIEW_KEY = 'learning-library:startup-view'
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
  return stored && VALID_THEME_MODES.has(stored) ? (stored as ThemeMode) : fallback
}

export function useTheme() {
  const theme = ref<ThemeMode>(readInitialTheme())
  const themeDescriptor = computed<ThemeDescriptor>(() => getThemeDescriptor(theme.value))
  const materialFamily = computed<MaterialFamily>(() => themeDescriptor.value.materialFamily)
  const soundPackId = computed<SoundPackId>(() => themeDescriptor.value.soundPackId)
  const textSize = ref(localStorage.getItem(SIZE_KEY) || '标准')
  const measure = ref(localStorage.getItem(MEASURE_KEY) || '标准')
  const fontFamily = ref<FontFamilyMode>(readValid(FONT_KEY, VALID_FONTS, 'serif'))
  const codeFont = ref<CodeFontMode>(readValid(CODE_FONT_KEY, VALID_CODE_FONTS, 'jetbrains'))
  const lineHeight = ref<LineHeightMode>(readValid(LEADING_KEY, VALID_LEADINGS, 'normal'))
  const codeWrap = ref(localStorage.getItem(CODE_WRAP_KEY) === '1')
  const objectAnnotate = ref<ObjectAnnotateSettings>(readObjectAnnotate())
  const dictionary = ref<DictionarySettings>(readDictionarySettings())
  const soundEnabled = ref<boolean>(readSoundEnabled())
  const soundVolume = ref<number>(readSoundVolume())
  const startupView = ref<StartupViewMode>(readValid(STARTUP_VIEW_KEY, VALID_STARTUP_VIEWS, 'home'))

  watch(
    theme,
    value => {
      const desc = getThemeDescriptor(value)
      localStorage.setItem(THEME_KEY, value)
      if (typeof document !== 'undefined') {
        document.documentElement.dataset.theme = value
        document.documentElement.dataset.material = desc.materialFamily
        document.documentElement.dataset.soundPack = desc.soundPackId
      }
      setActiveSoundPack(desc.soundPackId)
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
  watch(soundVolume, value => setSoundVolume(value), { immediate: true })
  watch(startupView, value => {
    try {
      localStorage.setItem(STARTUP_VIEW_KEY, value)
    } catch { /* ignore */ }
  })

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
    soundVolume.value = DEFAULT_SOUND_VOLUME
    startupView.value = 'home'
  }

  return {
    theme,
    themeDescriptor,
    materialFamily,
    soundPackId,
    textSize,
    measure,
    fontFamily,
    codeFont,
    lineHeight,
    codeWrap,
    objectAnnotate,
    dictionary,
    soundEnabled,
    soundVolume,
    startupView,
    resetAppearance,
  }
}
