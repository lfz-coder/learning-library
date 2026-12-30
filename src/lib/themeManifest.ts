/**
 * Central Theme Manifest & Registry
 *
 * Single source of truth connecting every ThemeMode to:
 *  - `materialFamily`: selects the pluggable CSS material skin via `<html data-material="...">`
 *  - `soundPackId`: selects the matched Web Audio sound pack (defaults to `materialFamily`,
 *    can be overridden per theme without touching components)
 *  - visual palette metadata for ReadingSettings, CommandPalette, and `<meta name="theme-color">`
 *
 * 100% backward-compatible with all 24 existing ThemeMode IDs.
 */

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

export type MaterialFamily = 'classic' | 'manga' | 'plush' | 'cartoon' | 'glass' | 'frosted'

export type SoundPackId = MaterialFamily

export type ThemeCategoryId = 'koma' | 'plush' | 'cartoon' | 'glass' | 'frosted' | 'classic'

export interface ThemeDescriptor {
  id: ThemeMode
  label: string
  tagline: string
  categoryId: ThemeCategoryId
  materialFamily: MaterialFamily
  /** Defaults to `materialFamily`; can be overridden per theme for bespoke sound pairing. */
  soundPackId: SoundPackId
  isDark: boolean
  bg: string
  ink: string
  accent: string
  secondary?: string
  border: string
  badge?: string
  keywords: string[]
}

export interface ThemeCategoryMeta {
  id: ThemeCategoryId
  materialFamily: MaterialFamily
  label: string
  groupAriaLabel: string
  dots: [string, string, string]
  cardKind: 'style' | 'classic'
}

export const THEME_CATEGORIES_META: readonly ThemeCategoryMeta[] = [
  {
    id: 'koma',
    materialFamily: 'manga',
    label: '漫格轻漫',
    groupAriaLabel: '漫格轻漫主题',
    dots: ['#faf5ec', '#8fa98e', '#e99a7d'],
    cardKind: 'style',
  },
  {
    id: 'plush',
    materialFamily: 'plush',
    label: '软糯毛绒',
    groupAriaLabel: '软糯毛绒主题',
    dots: ['#fbf6f0', '#c97b5d', '#2c231f'],
    cardKind: 'style',
  },
  {
    id: 'cartoon',
    materialFamily: 'cartoon',
    label: '明快卡通',
    groupAriaLabel: '明快卡通主题',
    dots: ['#fff8f3', '#e56b6f', '#1b1e34'],
    cardKind: 'style',
  },
  {
    id: 'glass',
    materialFamily: 'glass',
    label: '透明玻璃',
    groupAriaLabel: '透明玻璃主题',
    dots: ['#eef5fc', '#2563eb', '#0f141e'],
    cardKind: 'style',
  },
  {
    id: 'frosted',
    materialFamily: 'frosted',
    label: '磨砂毛玻璃',
    groupAriaLabel: '磨砂毛玻璃主题',
    dots: ['#eef2f6', '#3d6b99', '#181c24'],
    cardKind: 'style',
  },
  {
    id: 'classic',
    materialFamily: 'classic',
    label: '经典护眼',
    groupAriaLabel: '阅读主题',
    dots: ['#faf8f3', '#2f5d46', '#121822'],
    cardKind: 'classic',
  },
] as const

interface ThemeEntryInput {
  id: ThemeMode
  label: string
  tagline: string
  categoryId: ThemeCategoryId
  materialFamily: MaterialFamily
  soundPackId?: SoundPackId
  isDark?: boolean
  bg: string
  ink: string
  accent: string
  secondary?: string
  border: string
  badge?: string
  keywords: string[]
}

function defineTheme(input: ThemeEntryInput): ThemeDescriptor {
  return {
    id: input.id,
    label: input.label,
    tagline: input.tagline,
    categoryId: input.categoryId,
    materialFamily: input.materialFamily,
    soundPackId: input.soundPackId ?? input.materialFamily,
    isDark: Boolean(input.isDark),
    bg: input.bg,
    ink: input.ink,
    accent: input.accent,
    secondary: input.secondary,
    border: input.border,
    badge: input.badge,
    keywords: input.keywords,
  }
}

export const THEME_MANIFEST: readonly ThemeDescriptor[] = [
  // Manga / Koma family
  defineTheme({
    id: 'koma-paper',
    label: '治愈轻漫',
    tagline: '暖奶油纸本',
    categoryId: 'koma',
    materialFamily: 'manga',
    badge: '暖纸',
    bg: '#faf5ec',
    ink: '#3a322c',
    accent: '#8fa98e',
    secondary: '#e99a7d',
    border: '#3a322c',
    keywords: ['koma', 'comic', '漫画', '治愈', '轻漫', '纸本', '奶油'],
  }),
  defineTheme({
    id: 'koma-sky',
    label: '清透轻漫',
    tagline: '晴空雾蓝风',
    categoryId: 'koma',
    materialFamily: 'manga',
    badge: '晴空',
    bg: '#eef4fc',
    ink: '#364a6d',
    accent: '#7aa7e0',
    secondary: '#e79ab4',
    border: '#526a93',
    keywords: ['koma', 'comic', '漫画', '清透', '都市', '晴空', '雾蓝'],
  }),
  defineTheme({
    id: 'koma-grid',
    label: '漫格杂志',
    tagline: '温润漫纸白',
    categoryId: 'koma',
    materialFamily: 'manga',
    badge: '杂志',
    bg: '#f6f5f1',
    ink: '#26262a',
    accent: '#f4a27e',
    secondary: '#fde992',
    border: '#26262a',
    keywords: ['koma', 'comic', '漫画', '漫格', '杂志', '珊瑚'],
  }),
  defineTheme({
    id: 'koma-night',
    label: '午夜轻漫',
    tagline: '暖墨暗色',
    categoryId: 'koma',
    materialFamily: 'manga',
    badge: '暗色',
    bg: '#1c1917',
    ink: '#ede6dc',
    accent: '#92b491',
    secondary: '#e6a389',
    border: '#8f8377',
    isDark: true,
    keywords: ['koma', 'comic', '漫画', '午夜轻漫', '轻漫午夜', '暗色', '夜间', 'dark'],
  }),

  // Plush family
  defineTheme({
    id: 'plush-cream',
    label: '云朵奶绒',
    tagline: '蓬松暖绒',
    categoryId: 'plush',
    materialFamily: 'plush',
    badge: '亮色',
    bg: '#fbf6f0',
    ink: '#43352c',
    accent: '#c97b5d',
    secondary: '#ebd7c8',
    border: '#d4c1b3',
    keywords: ['plush', '毛绒', '软糯', '云朵', '奶绒', '暖色', '羊羔绒'],
  }),
  defineTheme({
    id: 'plush-cocoa',
    label: '可可绒毯',
    tagline: '暖褐绒面',
    categoryId: 'plush',
    materialFamily: 'plush',
    badge: '暗色',
    bg: '#221b18',
    ink: '#f0e6dc',
    accent: '#e09e7d',
    secondary: '#5a4941',
    border: '#5a4941',
    isDark: true,
    keywords: ['plush', '毛绒', '软糯', '可可', '绒毯', '暗色', '夜间', 'dark', '天鹅绒'],
  }),

  // Cartoon family
  defineTheme({
    id: 'cartoon-peach',
    label: '蜜桃涂鸦',
    tagline: '马卡龙绘本',
    categoryId: 'cartoon',
    materialFamily: 'cartoon',
    badge: '亮色',
    bg: '#fff8f3',
    ink: '#362938',
    accent: '#e56b6f',
    secondary: '#f6bd60',
    border: '#d47b78',
    keywords: ['cartoon', '卡通', '明快', '蜜桃', '涂鸦', '绘本'],
  }),
  defineTheme({
    id: 'cartoon-starlight',
    label: '星夜绘本',
    tagline: '星空插画',
    categoryId: 'cartoon',
    materialFamily: 'cartoon',
    badge: '暗色',
    bg: '#1b1e34',
    ink: '#eceeff',
    accent: '#f4b860',
    secondary: '#8ea4ff',
    border: '#6873b0',
    isDark: true,
    keywords: ['cartoon', '卡通', '明快', '星夜', '绘本', '暗色', '夜间', 'dark'],
  }),

  // Clear Glass family
  defineTheme({
    id: 'glass-glacier',
    label: '冰川晶透',
    tagline: '清透镜面',
    categoryId: 'glass',
    materialFamily: 'glass',
    badge: '亮色',
    bg: '#eef5fc',
    ink: '#1d2d42',
    accent: '#2563eb',
    secondary: '#7dd3fc',
    border: '#93c5fd',
    keywords: ['glass', '透明', '玻璃', '冰川', '晶透', '亮色'],
  }),
  defineTheme({
    id: 'glass-obsidian',
    label: '黑曜晶透',
    tagline: '曜石流光',
    categoryId: 'glass',
    materialFamily: 'glass',
    badge: '暗色',
    bg: '#0f141e',
    ink: '#e5edf8',
    accent: '#60a5fa',
    secondary: '#818cf8',
    border: '#3b4f6e',
    isDark: true,
    keywords: ['glass', '透明', '玻璃', '黑曜', '晶透', '暗色', '夜间', 'dark'],
  }),

  // Frosted Glass family
  defineTheme({
    id: 'frosted-mist',
    label: '晨雾磨砂',
    tagline: '轻雾半透',
    categoryId: 'frosted',
    materialFamily: 'frosted',
    badge: '亮色',
    bg: '#eef2f6',
    ink: '#1f2b38',
    accent: '#3d6b99',
    secondary: '#a8bfd6',
    border: '#b8c6d6',
    keywords: ['frosted', '磨砂', '毛玻璃', '晨雾', '亮色'],
  }),
  defineTheme({
    id: 'frosted-dusk',
    label: '暮雾磨砂',
    tagline: '夜雾柔和',
    categoryId: 'frosted',
    materialFamily: 'frosted',
    badge: '暗色',
    bg: '#181c24',
    ink: '#e5eaf2',
    accent: '#8cb4e8',
    secondary: '#6b7c9c',
    border: '#465268',
    isDark: true,
    keywords: ['frosted', '磨砂', '毛玻璃', '暮雾', '暗色', '夜间', 'dark'],
  }),

  // Classic family
  defineTheme({
    id: 'light',
    label: '浅色',
    tagline: '纯净素白',
    categoryId: 'classic',
    materialFamily: 'classic',
    bg: '#ffffff',
    ink: '#1f2924',
    accent: '#2a6049',
    border: '#dde2de',
    keywords: ['light', '浅色', '白', '日间'],
  }),
  defineTheme({
    id: 'eink',
    label: '墨水屏',
    tagline: '纸感灰白',
    categoryId: 'classic',
    materialFamily: 'classic',
    bg: '#f4f4f1',
    ink: '#161616',
    accent: '#323230',
    border: '#d4d4ce',
    keywords: ['eink', '墨水屏', 'kindle', '灰白'],
  }),
  defineTheme({
    id: 'paper',
    label: '护眼',
    tagline: '宣纸米白',
    categoryId: 'classic',
    materialFamily: 'classic',
    bg: '#faf8f3',
    ink: '#24302a',
    accent: '#2f5d46',
    border: '#dfd9cc',
    keywords: ['paper', '护眼', '宣纸', '米白'],
  }),
  defineTheme({
    id: 'mist',
    label: '雾蓝',
    tagline: '清爽灰蓝',
    categoryId: 'classic',
    materialFamily: 'classic',
    bg: '#eef3f7',
    ink: '#1e2d3b',
    accent: '#2c5b84',
    border: '#cfdbe6',
    keywords: ['mist', '雾蓝', '蓝'],
  }),
  defineTheme({
    id: 'sage',
    label: '青瓷',
    tagline: '竹影淡绿',
    categoryId: 'classic',
    materialFamily: 'classic',
    bg: '#eef4ee',
    ink: '#1e3028',
    accent: '#235c46',
    border: '#cddccf',
    keywords: ['sage', '青瓷', '绿'],
  }),
  defineTheme({
    id: 'rose',
    label: '樱笺',
    tagline: '暖粉宣纸',
    categoryId: 'classic',
    materialFamily: 'classic',
    bg: '#faf2f3',
    ink: '#362529',
    accent: '#8f4354',
    border: '#e4d2d6',
    keywords: ['rose', '樱笺', '粉'],
  }),
  defineTheme({
    id: 'sepia',
    label: '羊皮',
    tagline: '复古书页',
    categoryId: 'classic',
    materialFamily: 'classic',
    bg: '#f4ead8',
    ink: '#3b2c1e',
    accent: '#8a4b2a',
    border: '#dfcfb4',
    keywords: ['sepia', '羊皮', '复古', '暖黄'],
  }),
  defineTheme({
    id: 'forest',
    label: '松烟',
    tagline: '墨绿夜色',
    categoryId: 'classic',
    materialFamily: 'classic',
    bg: '#121f1a',
    ink: '#e2e6de',
    accent: '#68b995',
    border: '#243830',
    isDark: true,
    keywords: ['forest', '松烟', '暗色', '夜间', 'dark'],
  }),
  defineTheme({
    id: 'dark',
    label: '深色',
    tagline: '墨林深绿',
    categoryId: 'classic',
    materialFamily: 'classic',
    bg: '#161b18',
    ink: '#e2e7e2',
    accent: '#6eb792',
    border: '#2d3a33',
    isDark: true,
    keywords: ['dark', '深色', '暗色', '夜间', '黑'],
  }),
  defineTheme({
    id: 'mocha',
    label: '暮褐',
    tagline: '暖咖复古',
    categoryId: 'classic',
    materialFamily: 'classic',
    bg: '#1d1815',
    ink: '#eadfd2',
    accent: '#d49862',
    border: '#342b25',
    isDark: true,
    keywords: ['mocha', '暮褐', '暗色', '咖啡', 'dark'],
  }),
  defineTheme({
    id: 'midnight',
    label: '午夜',
    tagline: '深海靛蓝',
    categoryId: 'classic',
    materialFamily: 'classic',
    bg: '#121822',
    ink: '#dce5f2',
    accent: '#7aa7f7',
    border: '#273449',
    isDark: true,
    keywords: ['midnight', '午夜', '暗色', '蓝', 'dark'],
  }),
  defineTheme({
    id: 'dusk',
    label: '暗紫',
    tagline: '静谧紫灰',
    categoryId: 'classic',
    materialFamily: 'classic',
    bg: '#181622',
    ink: '#e4e1ef',
    accent: '#b39ddb',
    border: '#2e2a40',
    isDark: true,
    keywords: ['dusk', '暗紫', '暗色', '紫', 'dark'],
  }),
] as const

export const THEME_MAP: ReadonlyMap<ThemeMode, ThemeDescriptor> = new Map(
  THEME_MANIFEST.map(desc => [desc.id, desc]),
)

export const VALID_THEME_MODES: ReadonlySet<string> = new Set(THEME_MANIFEST.map(desc => desc.id))

export const THEME_BG_COLORS: Record<ThemeMode, string> = Object.fromEntries(
  THEME_MANIFEST.map(desc => [desc.id, desc.bg]),
) as Record<ThemeMode, string>

export const DARK_THEME_MODES: ReadonlySet<ThemeMode> = new Set(
  THEME_MANIFEST.filter(desc => desc.isDark).map(desc => desc.id),
)

const DEFAULT_THEME_DESCRIPTOR = THEME_MAP.get('paper')!

export function getThemeDescriptor(mode: ThemeMode | string | null | undefined): ThemeDescriptor {
  if (!mode) return DEFAULT_THEME_DESCRIPTOR
  return THEME_MAP.get(mode as ThemeMode) ?? DEFAULT_THEME_DESCRIPTOR
}

export function resolveMaterialFamily(mode: ThemeMode | string | null | undefined): MaterialFamily {
  return getThemeDescriptor(mode).materialFamily
}

export function resolveSoundPackId(mode: ThemeMode | string | null | undefined): SoundPackId {
  return getThemeDescriptor(mode).soundPackId
}

export function getThemesByCategory(categoryId: ThemeCategoryId): ThemeDescriptor[] {
  return THEME_MANIFEST.filter(desc => desc.categoryId === categoryId)
}
