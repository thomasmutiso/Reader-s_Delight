// Page engine for fixed-page books: PDF (via PDF.js) and comics (CBZ).
// Two ways to read: "flip" (one page at a time, page-turn animation)
// and "scroll" (all pages in one continuous column).

import * as pdfjsLib from '../lib/pdfjs/pdf.min.js'

const lib = p => new URL(`../lib/pdfjs/${p}`, import.meta.url).href
pdfjsLib.GlobalWorkerOptions.workerSrc = lib('pdf.worker.min.js')

/* ======================= sources ======================= */

export async function openPDF(file) {
    const transport = new pdfjsLib.PDFDataRangeTransport(file.size, [])
    transport.requestDataRange = (begin, end) =>
        file.slice(begin, end).arrayBuffer().then(chunk => transport.onDataRange(begin, chunk))
    const loadingTask = pdfjsLib.getDocument({
        range: transport,
        cMapUrl: lib('cmaps/'), cMapPacked: true,
        standardFontDataUrl: lib('standard_fonts/'),
        wasmUrl: lib('wasm/'), iccUrl: lib('iccs/'),
        isEvalSupported: false,
    })
    const pdf = await loadingTask.promise

    const first = (await pdf.getPage(1)).getViewport({ scale: 1 })
    const sizes = new Map()
    const texts = new Map()

    const getText = async i => {
        if (texts.has(i)) return texts.get(i)
        const page = await pdf.getPage(i + 1)
        const content = await page.getTextContent()
        const text = content.items.map(it => it.str + (it.hasEOL ? '\n' : '')).join('')
            .replace(/[ \t]+/g, ' ')
        texts.set(i, text)
        return text
    }

    let meta = {}
    try {
        const { info, metadata } = await pdf.getMetadata()
        meta = { title: metadata?.get('dc:title') || info?.Title, author: metadata?.get('dc:creator') || info?.Author }
        if (Array.isArray(meta.author)) meta.author = meta.author.join(', ')
    } catch {}

    const destToIndex = async dest => {
        try {
            if (typeof dest === 'string') dest = await pdf.getDestination(dest)
            if (!Array.isArray(dest)) return null
            const ref = dest[0]
            return typeof ref === 'number' ? ref : await pdf.getPageIndex(ref)
        } catch { return null }
    }

    return {
        kind: 'pdf',
        count: pdf.numPages,
        metadata: meta,
        defaultSize: { width: first.width, height: first.height },
        size: i => sizes.get(i),
        async render(i, el, cssWidth, signal) {
            const page = await pdf.getPage(i + 1)
            const base = page.getViewport({ scale: 1 })
            sizes.set(i, { width: base.width, height: base.height })
            const scale = cssWidth / base.width
            const viewport = page.getViewport({ scale })
            const dpr = Math.min(globalThis.devicePixelRatio || 1, 2.5)
            const canvas = document.createElement('canvas')
            canvas.width = Math.floor(viewport.width * dpr)
            canvas.height = Math.floor(viewport.height * dpr)
            canvas.style.width = `${viewport.width}px`
            canvas.style.height = `${viewport.height}px`
            const task = page.render({
                canvasContext: canvas.getContext('2d'), viewport,
                transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
            })
            signal?.addEventListener('abort', () => task.cancel())
            await task.promise
            if (signal?.aborted) return
            const textDiv = document.createElement('div')
            textDiv.className = 'textLayer'
            el.style.setProperty('--scale-factor', scale)
            el.style.setProperty('--total-scale-factor', scale)
            el.replaceChildren(canvas, textDiv)
            const textLayer = new pdfjsLib.TextLayer({
                textContentSource: page.streamTextContent(), container: textDiv, viewport,
            })
            await textLayer.render()
            for (const c of document.querySelectorAll('.hiddenCanvasElement')) c.style.display = 'none'
            // clickable links inside the PDF
            try {
                const annots = await page.getAnnotations()
                for (const a of annots) {
                    if (a.subtype !== 'Link' || !a.rect) continue
                    const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(a.rect)
                    const link = document.createElement('a')
                    link.className = 'pdf-link'
                    Object.assign(link.style, {
                        left: `${Math.min(x1, x2)}px`, top: `${Math.min(y1, y2)}px`,
                        width: `${Math.abs(x2 - x1)}px`, height: `${Math.abs(y2 - y1)}px`,
                    })
                    if (a.url) { link.href = a.url; link.target = '_blank'; link.rel = 'noopener noreferrer' }
                    else if (a.dest) {
                        link.href = '#'
                        link.addEventListener('click', async e => {
                            e.preventDefault()
                            const idx = await destToIndex(a.dest)
                            if (idx != null) el.dispatchEvent(new CustomEvent('pdf-goto', { bubbles: true, detail: idx }))
                        })
                    } else continue
                    el.append(link)
                }
            } catch {}
        },
        async toc() {
            const outline = await pdf.getOutline()
            if (!outline?.length) return []
            const map = async items => Promise.all(items.map(async it => ({
                label: it.title,
                href: await destToIndex(it.dest),
                subitems: it.items?.length ? await map(it.items) : null,
            })))
            return map(outline)
        },
        async * search(query) {
            const q = query.toLocaleLowerCase()
            for (let i = 0; i < pdf.numPages; i++) {
                const text = await getText(i)
                const lower = text.toLocaleLowerCase()
                const found = []
                let at = lower.indexOf(q)
                while (at !== -1 && found.length < 50) {
                    const pre = text.slice(Math.max(0, at - 40), at).replace(/\s+/g, ' ')
                    const post = text.slice(at + q.length, at + q.length + 60).replace(/\s+/g, ' ')
                    found.push({ page: i, excerpt: { pre, match: text.substr(at, q.length), post } })
                    at = lower.indexOf(q, at + q.length)
                }
                yield { progress: (i + 1) / pdf.numPages, found }
            }
        },
        getText,
        async cover(width = 300) {
            const el = document.createElement('div')
            await this.render(0, el, width)
            const canvas = el.querySelector('canvas')
            return new Promise(r => canvas.toBlob(r, 'image/jpeg', .8))
        },
        destroy: () => { try { loadingTask.destroy() } catch {} },
    }
}

export async function openCBZ(file) {
    const { configure, ZipReader, BlobReader, BlobWriter } = await import('../lib/foliate/vendor/zip.js')
    configure({ useWebWorkers: false })
    const reader = new ZipReader(new BlobReader(file))
    const entries = (await reader.getEntries())
        .filter(e => !e.directory && /\.(jpe?g|png|gif|webp|bmp|avif)$/i.test(e.filename) && !/(^|\/)__MACOSX\//.test(e.filename))
        .sort((a, b) => new Intl.Collator([], { numeric: true }).compare(a.filename, b.filename))
    if (!entries.length) throw new Error('This archive has no pictures in it.')
    const urls = new Map()
    const sizes = new Map()
    const url = async i => {
        if (!urls.has(i)) urls.set(i, URL.createObjectURL(await entries[i].getData(new BlobWriter())))
        return urls.get(i)
    }
    const loadImg = src => new Promise((res, rej) => {
        const img = new Image(); img.onload = () => res(img); img.onerror = rej; img.src = src
    })
    const firstImg = await loadImg(await url(0))
    sizes.set(0, { width: firstImg.naturalWidth, height: firstImg.naturalHeight })
    return {
        kind: 'cbz',
        count: entries.length,
        metadata: {},
        defaultSize: sizes.get(0),
        size: i => sizes.get(i),
        async render(i, el, cssWidth) {
            const img = await loadImg(await url(i))
            sizes.set(i, { width: img.naturalWidth, height: img.naturalHeight })
            img.style.width = `${cssWidth}px`
            img.draggable = false
            el.replaceChildren(img)
        },
        toc: async () => [],
        search: null,
        async cover() { return entries[0].getData(new BlobWriter()) },
        destroy() { for (const u of urls.values()) URL.revokeObjectURL(u); reader.close() },
    }
}

/* ======================= viewer ======================= */

export class PageReader extends EventTarget {
    page = 0
    mode = 'flip'
    zoom = 1
    #root
    #source
    #observer
    #renders = new Map()   // page index -> AbortController
    #highlight = null
    #busy = false
    #scrollTimer

    constructor(root, source) {
        super()
        this.#root = root
        this.#source = source
        root.classList.add('page-reader')
        root.addEventListener('pdf-goto', e => this.goTo(e.detail))
        this.#bindGestures()
        this.#resizeObs = new ResizeObserver(() => this.#relayoutSoon())
        this.#resizeObs.observe(root)
    }
    #resizeObs
    #relayoutTimer
    #lastWidth = 0
    #destroyed = false
    #relayoutSoon() {
        if (this.#destroyed) return
        const w = this.#root.clientWidth
        if (Math.abs(w - this.#lastWidth) < 2 && this.mode === 'scroll') return
        clearTimeout(this.#relayoutTimer)
        this.#relayoutTimer = setTimeout(() => this.layout(), 150)
    }

    get count() { return this.#source.count }
    get source() { return this.#source }

    setMode(mode) {
        this.mode = mode
        this.layout()
    }
    setZoom(z) {
        this.zoom = Math.min(4, Math.max(.5, z))
        this.layout()
    }

    #pageSize(i) {
        return this.#source.size(i) ?? this.#source.defaultSize
    }
    #fitWidth(i) {
        const W = this.#root.clientWidth, H = this.#root.clientHeight
        const { width, height } = this.#pageSize(i)
        if (this.mode === 'scroll') return Math.min(W - 24, 980) * this.zoom
        // flip: whole page visible
        const fit = Math.min((W - 24) / width, (H - 24) / height)
        return width * fit * this.zoom
    }

    #cancelAll() {
        for (const c of this.#renders.values()) c.abort()
        this.#renders.clear()
    }

    async #renderInto(i, el, width) {
        this.#renders.get(i)?.abort()
        const ctrl = new AbortController()
        this.#renders.set(i, ctrl)
        el.dataset.rendered = 'pending'
        try {
            await this.#source.render(i, el, width, ctrl.signal)
            if (ctrl.signal.aborted) return
            el.dataset.rendered = 'yes'
            if (this.#highlight?.page === i) this.#applyHighlight(el, this.#highlight.query)
        } catch (e) {
            if (e?.name !== 'RenderingCancelledException') console.warn(e)
            el.dataset.rendered = ''
        } finally {
            if (this.#renders.get(i) === ctrl) this.#renders.delete(i)
        }
    }

    layout() {
        if (this.#destroyed) return
        this.#lastWidth = this.#root.clientWidth
        this.#cancelAll()
        this.#observer?.disconnect()
        this.#root.replaceChildren()
        this.#root.dataset.mode = this.mode
        if (this.mode === 'scroll') this.#layoutScroll()
        else this.#layoutFlip()
    }

    /* ---------- scroll mode ---------- */
    #layoutScroll() {
        const col = document.createElement('div')
        col.className = 'pages-column'
        const frag = document.createDocumentFragment()
        for (let i = 0; i < this.count; i++) {
            const el = document.createElement('div')
            el.className = 'pg'
            el.dataset.index = i
            const w = this.#fitWidth(i)
            const { width, height } = this.#pageSize(i)
            el.style.width = `${w}px`
            el.style.height = `${w * height / width}px`
            const label = document.createElement('span')
            label.className = 'pg-num'
            label.textContent = i + 1
            el.append(label)
            frag.append(el)
        }
        col.append(frag)
        this.#root.append(col)

        this.#observer = new IntersectionObserver(entries => {
            for (const e of entries) {
                const el = e.target, i = +el.dataset.index
                if (e.isIntersecting) {
                    if (!el.dataset.rendered) this.#renderInto(i, el, parseFloat(el.style.width)).then(() => {
                        // correct the height once the true page size is known
                        const { width, height } = this.#pageSize(i)
                        el.style.height = `${parseFloat(el.style.width) * height / width}px`
                    })
                } else if (el.dataset.rendered) {
                    this.#renders.get(i)?.abort()
                    el.dataset.rendered = ''
                    el.replaceChildren(Object.assign(document.createElement('span'),
                        { className: 'pg-num', textContent: i + 1 }))
                }
            }
        }, { root: this.#root, rootMargin: '150% 0px' })
        for (const el of col.children) this.#observer.observe(el)

        this.#root.onscroll = () => {
            clearTimeout(this.#scrollTimer)
            this.#scrollTimer = setTimeout(() => this.#updateFromScroll(), 120)
        }
        this.#scrollToPage(this.page, false)
    }
    #scrollToPage(i, smooth) {
        const el = this.#root.querySelector(`.pg[data-index="${i}"]`)
        if (!el) return
        this.#root.scrollTo({ top: el.offsetTop - 12, behavior: smooth ? 'smooth' : 'instant' })
        this.page = i
        this.#emit()
    }
    #updateFromScroll() {
        if (this.mode !== 'scroll') return
        const mid = this.#root.scrollTop + this.#root.clientHeight * .35
        const pages = this.#root.querySelectorAll('.pg')
        let lo = 0, hi = pages.length - 1
        while (lo < hi) {   // binary search for the page under the reading line
            const m = (lo + hi + 1) >> 1
            if (pages[m].offsetTop <= mid) lo = m; else hi = m - 1
        }
        if (lo !== this.page) { this.page = lo; this.#emit() }
    }

    /* ---------- flip mode ---------- */
    #layoutFlip() {
        this.#root.onscroll = null
        const stage = document.createElement('div')
        stage.className = 'flip-stage'
        this.#root.append(stage)
        this.#showFlipPage(this.page, 0)
    }
    #makeFlipPage(i) {
        const el = document.createElement('div')
        el.className = 'pg flip-page'
        el.dataset.index = i
        const w = this.#fitWidth(i)
        const { width, height } = this.#pageSize(i)
        el.style.width = `${w}px`
        el.style.height = `${w * height / width}px`
        return el
    }
    async #showFlipPage(i, dir) {
        const stage = this.#root.querySelector('.flip-stage')
        if (!stage) return
        const old = stage.querySelector('.flip-page:not(.leaving)')
        const el = this.#makeFlipPage(i)
        this.page = i
        this.#emit()
        await this.#renderInto(i, el, parseFloat(el.style.width))
        // re-fit in case the real page size differs from the guess
        const w = this.#fitWidth(i), { width, height } = this.#pageSize(i)
        if (Math.abs(parseFloat(el.style.width) - w) > 2) {
            el.style.width = `${w}px`; el.style.height = `${w * height / width}px`
            await this.#renderInto(i, el, w)
        }
        if (this.page !== i) return   // reader already moved on
        const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches
        if (!old || !dir || reduce) {
            stage.replaceChildren(el)
        } else if (dir > 0) {
            // the old page turns away to the left, revealing the new one beneath
            stage.prepend(el)
            old.classList.add('leaving', 'turn-forward')
            old.addEventListener('animationend', () => old.remove(), { once: true })
            setTimeout(() => old.remove(), 900)
        } else {
            // the previous page swings back in over the current one
            stage.append(el)
            el.classList.add('turn-back')
            old.classList.add('leaving')
            el.addEventListener('animationend', () => { old.remove(); el.classList.remove('turn-back') }, { once: true })
            setTimeout(() => old.isConnected && old.remove(), 900)
        }
        // warm up the next page so turning feels instant
        if (i + 1 < this.count && this.#source.kind === 'pdf') this.#source.getText?.(i + 1)
    }

    /* ---------- navigation ---------- */
    async goTo(i, { highlight } = {}) {
        i = Math.max(0, Math.min(this.count - 1, i | 0))
        this.#highlight = highlight ? { page: i, query: highlight } : null
        if (this.mode === 'scroll') {
            this.#scrollToPage(i, false)
            const el = this.#root.querySelector(`.pg[data-index="${i}"]`)
            if (highlight && el?.dataset.rendered === 'yes') this.#applyHighlight(el, highlight)
        } else {
            const dir = i > this.page ? 1 : i < this.page ? -1 : 0
            await this.#showFlipPage(i, Math.abs(i - this.page) === 1 ? dir : 0)
        }
    }
    async next() {
        if (this.page >= this.count - 1) return
        if (this.mode === 'scroll') return this.#scrollBy(1)
        if (this.#busy) return
        this.#busy = true
        await this.#showFlipPage(this.page + 1, 1)
        setTimeout(() => this.#busy = false, 250)
    }
    async prev() {
        if (this.mode === 'scroll') return this.#scrollBy(-1)
        if (this.page <= 0 || this.#busy) return
        this.#busy = true
        await this.#showFlipPage(this.page - 1, -1)
        setTimeout(() => this.#busy = false, 250)
    }
    #scrollBy(dir) {
        this.#root.scrollBy({ top: dir * this.#root.clientHeight * .9, behavior: 'smooth' })
    }

    #applyHighlight(el, query) {
        const q = query.toLocaleLowerCase()
        el.querySelectorAll('mark.hl').forEach(m => m.replaceWith(m.textContent))
        for (const span of el.querySelectorAll('.textLayer span')) {
            const t = span.textContent, at = t.toLocaleLowerCase().indexOf(q)
            if (at === -1) continue
            span.textContent = ''
            const mark = document.createElement('mark')
            mark.className = 'hl'
            mark.textContent = t.substr(at, q.length)
            span.append(t.slice(0, at), mark, t.slice(at + q.length))
        }
    }

    #bindGestures() {
        let x0 = null, y0 = null, t0 = 0
        this.#root.addEventListener('pointerdown', e => {
            if (this.mode !== 'flip' || e.pointerType === 'mouse' && e.button !== 0) return
            x0 = e.clientX; y0 = e.clientY; t0 = Date.now()
        })
        this.#root.addEventListener('pointerup', e => {
            if (this.mode !== 'flip' || x0 == null) return
            const dx = e.clientX - x0, dy = e.clientY - y0
            x0 = null
            if (e.target.closest('a')) return
            if (getSelection().toString()) return
            if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) {
                dx < 0 ? this.next() : this.prev()
            } else if (Math.abs(dx) < 8 && Math.abs(dy) < 8 && Date.now() - t0 < 400) {
                // tap the outer quarter of the screen to turn the page
                const r = this.#root.getBoundingClientRect()
                const fx = (e.clientX - r.left) / r.width
                if (fx < .25) this.prev()
                else if (fx > .75) this.next()
                else this.dispatchEvent(new Event('tap-middle'))
            }
        })
    }

    #emit() {
        this.dispatchEvent(new CustomEvent('relocate', {
            detail: { page: this.page, count: this.count, fraction: this.count > 1 ? this.page / (this.count - 1) : 1 },
        }))
    }

    destroy() {
        this.#destroyed = true
        clearTimeout(this.#relayoutTimer)
        this.#cancelAll()
        this.#observer?.disconnect()
        this.#resizeObs.disconnect()
        this.#root.onscroll = null
        this.#root.replaceChildren()
        this.#root.classList.remove('page-reader')
        this.#source.destroy?.()
    }
}
