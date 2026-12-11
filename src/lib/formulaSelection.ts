/** Find the formula containing an editor caret or a selection within one formula. */
export function formulaAt(text: string, start: number, end: number) {
  const formulas = /\\\[([\s\S]*?)\\\]|\\\(([\s\S]*?)\\\)|\$\$([\s\S]*?)\$\$|(?<![\\$])\$(?!\$)((?:\\.|[^$\n\\])+?)\$(?!\$)/g
  for (const match of text.matchAll(formulas)) {
    const from = match.index!, to = from + match[0].length
    const inside = from < start && end < to
    if (inside || (start === from && end === to)) {
      return {
        start: from, end: to, tex: match[1] ?? match[2] ?? match[3] ?? match[4],
        display: match[1] !== undefined || match[3] !== undefined,
      }
    }
    if (from > end) break
  }
}
