import { ref, watch } from 'vue'

export type ThemeMode =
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

const VALID_THEMES: ReadonlySet<string> = new Set<ThemeMode>([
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
const SIZE_KEY = 'learning-library:text-size'
const MEASURE_KEY = 'learning-library:measure'
const FONT_KEY = 'learning-library:font-family'
const CODE_FONT_KEY = 'learning-library:code-font'
const LEADING_KEY = 'learning-library:line-height'
const CODE_WRAP_KEY = 'learning-library:code-wrap'

function readValid<T extends string>(key: string, valid: ReadonlySet<string>, fallback: T): T {
  const stored = localStorage.getItem(key)
  return stored && valid.has(stored) ? (stored as T) : fallback
}

export function useTheme() {
  const theme = ref<ThemeMode>(readValid(THEME_KEY, VALID_THEMES, 'paper'))
  const textSize = ref(localStorage.getItem(SIZE_KEY) || '标准')
  const measure = ref(localStorage.getItem(MEASURE_KEY) || '标准')
  const fontFamily = ref<FontFamilyMode>(readValid(FONT_KEY, VALID_FONTS, 'serif'))
  const codeFont = ref<CodeFontMode>(readValid(CODE_FONT_KEY, VALID_CODE_FONTS, 'jetbrains'))
  const lineHeight = ref<LineHeightMode>(readValid(LEADING_KEY, VALID_LEADINGS, 'normal'))
  const codeWrap = ref(localStorage.getItem(CODE_WRAP_KEY) === '1')

  watch(
    theme,
    value => {
      localStorage.setItem(THEME_KEY, value)
      document.documentElement.dataset.theme = value
    },
    { immediate: true },
  )
  watch(textSize, value => localStorage.setItem(SIZE_KEY, value))
  watch(measure, value => localStorage.setItem(MEASURE_KEY, value))
  watch(fontFamily, value => localStorage.setItem(FONT_KEY, value))
  watch(codeFont, value => localStorage.setItem(CODE_FONT_KEY, value))
  watch(lineHeight, value => localStorage.setItem(LEADING_KEY, value))
  watch(codeWrap, value => localStorage.setItem(CODE_WRAP_KEY, value ? '1' : '0'))

  function resetAppearance() {
    theme.value = 'paper'
    textSize.value = '标准'
    measure.value = '标准'
    fontFamily.value = 'serif'
    codeFont.value = 'jetbrains'
    lineHeight.value = 'normal'
    codeWrap.value = false
  }

  return { theme, textSize, measure, fontFamily, codeFont, lineHeight, codeWrap, resetAppearance }
}
