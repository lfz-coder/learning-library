// Inline SVG lives in the reader document. Allow only local paint references.
export function unsafeDiagramCss(value: string): boolean {
  const rest = value.replace(/url\s*\(\s*["']?#[\w.:-]+["']?\s*\)/gi, '')
  return /\\|\/\*|(?:url|image-set|expression)\s*\(|(?:javascript|vbscript|behavior|-moz-binding)\s*:|@import\b/i.test(rest)
}
