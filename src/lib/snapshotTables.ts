const TABLE_SIZES_STORAGE_KEY = 'learning-library:table-sizes'
const MIN_COL_WIDTH = 48
const MIN_ROW_HEIGHT = 28

export interface SavedTableSize {
  cols?: Record<number, number>
  rows?: Record<number, number>
}

export interface TableResizeOptions {
  sourceId?: string | null
  pageId?: string | null
  onLayoutChange?: () => void
}

export interface SnapshotTableController {
  isInteracting: () => boolean
  destroy: () => void
}

interface CellPlacement {
  rowIdx: number
  row: HTMLTableRowElement
  cell: HTMLTableCellElement
  colStart: number
  colEnd: number
  rowSpan: number
}

function tableStorageKey(sourceId: string | null | undefined, pageId: string | null | undefined, tableIndex: number): string {
  return `${sourceId || '_'}::${pageId || '_'}::${tableIndex}`
}

function loadAllTableSizes(): Record<string, SavedTableSize> {
  try {
    const raw = localStorage.getItem(TABLE_SIZES_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, SavedTableSize>) : {}
  } catch {
    return {}
  }
}

function loadTableSize(key: string): SavedTableSize {
  const all = loadAllTableSizes()
  const entry = all[key]
  if (!entry || typeof entry !== 'object') return {}
  const cols: Record<number, number> = {}
  const rows: Record<number, number> = {}
  if (entry.cols && typeof entry.cols === 'object') {
    for (const [k, v] of Object.entries(entry.cols)) {
      const idx = Number(k)
      if (Number.isInteger(idx) && idx >= 0 && typeof v === 'number' && Number.isFinite(v) && v >= MIN_COL_WIDTH) {
        cols[idx] = Math.round(v)
      }
    }
  }
  if (entry.rows && typeof entry.rows === 'object') {
    for (const [k, v] of Object.entries(entry.rows)) {
      const idx = Number(k)
      if (Number.isInteger(idx) && idx >= 0 && typeof v === 'number' && Number.isFinite(v) && v >= MIN_ROW_HEIGHT) {
        rows[idx] = Math.round(v)
      }
    }
  }
  return {
    cols: Object.keys(cols).length ? cols : undefined,
    rows: Object.keys(rows).length ? rows : undefined,
  }
}

function saveTableSize(key: string, size: SavedTableSize): void {
  try {
    const all = loadAllTableSizes()
    const hasCols = !!size.cols && Object.keys(size.cols).length > 0
    const hasRows = !!size.rows && Object.keys(size.rows).length > 0
    if (!hasCols && !hasRows) {
      delete all[key]
    } else {
      all[key] = {
        ...(hasCols ? { cols: size.cols } : {}),
        ...(hasRows ? { rows: size.rows } : {}),
      }
    }
    if (Object.keys(all).length === 0) {
      localStorage.removeItem(TABLE_SIZES_STORAGE_KEY)
    } else {
      localStorage.setItem(TABLE_SIZES_STORAGE_KEY, JSON.stringify(all))
    }
  } catch {
    // Ignore storage quota or private mode errors
  }
}

function getDirectTableRows(table: HTMLTableElement): HTMLTableRowElement[] {
  const rows: HTMLTableRowElement[] = []
  for (const child of Array.from(table.children)) {
    const tag = child.tagName.toLowerCase()
    if (tag === 'tr') {
      rows.push(child as HTMLTableRowElement)
    } else if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') {
      for (const sub of Array.from(child.children)) {
        if (sub.tagName.toLowerCase() === 'tr') {
          rows.push(sub as HTMLTableRowElement)
        }
      }
    }
  }
  return rows
}

function mapTableCells(rows: HTMLTableRowElement[]): { colCount: number; cellPlacements: CellPlacement[] } {
  const grid: boolean[][] = []
  const cellPlacements: CellPlacement[] = []
  let colCount = 0

  rows.forEach((row, rowIdx) => {
    if (!grid[rowIdx]) grid[rowIdx] = []
    let col = 0
    for (const child of Array.from(row.children)) {
      if (!(child instanceof HTMLTableCellElement)) continue
      while (grid[rowIdx][col]) col++
      const colSpan = Math.max(1, child.colSpan || 1)
      const rowSpan = Math.max(1, child.rowSpan || 1)
      for (let r = 0; r < rowSpan; r++) {
        if (!grid[rowIdx + r]) grid[rowIdx + r] = []
        for (let c = 0; c < colSpan; c++) {
          grid[rowIdx + r][col + c] = true
        }
      }
      const colEnd = col + colSpan - 1
      colCount = Math.max(colCount, colEnd + 1)
      cellPlacements.push({ rowIdx, row, cell: child, colStart: col, colEnd, rowSpan })
      col += colSpan
    }
  })

  return { colCount, cellPlacements }
}

function measureColumnWidths(colCount: number, cellPlacements: CellPlacement[]): number[] {
  const widths = new Array<number>(colCount).fill(0)
  for (const p of cellPlacements) {
    if (p.colStart === p.colEnd && widths[p.colStart] === 0) {
      const w = p.cell.getBoundingClientRect().width
      if (w > 0) widths[p.colStart] = Math.round(w)
    }
  }
  for (const p of cellPlacements) {
    if (p.colStart < p.colEnd) {
      const totalW = p.cell.getBoundingClientRect().width
      let known = 0
      let unknownCount = 0
      for (let c = p.colStart; c <= p.colEnd; c++) {
        if (widths[c] > 0) known += widths[c]
        else unknownCount++
      }
      if (unknownCount > 0) {
        const share = totalW > 0
          ? Math.max(MIN_COL_WIDTH, Math.round((totalW - known) / unknownCount))
          : 96
        for (let c = p.colStart; c <= p.colEnd; c++) {
          if (widths[c] === 0) widths[c] = share
        }
      }
    }
  }
  return widths.map(w => Math.max(MIN_COL_WIDTH, w || 96))
}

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

/**
 * Enhances all reader tables (.snapshot-table-scroll > table) with smooth
 * drag-to-resize column widths and row heights, double-click reset, full-table
 * reset button, and per-(sourceId, pageId, tableIndex) localStorage persistence.
 */
export function enhanceSnapshotTables(
  root: HTMLElement,
  options: TableResizeOptions = {},
): SnapshotTableController {
  wrapSnapshotTables(root)

  const cleanups: Array<() => void> = []
  let activeDrag = false
  let suppressUntil = 0

  const markSuppressed = () => {
    suppressUntil = performance.now() + 200
  }

  const notifyLayout = () => {
    options.onLayoutChange?.()
  }

  const viewports = Array.from(root.querySelectorAll<HTMLElement>('.snapshot-table-scroll'))
  viewports.forEach((viewport, tableIndex) => {
    const table = viewport.querySelector<HTMLTableElement>(':scope > table')
    if (!table) return

    const rows = getDirectTableRows(table)
    if (!rows.length) return

    const { colCount, cellPlacements } = mapTableCells(rows)
    if (colCount <= 0) return

    // Wrap viewport in .snapshot-table-shell so the reset button stays anchored to top-right without scrolling horizontally.
    let shell = viewport.parentElement
    if (!shell || !shell.classList.contains('snapshot-table-shell')) {
      shell = document.createElement('div')
      shell.className = 'snapshot-table-shell'
      viewport.replaceWith(shell)
      shell.append(viewport)
    }

    // Remove any stale resize chrome if re-enhanced
    for (const stale of shell.querySelectorAll(':scope > [data-snapshot-ui]')) {
      stale.remove()
    }
    for (const stale of table.querySelectorAll('[data-snapshot-ui]')) {
      stale.remove()
    }

    const storageKey = tableStorageKey(options.sourceId, options.pageId, tableIndex)
    const saved = loadTableSize(storageKey)
    const state: { cols: Record<number, number>; rows: Record<number, number> } = {
      cols: { ...(saved.cols ?? {}) },
      rows: { ...(saved.rows ?? {}) },
    }

    let naturalColWidths: number[] | null = null
    let colElements: HTMLTableColElement[] = []

    // Create top-right reset action bar inside shell (in-flow above scroll viewport so it is never clipped by overflow/scroll containers)
    const actionsBar = document.createElement('div')
    actionsBar.className = 'snapshot-table-actions'
    actionsBar.setAttribute('data-snapshot-ui', 'true')

    const resetBtn = document.createElement('button')
    resetBtn.type = 'button'
    resetBtn.className = 'snapshot-table-reset-btn'
    resetBtn.setAttribute('data-snapshot-ui', 'true')
    resetBtn.setAttribute('aria-label', '重置表格尺寸')
    resetBtn.title = '恢复表格默认列宽与行高'
    resetBtn.textContent = '重置尺寸'
    actionsBar.append(resetBtn)
    shell.insertBefore(actionsBar, viewport)

    const syncCustomState = () => {
      const hasCustom = Object.keys(state.cols).length > 0 || Object.keys(state.rows).length > 0
      shell!.classList.toggle('has-custom-size', hasCustom)
      actionsBar.hidden = !hasCustom
      resetBtn.hidden = !hasCustom
    }

    const persist = () => {
      saveTableSize(storageKey, {
        cols: Object.keys(state.cols).length ? state.cols : undefined,
        rows: Object.keys(state.rows).length ? state.rows : undefined,
      })
      syncCustomState()
    }

    const ensureColGroup = (): HTMLTableColElement[] => {
      if (!naturalColWidths) {
        naturalColWidths = measureColumnWidths(colCount, cellPlacements)
      }
      if (colElements.length === colCount && table.classList.contains('is-col-resized')) {
        return colElements
      }
      // Remove any existing colgroup created by us
      const existing = table.querySelector(':scope > colgroup[data-table-resize-colgroup]')
      existing?.remove()

      const colgroup = document.createElement('colgroup')
      colgroup.setAttribute('data-table-resize-colgroup', 'true')
      colElements = []
      for (let c = 0; c < colCount; c++) {
        const col = document.createElement('col')
        const width = state.cols[c] ?? naturalColWidths[c] ?? 96
        col.style.width = `${Math.max(MIN_COL_WIDTH, Math.round(width))}px`
        colgroup.append(col)
        colElements.push(col)
      }
      table.prepend(colgroup)
      table.classList.add('is-col-resized')
      return colElements
    }

    const teardownColGroup = () => {
      table.querySelector(':scope > colgroup[data-table-resize-colgroup]')?.remove()
      colElements = []
      table.classList.remove('is-col-resized')
    }

    // Restore persisted column widths (measure natural widths first so zero-jitter & single-column reset work)
    if (Object.keys(state.cols).length > 0) {
      ensureColGroup()
    }
    // Restore persisted row heights
    for (const [rKey, h] of Object.entries(state.rows)) {
      const rIdx = Number(rKey)
      if (rows[rIdx]) {
        rows[rIdx].style.height = `${Math.max(MIN_ROW_HEIGHT, Math.round(h))}px`
      }
    }
    syncCustomState()

    table.classList.add('is-resizable-table')

    // Track handles by column and row for continuous hairline hover/drag feedback
    const colHandlesByIdx = new Map<number, HTMLElement[]>()
    const rowHandlesByIdx = new Map<number, HTMLElement[]>()

    const setColClass = (colIdx: number, cls: string, on: boolean) => {
      const list = colHandlesByIdx.get(colIdx)
      if (!list) return
      for (const el of list) el.classList.toggle(cls, on)
    }

    const setRowClass = (rowIdx: number, cls: string, on: boolean) => {
      const list = rowHandlesByIdx.get(rowIdx)
      if (!list) return
      for (const el of list) el.classList.toggle(cls, on)
    }

    const clearAllHoverAndDrag = () => {
      for (const list of colHandlesByIdx.values()) {
        for (const el of list) el.classList.remove('is-hover', 'is-dragging')
      }
      for (const list of rowHandlesByIdx.values()) {
        for (const el of list) el.classList.remove('is-hover', 'is-dragging')
      }
    }

    const onViewportScroll = () => {
      if (!activeDrag) clearAllHoverAndDrag()
    }
    viewport.addEventListener('scroll', onViewportScroll, { passive: true })
    cleanups.push(() => {
      viewport.removeEventListener('scroll', onViewportScroll)
    })

    const resetColumn = (colIdx: number) => {
      if (!(colIdx in state.cols)) return
      delete state.cols[colIdx]
      if (Object.keys(state.cols).length === 0) {
        teardownColGroup()
      } else if (colElements[colIdx]) {
        const fallback = naturalColWidths?.[colIdx] ?? 96
        colElements[colIdx].style.width = `${Math.max(MIN_COL_WIDTH, Math.round(fallback))}px`
      }
      persist()
      notifyLayout()
    }

    const resetRow = (rowIdx: number) => {
      if (!(rowIdx in state.rows)) return
      delete state.rows[rowIdx]
      if (rows[rowIdx]) {
        rows[rowIdx].style.height = ''
      }
      persist()
      notifyLayout()
    }

    const resetAll = () => {
      state.cols = {}
      state.rows = {}
      teardownColGroup()
      for (const row of rows) {
        row.style.height = ''
      }
      persist()
      notifyLayout()
    }

    const onResetPointerDown = (e: PointerEvent) => {
      e.stopPropagation()
      markSuppressed()
    }
    const onResetClick = (e: MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()
      markSuppressed()
      resetAll()
    }
    resetBtn.addEventListener('pointerdown', onResetPointerDown)
    resetBtn.addEventListener('click', onResetClick)
    cleanups.push(() => {
      resetBtn.removeEventListener('pointerdown', onResetPointerDown)
      resetBtn.removeEventListener('click', onResetClick)
    })

    // Attach handles to every cell
    const lastRowIdx = rows.length - 1
    for (const p of cellPlacements) {
      const colIdx = p.colEnd
      const rowIdx = Math.min(lastRowIdx, p.rowIdx + p.rowSpan - 1)

      // Column right-border handle
      const colHandle = document.createElement('span')
      colHandle.className = 'table-col-resizer'
      if (colIdx === colCount - 1) colHandle.classList.add('is-last-col')
      colHandle.setAttribute('data-snapshot-ui', 'true')
      colHandle.setAttribute('data-col-idx', String(colIdx))
      colHandle.setAttribute('aria-hidden', 'true')
      p.cell.append(colHandle)

      const colList = colHandlesByIdx.get(colIdx) ?? []
      colList.push(colHandle)
      colHandlesByIdx.set(colIdx, colList)

      const onColEnter = (e: PointerEvent) => {
        if (e.pointerType !== 'mouse') return
        setColClass(colIdx, 'is-hover', true)
      }
      const onColLeave = () => setColClass(colIdx, 'is-hover', false)
      const onColDblClick = (e: MouseEvent) => {
        e.preventDefault()
        e.stopPropagation()
        markSuppressed()
        window.getSelection()?.removeAllRanges()
        resetColumn(colIdx)
      }
      const onColPointerDown = (e: PointerEvent) => {
        if (e.pointerType === 'touch') return
        if (e.button !== 0) return
        e.preventDefault()
        e.stopPropagation()
        window.getSelection()?.removeAllRanges()

        const startX = e.clientX
        let initialized = false
        let startWidth = 0
        let rafId = 0

        activeDrag = true
        setColClass(colIdx, 'is-dragging', true)
        document.body.classList.add('is-table-resizing', 'is-table-resizing-col')

        const onMove = (moveEvent: PointerEvent) => {
          const delta = moveEvent.clientX - startX
          if (!initialized && Math.abs(delta) < 1) return
          if (!initialized) {
            const actualWidths = measureColumnWidths(colCount, cellPlacements)
            const cols = ensureColGroup()
            for (let c = 0; c < colCount; c++) {
              const w = Math.max(MIN_COL_WIDTH, Math.round(actualWidths[c] || 96))
              if (cols[c]) cols[c].style.width = `${w}px`
            }
            startWidth = actualWidths[colIdx] || Math.round(p.cell.getBoundingClientRect().width)
            initialized = true
          }
          const nextWidth = Math.max(MIN_COL_WIDTH, Math.round(startWidth + delta))
          if (colElements[colIdx]) {
            colElements[colIdx].style.width = `${nextWidth}px`
          }
          state.cols[colIdx] = nextWidth
          if (!rafId) {
            rafId = requestAnimationFrame(() => {
              rafId = 0
              notifyLayout()
            })
          }
        }

        const onUp = (upEvent: PointerEvent) => {
          upEvent.stopPropagation()
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp, true)
          window.removeEventListener('pointercancel', onUp, true)
          if (rafId) {
            cancelAnimationFrame(rafId)
            rafId = 0
          }
          activeDrag = false
          markSuppressed()
          setColClass(colIdx, 'is-dragging', false)
          setColClass(colIdx, 'is-hover', false)
          document.body.classList.remove('is-table-resizing', 'is-table-resizing-col')
          if (initialized) {
            persist()
            notifyLayout()
          }
        }

        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp, true)
        window.addEventListener('pointercancel', onUp, true)
      }

      colHandle.addEventListener('pointerenter', onColEnter)
      colHandle.addEventListener('pointerleave', onColLeave)
      colHandle.addEventListener('pointerdown', onColPointerDown)
      colHandle.addEventListener('dblclick', onColDblClick)
      cleanups.push(() => {
        colHandle.removeEventListener('pointerenter', onColEnter)
        colHandle.removeEventListener('pointerleave', onColLeave)
        colHandle.removeEventListener('pointerdown', onColPointerDown)
        colHandle.removeEventListener('dblclick', onColDblClick)
      })

      // Row bottom-border handle
      const rowHandle = document.createElement('span')
      rowHandle.className = 'table-row-resizer'
      if (rowIdx === lastRowIdx) rowHandle.classList.add('is-last-row')
      rowHandle.setAttribute('data-snapshot-ui', 'true')
      rowHandle.setAttribute('data-row-idx', String(rowIdx))
      rowHandle.setAttribute('aria-hidden', 'true')
      p.cell.append(rowHandle)

      const rowList = rowHandlesByIdx.get(rowIdx) ?? []
      rowList.push(rowHandle)
      rowHandlesByIdx.set(rowIdx, rowList)

      const targetRow = rows[rowIdx]
      const onRowEnter = (e: PointerEvent) => {
        if (e.pointerType !== 'mouse') return
        setRowClass(rowIdx, 'is-hover', true)
      }
      const onRowLeave = () => setRowClass(rowIdx, 'is-hover', false)
      const onRowDblClick = (e: MouseEvent) => {
        e.preventDefault()
        e.stopPropagation()
        markSuppressed()
        window.getSelection()?.removeAllRanges()
        resetRow(rowIdx)
      }
      const onRowPointerDown = (e: PointerEvent) => {
        if (e.pointerType === 'touch') return
        if (e.button !== 0) return
        e.preventDefault()
        e.stopPropagation()
        window.getSelection()?.removeAllRanges()

        const startY = e.clientY
        const startHeight = Math.round(targetRow.getBoundingClientRect().height)
        let moved = false
        let rafId = 0

        activeDrag = true
        setRowClass(rowIdx, 'is-dragging', true)
        document.body.classList.add('is-table-resizing', 'is-table-resizing-row')

        const onMove = (moveEvent: PointerEvent) => {
          const delta = moveEvent.clientY - startY
          if (!moved && Math.abs(delta) < 1) return
          moved = true
          const nextHeight = Math.max(MIN_ROW_HEIGHT, Math.round(startHeight + delta))
          targetRow.style.height = `${nextHeight}px`
          state.rows[rowIdx] = nextHeight
          if (!rafId) {
            rafId = requestAnimationFrame(() => {
              rafId = 0
              notifyLayout()
            })
          }
        }

        const onUp = (upEvent: PointerEvent) => {
          upEvent.stopPropagation()
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp, true)
          window.removeEventListener('pointercancel', onUp, true)
          if (rafId) {
            cancelAnimationFrame(rafId)
            rafId = 0
          }
          activeDrag = false
          markSuppressed()
          setRowClass(rowIdx, 'is-dragging', false)
          setRowClass(rowIdx, 'is-hover', false)
          document.body.classList.remove('is-table-resizing', 'is-table-resizing-row')
          if (moved) {
            persist()
            notifyLayout()
          }
        }

        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp, true)
        window.addEventListener('pointercancel', onUp, true)
      }

      rowHandle.addEventListener('pointerenter', onRowEnter)
      rowHandle.addEventListener('pointerleave', onRowLeave)
      rowHandle.addEventListener('pointerdown', onRowPointerDown)
      rowHandle.addEventListener('dblclick', onRowDblClick)
      cleanups.push(() => {
        rowHandle.removeEventListener('pointerenter', onRowEnter)
        rowHandle.removeEventListener('pointerleave', onRowLeave)
        rowHandle.removeEventListener('pointerdown', onRowPointerDown)
        rowHandle.removeEventListener('dblclick', onRowDblClick)
      })
    }
  })

  return {
    isInteracting: () => activeDrag || performance.now() < suppressUntil,
    destroy: () => {
      activeDrag = false
      document.body.classList.remove('is-table-resizing', 'is-table-resizing-col', 'is-table-resizing-row')
      while (cleanups.length) {
        cleanups.pop()?.()
      }
    },
  }
}
