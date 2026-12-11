const TAB_VARIANT_PREFIX = 'learning-library:tab:variant:'

function parseTabset(el: Element): Array<{ link: HTMLElement; panel: HTMLElement; name: string }> {
  return Array.from(el.querySelectorAll<HTMLElement>(':scope > [role="tablist"] [role="tab"]')).flatMap(link => {
    const id = link.getAttribute('aria-controls')
    const panel = id && el.querySelector<HTMLElement>(':scope > .tab-content > #' + CSS.escape(id))
    return panel ? [{ link, panel, name: link.textContent?.trim() || id }] : []
  })
}

/**
 * Generic multi-variant tab detector (works for ANY site: frameworks, programming languages, OS, package managers, etc.).
 * Identifies the primary repeating tab-option family (labels appearing in >= 2 tabsets, or a single tabset with >= 2 tabs).
 */
export function variantStorageKey(options: string[]): string {
  return TAB_VARIANT_PREFIX + [...options].map(s => s.toLowerCase()).sort().join('|')
}

export function detectChapterFrameworks(html: string): { frameworks: string[]; defaultFramework: string } {
  if (!html.trim()) return { frameworks: [], defaultFramework: '' }
  const root = document.createElement('div')
  root.innerHTML = html
  const tabsets = Array.from(root.querySelectorAll('.panel-tabset'))
    .map(el => parseTabset(el))
    .filter(tabs => tabs.length >= 2)
  if (!tabsets.length) return { frameworks: [], defaultFramework: '' }

  const labelCounts = new Map<string, number>()
  const order: string[] = []
  for (const tabs of tabsets) {
    for (const t of tabs) {
      if (!labelCounts.has(t.name)) order.push(t.name)
      labelCounts.set(t.name, (labelCounts.get(t.name) ?? 0) + 1)
    }
  }

  // Prefer labels that recur across multiple tabsets (e.g., PyTorch/TF/JAX, macOS/Linux/Windows, Python/C++).
  const recurring = order.filter(name => (labelCounts.get(name) ?? 0) >= 2)
  const frameworks = recurring.length >= 2 ? recurring : tabsets.length === 1 ? tabsets[0].map(t => t.name) : []
  if (frameworks.length <= 1) return { frameworks: [], defaultFramework: '' }

  const key = variantStorageKey(frameworks)
  const saved = typeof localStorage !== 'undefined' ? (localStorage.getItem(key) || localStorage.getItem('learning-library:tab:framework')) : null
  const defaultFramework = (saved && frameworks.includes(saved) ? saved : frameworks[0]) || ''
  return { frameworks, defaultFramework }
}

export interface ScopedFrameworkExtract {
  scopedHtml: string
  slotOriginals: Map<string, string>
}

/**
 * Extracts a clean, single-variant editable view from any multi-tab chapter HTML.
 * - Tabsets belonging to the variant family that contain `framework` unwrap to ONLY that tab's content.
 * - Tabsets belonging to the same variant family that do NOT contain `framework` are hidden behind a lossless placeholder.
 * - Unrelated tabsets remain untouched.
 */
export function extractFrameworkView(fullHtml: string, framework: string, variantFamily?: string[]): ScopedFrameworkExtract {
  const root = document.createElement('div')
  root.innerHTML = fullHtml
  const slotOriginals = new Map<string, string>()
  const familySet = new Set(variantFamily?.length ? variantFamily : detectChapterFrameworks(fullHtml).frameworks)
  let slotIdx = 0

  for (const el of Array.from(root.querySelectorAll('.panel-tabset'))) {
    const tabs = parseTabset(el)
    if (!tabs.length || !tabs.some(t => familySet.has(t.name))) continue
    const slotId = String(slotIdx++)
    slotOriginals.set(slotId, el.outerHTML)

    const match = tabs.find(t => t.name === framework)
    if (match) {
      const slot = document.createElement('div')
      slot.className = 'fw-edit-slot'
      slot.dataset.fwSlot = slotId
      slot.dataset.fwName = framework
      slot.innerHTML = match.panel.innerHTML
      el.replaceWith(slot)
    } else {
      const placeholder = document.createElement('div')
      placeholder.className = 'fw-hidden-slot'
      placeholder.dataset.fwHidden = slotId
      placeholder.setAttribute('contenteditable', 'false')
      placeholder.setAttribute('hidden', '')
      el.replaceWith(placeholder)
    }
  }

  return { scopedHtml: root.innerHTML, slotOriginals }
}

/**
 * Merges single-variant edits back into the full multi-tab chapter HTML losslessly.
 */
export function mergeFrameworkView(
  editedScopedHtml: string,
  framework: string,
  slotOriginals: Map<string, string>,
): string {
  const root = document.createElement('div')
  root.innerHTML = editedScopedHtml

  for (const slot of Array.from(root.querySelectorAll<HTMLElement>('[data-fw-slot]'))) {
    const slotId = slot.dataset.fwSlot || ''
    const origHtml = slotOriginals.get(slotId)
    if (!origHtml) {
      slot.removeAttribute('data-fw-slot')
      slot.removeAttribute('data-fw-name')
      slot.classList.remove('fw-edit-slot')
      continue
    }
    const holder = document.createElement('div')
    holder.innerHTML = origHtml
    const tabset = holder.firstElementChild
    if (!tabset) continue
    const tabs = parseTabset(tabset)
    const match = tabs.find(t => t.name === framework)
    if (match) {
      match.panel.innerHTML = slot.innerHTML
    }
    slot.replaceWith(tabset)
  }

  for (const hiddenEl of Array.from(root.querySelectorAll<HTMLElement>('[data-fw-hidden]'))) {
    const slotId = hiddenEl.dataset.fwHidden || ''
    const origHtml = slotOriginals.get(slotId)
    if (!origHtml) {
      hiddenEl.remove()
      continue
    }
    const holder = document.createElement('div')
    holder.innerHTML = origHtml
    if (holder.firstElementChild) {
      hiddenEl.replaceWith(holder.firstElementChild)
    } else {
      hiddenEl.remove()
    }
  }

  return root.innerHTML
}
