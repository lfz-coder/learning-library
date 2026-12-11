// Run in the page. Send small probes until the same visible content has settled.
({ selectors, required, controls, verification, media, busy, modal, side, examples, gate, gateHint, gateSelector,
   app, exclusions, loading, invisible, catalog, articleOnly, capture, compareTeaser, pendingData }) => {
    const body = document.body
    if (!body || document.readyState === 'loading') return null
    // Playwright evaluation can itself activate the document. Only count
    // trusted events, without recording what was clicked or typed.
    const interaction = Symbol.for('learning-library:interaction')
    if (!(interaction in document)) {
        const activity = { interacted: false, submitted: false, storageChanged: false }
        document[interaction] = activity
        const mark = event => {
            if (!event.isTrusted) return
            activity.interacted = true
            activity.submitted = event.type === 'submit'
        }
        for (const name of ['pointerdown', 'keydown', 'input', 'submit']) document.addEventListener(name, mark, true)
        window.addEventListener('storage', event => {
            if (event.isTrusted && event.storageArea === window.localStorage) activity.storageChanged = true
        })
    }
    const activity = document[interaction]
    const { interacted, storageChanged } = activity
    activity.interacted = false
    activity.storageChanged = false
    // Autofocus alone must not prevent an OAuth popup or QR sign-in from
    // completing. Only report a boolean to the caller, never field contents.
    const field = document.activeElement
    const editing = !activity.submitted && field?.matches('input, textarea, [contenteditable=true]') &&
        !!(interacted || field.value || field.textContent)
    const isLoading = new RegExp(loading, 'i')
    const invisibleChars = new RegExp(invisible, 'g')
    const visibleText = text => text.replace(invisibleChars, '').trim()

    function visible(node) {
        return node.getClientRects().length > 0 &&
            !['hidden', 'collapse'].includes(getComputedStyle(node).visibility) &&
            !node.closest('[hidden], [aria-hidden=true]')
    }

    function firstVisible(selector, parent = document, exclude = '') {
        for (const node of parent.querySelectorAll(selector)) {
            if (visible(node) && (!exclude || !node.closest(exclude))) return node
        }
    }

    function articleRoot() {
        const candidates = []
        for (const node of document.querySelectorAll(required || selectors.join(','))) {
            if (!visible(node) || node.closest(side)) continue
            const rank = selectors.findIndex(selector => node.matches(selector))
            candidates.push({ node, rank: rank < 0 ? selectors.length : rank })
        }
        if (candidates.length < 2) return candidates[0]?.node
        candidates.sort((a, b) => a.rank - b.rank)
        const layout = new Set()
        for (const { node } of candidates) {
            if (layout.has(node)) continue
            const heading = firstVisible('h1', node, side)
            if (populated(node, sampleText(node, heading, exclusions))) return node
            for (let parent = node.parentElement; parent; parent = parent.parentElement) layout.add(parent)
        }
        return candidates[0]?.node
    }

    function populated(node, text) {
        return (text && !isLoading.test(text.replace(/\s+/g, ''))) || firstVisible(media, node, exclusions + ', h1')
    }

    // Ignore login tutorials, code samples and unrelated sidebar widgets.
    function textWalker(scope, heading, exclude) {
        return document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT
                return node === heading || node.matches(exclude) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP
            },
        })
    }

    function sampleText(scope, heading, exclude) {
        const walker = textWalker(scope, heading, exclude)
        let sample = ''
        while (sample.length < 400 && walker.nextNode()) {
            const node = walker.currentNode
            const value = visibleText(node.data)
            if (value && visible(node.parentElement)) sample += value.slice(0, 400) + ' '
        }
        return sample.trim().slice(0, 400)
    }

    function hasReadGate() {
        const marker = firstVisible(gateSelector, body, examples)
        if (marker) return true
        const pattern = new RegExp(gate, 'i')
        const hint = new RegExp(gateHint, 'i')
        if (!hint.test(body.textContent.replace(invisibleChars, ''))) return false
        const walker = textWalker(body, null, examples)
        while (walker.nextNode()) {
            const node = walker.currentNode
            const text = visibleText(node.data)
            if (!hint.test(text)) continue
            const parent = node.parentElement
            if (!visible(parent)) continue
            if (pattern.test(text)) return true
            for (const container of [parent, parent.parentElement]) {
                if (!container || container === body || container.childElementCount > 10 ||
                    (container.childNodes.length === 1 && container.firstChild === node)) continue
                if (pattern.test(sampleText(container, null, examples))) return true
            }
        }
        return false
    }

    function snapshot(element) {
        // The offline parser cannot see the site's CSS. Preserve collapsed
        // chapter trees, but exclude hidden links from other catalog templates.
        const queryParts = [...selectors]
        if (required) queryParts.push(required)
        if (catalog) queryParts.push('a[href]')
        const query = queryParts.join(',')
        const matches = Array.from(element.querySelectorAll(query))
        const hidden = []
        for (const [index, node] of matches.entries()) {
            if (visible(node)) continue
            if (node.matches('a[href]') && node.closest('details, nav, [role=navigation], .sidebar')) continue
            hidden.push(index)
        }
        if (!hidden.length) return element.outerHTML
        const copy = element.cloneNode(true)
        const copies = copy.querySelectorAll(query)
        for (const i of hidden) copies[i].setAttribute('hidden', '')
        return copy.outerHTML
    }

    // Hash only reading content. A changing clock or comment count in the
    // surrounding layout must not keep a complete article waiting forever.
    // Read intact subtrees in one go, even for deeply highlighted code.
    function hashContent(element) {
        const excluded = element.querySelectorAll(exclusions)
        if (!excluded.length) {
            updateHash(element.innerText.trim())
            return
        }
        const skip = new Set(excluded)
        const split = new Set()
        for (const node of excluded) {
            for (let p = node.parentElement; p && p !== element && !split.has(p); p = p.parentElement) split.add(p)
        }
        function visit(parent) {
            for (const node of parent.childNodes) {
                if (node.nodeType === Node.TEXT_NODE) updateHash(node.data)
                if (node.nodeType !== Node.ELEMENT_NODE || skip.has(node)) continue
                if (split.has(node)) visit(node)
                else if (visible(node)) updateHash(node.innerText ?? node.textContent)
            }
        }
        visit(element)
    }

    const readGate = hasReadGate()
    if (readGate && compareTeaser) return { readGate, editing, interacted, storageChanged, title: document.title }
    const root = articleRoot()
    const mount = !root && firstVisible(app)
    const scope = root || mount || body
    const heading = firstVisible('h1', scope, side)
    const title = heading?.innerText.trim() || ''
    const content = !!firstVisible('p, pre, table, figure', scope, side)
    const auth = readGate || Array.from(document.querySelectorAll(controls)).some(node =>
        visible(node) && (node.closest(modal) || (!node.closest(examples) &&
            (!content || scope.contains(node) || node.matches(verification))))
    )
    const dialogs = Array.from(document.querySelectorAll(modal)).filter(visible)
        .map(node => node.innerText.trim().slice(0, 400))
    const state = {
        url: location.href, title: document.title, text: sampleText(scope, heading, examples) || title.slice(0, 400),
        controls: auth, readGate, dialogs, content, ready: false, heading: title.slice(0, 400),
        hasForm: !!firstVisible('form', scope, examples),
        editing, interacted, storageChanged,
        article: !!root && (root.matches('article, [itemprop="articleBody"]') || !!root.closest('article')),
    }
    if (required && !root) return state
    // Record the excerpt even on a busy page. A site can clear aria-busy
    // and dismiss its login prompt without ever delivering the full article.
    let hash = 0
    function updateHash(value) {
        for (let i = 0; i < value.length; i++) hash = (Math.imul(hash, 31) + value.charCodeAt(i)) | 0
    }
    function fingerprintArticle() {
        // Compare the article alone. Dismissing a prompt inside the article
        // changes innerText even if no additional content was delivered.
        const walker = textWalker(scope, heading, [exclusions, gateSelector, modal, controls].join(','))
        const fragments = []
        while (walker.nextNode()) {
            const node = walker.currentNode
            const value = visibleText(node.data)
            if (value && visible(node.parentElement)) fragments.push(value)
        }
        // A split prompt and the excerpt may share the same parent. Removing
        // the whole parent would make the unchanged excerpt look newly loaded.
        const articleText = fragments.join(' ').replace(new RegExp(gate, 'gi'), '').replace(/\s+/g, '')
        if (articleText && !isLoading.test(articleText)) {
            updateHash(articleText)
        } else {
            for (const image of scope.querySelectorAll('img, video, audio')) {
                if (!visible(image) || image.closest(exclusions + ', ' + gateSelector)) continue
                updateHash(image.getAttribute('data-src') || image.src)
            }
            if (!hash) return
        }
        state.textHash = hash
    }

    // A generic login dialog can cover a teaser without explicit "read more"
    // wording. Python decides whether the dialog is an authentication prompt.
    if (readGate || (dialogs.length && root && !compareTeaser)) {
        fingerprintArticle()
        hash = 0
    }
    if (auth || pendingData) return state
    if (scope.closest('[aria-busy=true]') || scope.matches(busy) || firstVisible(busy, scope, side)) return state
    const linkScope = required || scope.closest(app) ? scope : document
    const links = catalog ? Array.from(linkScope.querySelectorAll('a[href]:not([href^="#"])'))
        .filter(link => !link.closest('header, footer, .comments, [role=toolbar]') && visible(link)) : []
    if (!links.length && !populated(scope, sampleText(scope, heading, exclusions))) return state
    state.ready = true
    // Same-length text replacements and lazy URL changes must reset the quiet
    // period too. Keep the full text and URLs inside the browser.
    if (compareTeaser) fingerprintArticle()
    hashContent(scope)
    for (const link of links) {
        updateHash(link.href)
        updateHash(link.textContent)
    }
    for (const image of scope.getElementsByTagName('img')) {
        if (image.closest(exclusions)) continue
        updateHash(image.getAttribute('data-src') || image.src)
        updateHash(image.getAttribute('data-srcset') || image.srcset)
    }
    const signature = [location.href, hash, links.length]
    state.signature = signature
    if (capture && !auth && signature.every((value, i) => capture[i] === value)) {
        state.html = snapshot(articleOnly && root ? root : document.documentElement)
    }
    return state
}
