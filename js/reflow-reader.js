// Engine for reflowable books (EPUB, MOBI, AZW3, FB2, DOCX, TXT, HTML),
// built on foliate-js. Text re-flows to the screen, so font size can change.

import '../lib/foliate/view.js'

export const THEMES = {
    paper: { bg: '#fbf7ef', fg: '#2a2622', link: '#8a4b16' },
    white: { bg: '#ffffff', fg: '#1d1d1f', link: '#1b5fb4' },
    sepia: { bg: '#f1e4c8', fg: '#433422', link: '#7a3e0c' },
    night: { bg: '#16181d', fg: '#d6d2c8', link: '#e2b36b' },
}

const css = ({ theme, fontSize, lineHeight, font, justify }) => {
    const t = THEMES[theme] ?? THEMES.paper
    const family = font === 'sans' ? 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
        : font === 'serif' ? 'Georgia, "Iowan Old Style", "Palatino Linotype", serif'
        : null
    return `
    @namespace epub "http://www.idpf.org/2007/ops";
    html { color-scheme: ${theme === 'night' ? 'dark' : 'light'}; background: ${t.bg} !important; color: ${t.fg} !important; font-size: ${fontSize}% !important; }
    body { background: transparent !important; color: inherit !important; ${family ? `font-family: ${family} !important;` : ''} }
    ${theme === 'night' ? 'body *:not(img):not(svg):not(video) { color: inherit !important; background-color: transparent !important; border-color: #444 !important; }' : ''}
    a:any-link { color: ${t.link} !important; }
    p, li, blockquote, dd {
        line-height: ${lineHeight} !important;
        text-align: ${justify ? 'justify' : 'start'};
        hyphens: auto; -webkit-hyphens: auto;
        widows: 2; orphans: 2;
    }
    [align="center"] { text-align: center; } [align="right"] { text-align: right; }
    pre { white-space: pre-wrap !important; }
    img, svg { max-width: 100%; }
    ${theme === 'night' ? 'img { filter: brightness(.85); }' : ''}
    aside[epub|type~="footnote"], aside[epub|type~="endnote"], aside[epub|type~="note"], aside[epub|type~="rearnote"] { display: none; }
    `
}

export class ReflowReader extends EventTarget {
    view
    book
    mode = 'flip'
    style = { theme: 'paper', fontSize: 100, lineHeight: 1.55, font: 'book', justify: true }
    #root
    #wheelAcc = 0

    constructor(root) {
        super()
        this.#root = root
    }

    async open(input) {
        this.view = document.createElement('foliate-view')
        this.view.className = 'reflow-view'
        this.#root.append(this.view)
        await this.view.open(input)
        this.book = this.view.book
        // swallow broken images/fonts rather than failing the whole chapter
        this.book.transformTarget?.addEventListener('data', ({ detail }) => {
            detail.data = Promise.resolve(detail.data).catch(() => '')
        })
        const r = this.view.renderer
        r.setAttribute('margin', '44px')
        r.setAttribute('gap', '6%')
        r.setAttribute('max-inline-size', '700px')
        r.setAttribute('max-column-count', '2')
        r.setAttribute('animated', '')
        this.#applyFlow()
        this.applyStyle()

        this.view.addEventListener('relocate', e => {
            const d = e.detail
            this.dispatchEvent(new CustomEvent('relocate', { detail: {
                fraction: d.fraction ?? 0,
                cfi: d.cfi,
                chapter: d.tocItem?.label ?? '',
                tocHref: d.tocItem?.href ?? null,
                page: d.location ? d.location.current + 1 : null,
                count: d.location?.total ?? null,
                sectionFraction: d.section ? null : null,
            } }))
            this.#wheelAcc = 0
        })
        this.view.addEventListener('load', e => this.#onDocLoad(e.detail.doc))
        this.view.addEventListener('external-link', e => {
            // let the reader confirm leaving the book
            e.preventDefault()
            const href = e.detail.a.href
            if (/^https?:/i.test(href) && confirm(`Open this link in a new tab?\n\n${href}`))
                window.open(href, '_blank', 'noopener,noreferrer')
        })
    }

    #onDocLoad(doc) {
        // keyboard shortcuts work even when focus is inside the book
        doc.addEventListener('keydown', e => this.dispatchEvent(new CustomEvent('key', { detail: e })))
        // tap / click on the page edges turns the page
        doc.addEventListener('click', e => {
            if (e.defaultPrevented || e.target.closest?.('a[href]')) return
            if (doc.getSelection()?.toString()) return
            // the book lives in an iframe; convert to a position on the screen
            const frame = doc.defaultView.frameElement?.getBoundingClientRect()
            const box = this.#root.getBoundingClientRect()
            const fx = ((frame?.left ?? 0) + e.clientX - box.left) / box.width
            if (this.mode === 'flip' && fx < .2) this.prev()
            else if (this.mode === 'flip' && fx > .8) this.next()
            else this.dispatchEvent(new Event('tap-middle'))
        })
        // in scroll mode, keep scrolling past the end of a chapter into the next one
        doc.addEventListener('wheel', e => {
            if (this.mode !== 'scroll') return
            const r = this.view.renderer
            const atEnd = r.end >= r.viewSize - 2
            const atStart = r.start <= 1
            if ((e.deltaY > 0 && atEnd) || (e.deltaY < 0 && atStart)) {
                this.#wheelAcc += e.deltaY
                if (this.#wheelAcc > 350) { this.#wheelAcc = 0; this.next() }
                else if (this.#wheelAcc < -350) { this.#wheelAcc = 0; this.prev() }
            } else this.#wheelAcc = 0
        }, { passive: true })
    }

    #applyFlow() {
        this.view?.renderer.setAttribute('flow', this.mode === 'scroll' ? 'scrolled' : 'paginated')
    }
    setMode(mode) {
        this.mode = mode
        this.#applyFlow()
    }
    applyStyle(patch = {}) {
        Object.assign(this.style, patch)
        this.view?.renderer.setStyles?.(css(this.style))
    }

    async init(lastLocation) {
        await this.view.init({ lastLocation, showTextStart: !lastLocation })
    }

    get toc() { return this.book?.toc ?? [] }
    get atChapterEnd() {
        const r = this.view?.renderer
        return r ? r.end >= r.viewSize - 2 : false
    }

    goTo(target) { return this.view.goTo(target) }
    goToFraction(f) { return this.view.goToFraction(f) }
    #hasAdjacent(dir) {
        const index = this.view?.renderer.getContents?.()[0]?.index
        if (index == null) return false
        const { sections } = this.book
        for (let i = index + dir; i >= 0 && i < sections.length; i += dir)
            if (sections[i].linear !== 'no') return true
        return false
    }
    next() {
        const r = this.view.renderer
        if (this.mode === 'scroll' && r.end >= r.viewSize - 2 && !this.#hasAdjacent(this.book.dir === 'rtl' ? -1 : 1)) return
        return this.view.goRight()
    }
    prev() {
        const r = this.view.renderer
        if (this.mode === 'scroll' && r.start <= 1 && !this.#hasAdjacent(this.book.dir === 'rtl' ? 1 : -1)) return
        return this.view.goLeft()
    }
    nextChapter() { return this.view.renderer.nextSection?.() }
    prevChapter() { return this.view.renderer.prevSection?.() }

    async * search(query) {
        for await (const r of this.view.search({ query, matchCase: false, matchDiacritics: false, matchWholeWords: false })) {
            if (r === 'done') return
            if (r.progress != null) yield { progress: r.progress, found: [] }
            if (r.subitems) yield {
                found: r.subitems.map(s => ({ cfi: s.cfi, chapter: r.label, excerpt: s.excerpt })),
            }
        }
    }
    clearSearch() { this.view?.clearSearch() }

    async cover() {
        try { return await this.book.getCover?.() } catch { return null }
    }
    get metadata() {
        const m = this.book?.metadata ?? {}
        const one = x => typeof x === 'string' ? x : x ? (x.name ? one(x.name) : Object.values(x)[0]) : ''
        const author = Array.isArray(m.author) ? m.author.map(one).join(', ') : one(m.author)
        return { title: one(m.title), author }
    }

    destroy() {
        try { this.view?.close() } catch {}
        this.view?.remove()
    }
}
