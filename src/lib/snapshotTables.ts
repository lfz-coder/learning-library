// Keep native column sizing inside a separate, rounded scroll viewport.
export function wrapSnapshotTables(root: HTMLElement) {
  for (const table of root.querySelectorAll('table')) {
    if (table.parentElement?.classList.contains('snapshot-table-scroll')) continue
    const viewport = document.createElement('div')
    viewport.className = 'snapshot-table-scroll'
    table.replaceWith(viewport)
    viewport.append(table)
  }
}
