import { db } from './db.js'
import { ACCEPT, FORMATS, detectFormat, decodeText, textToHTML, docxToHTML, makeHTMLBook } from './formats.js'

const $ = s => document.querySelector(s)
const $$ = s => [...document.querySelectorAll(s)]
const h = (tag, props = {}, ...kids) => {
    const el = tag === 'svg' ? document.createElementNS('http://www.w3.org/2000/svg', 'svg') : document.createElement(tag)
    for (const [k, v] of Object.entries(props)) {
        if (k === 'class') el.setAttribute('class', v)
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
        else if (k === 'dataset') Object.assign(el.dataset, v)
        else if (v != null && v !== false) el.setAttribute(k, v)
    }
    el.append(...kids.flat().filter(x => x != null && x !== false))
    return el
}
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms) } }
const pct = f => `${Math.round((f ?? 0) * 100)}%`
const fileStem = name => name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim()

/* ---------------- preferences (per device) ---------------- */
const PREFS_KEY = 'readers-delight-prefs'
const prefs = Object.assign(
    { theme: 'paper', fontSize: 100, lineHeight: 1.55, font: 'book', flowMode: 'flip', pageMode: 'scroll' },
    (() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY)) } catch { return null } })(),
)
const savePrefs = () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)) } catch {} }
const setTheme = theme => {
    document.body.className = `theme-${theme}`
    const bg = getComputedStyle(document.body).getPropertyValue('--bg').trim()
    $('meta[name="theme-color"]').content = bg
}
setTheme(prefs.theme)

/* ---------------- id + covers ---------------- */
async function fileId(file) {
    const sample = await file.slice(0, 1 << 20).arrayBuffer()
    const extra = new TextEncoder().encode(`${file.size}`)
    const data = new Uint8Array(sample.byteLength + extra.length)
    data.set(new Uint8Array(sample)); data.set(extra, sample.byteLength)
    const hash = await crypto.subtle.digest('SHA-256', data)
    return [...new Uint8Array(hash).slice(0, 12)].map(b => b.toString(16).padStart(2, '0')).join('')
}

async function shrinkImage(blob, width = 320) {
    try {
        const bmp = await createImageBitmap(blob)
        const scale = Math.min(1, width / bmp.width)
        const c = document.createElement('canvas')
        c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale)
        c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height)
        return await new Promise(r => c.toBlob(r, 'image/jpeg', .82))
    } catch { return null }
}

const PALETTE = ['#7b3f22', '#2f5d50', '#3b4a7a', '#7a2e4a', '#5b5427', '#2d5f7a', '#6b3a7a', '#8a5a1c']
function genCover(book) {
    let hsh = 0
    for (const c of book.title || '') hsh = (hsh * 31 + c.charCodeAt(0)) | 0
    const color = PALETTE[Math.abs(hsh) % PALETTE.length]
    return h('div', { class: 'gen-cover', style: `background: linear-gradient(160deg, ${color}, color-mix(in srgb, ${color} 70%, black))` },
        h('div', {}, h('div', { class: 'gc-title' }, book.title || 'Untitled'), h('div', { class: 'gc-rule' })),
        h('div', { class: 'gc-author' }, book.author || ''))
}
const coverURLs = new Map()
function coverEl(book) {
    const box = h('div', { class: 'cover' })
    if (book.cover) {
        if (!coverURLs.has(book.id)) coverURLs.set(book.id, URL.createObjectURL(book.cover))
        box.append(h('img', { src: coverURLs.get(book.id), alt: '' }))
    } else box.append(genCover(book))
    return box
}

/* ---------------- opening a file into an engine ---------------- */
async function loadEngine(file, format, stage) {
    if (format === 'pdf' || format === 'cbz') {
        const { openPDF, openCBZ, PageReader } = await import('./page-reader.js')
        const source = format === 'pdf' ? await openPDF(file) : await openCBZ(file)
        stage.classList.add(`kind-${source.kind}`)
        const reader = new PageReader(stage, source)
        return { type: 'page', reader, source }
    }
    const { ReflowReader } = await import('./reflow-reader.js')
    const reader = new ReflowReader(stage)
    let input = file
    if (format === 'docx' || format === 'txt' || format === 'html') {
        const title = fileStem(file.name)
        let html
        if (format === 'docx') html = await docxToHTML(file)
        else if (format === 'txt') html = textToHTML(await decodeText(file))
        else {
            const doc = new DOMParser().parseFromString(await decodeText(file), 'text/html')
            html = doc.body.innerHTML
        }
        input = makeHTMLBook(html, { title })
    }
    await reader.open(input)
    return { type: 'reflow', reader }
}

/* ---------------- library ---------------- */
let books = []

const fmtSize = bytes => bytes == null ? '—'
    : bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(1)} GB`
    : bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`

class SpaceError extends Error {}
const isSpaceError = e => e instanceof SpaceError
    || ['QuotaExceededError', 'UnknownError'].includes(e?.name)
    || /quota|space|memory|disk|storage/i.test(e?.message ?? '')

// give a book back as a normal file (lands in the phone's Downloads)
async function saveCopy(book) {
    const blob = await db.getFile(book.id)
    if (!blob) { toast('This book’s file is missing from the app.'); return }
    const url = URL.createObjectURL(blob)
    const a = h('a', { href: url, download: book.fileName || `${book.title}.${book.format}` })
    document.body.append(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 60000)
    toast(`Saving “${book.title}” to your Downloads…`)
}

async function removeBook(book, { ask = true } = {}) {
    if (ask && !confirm(`Remove “${book.title}” from Reader’s Delight?\n\nIts copy in the app, your place and its bookmarks will be deleted. If you no longer have the original file, choose “Cancel” and save a copy first.`)) return false
    await db.deleteBook(book.id)
    if (coverURLs.has(book.id)) { URL.revokeObjectURL(coverURLs.get(book.id)); coverURLs.delete(book.id) }
    return true
}

async function addFiles(files) {
    const added = [], failures = []
    let spaceProblem = null
    let lastError = null
    for (const file of files) {
        try {
            const format = await detectFormat(file)
            if (!format) { toast(`“${file.name}” is not a format Reader’s Delight can read.`); continue }
            const id = await fileId(file)
            const existing = await db.getBook(id)
            if (existing) { added.push(existing); continue }
            // check there is room before doing any work
            const est = await db.usage()
            if (est?.quota && est.quota - est.usage < file.size * 1.05 + 2097152) throw new SpaceError('no space')
            toast(`Adding “${fileStem(file.name)}”…`, null, 60000)
            const meta = { title: fileStem(file.name), author: '', cover: null }
            // open it off-screen once to read the title, author and cover
            const tmp = h('div', { style: 'position:fixed;left:-9999px;top:0;width:600px;height:800px;' })
            document.body.append(tmp)
            try {
                const eng = await loadEngine(file, format, tmp)
                const m = eng.type === 'page' ? eng.source.metadata : eng.reader.metadata
                if (m.title && m.title.trim().length > 1) meta.title = m.title.trim()
                if (m.author) meta.author = m.author
                const raw = eng.type === 'page' ? await eng.source.cover() : await eng.reader.cover()
                if (raw) meta.cover = await shrinkImage(raw)
                eng.reader.destroy()
            } catch (e) {
                console.warn('Could not read details of', file.name, e)
            } finally { tmp.remove() }
            const book = {
                id, format, ...meta, fileName: file.name, size: file.size,
                added: Date.now(), lastOpened: 0, progress: 0, location: null,
            }
            await db.putFile(id, file)
            try { await db.putBook(book) } catch (e) { await db.deleteBook(id).catch(() => {}); throw e }
            added.push(book)
        } catch (e) {
            console.error(e)
            // only blame storage when the numbers say storage really is short
            const est = await db.usage().catch(() => null)
            const reallyShort = e instanceof SpaceError || (est?.quota && est.quota - est.usage < file.size * 1.05 + 2097152)
            if (reallyShort) {
                spaceProblem = `Phone storage is full — “${fileStem(file.name)}” (${fmtSize(file.size)}) could not be added.`
                break   // the rest won't fit either
            }
            failures.push(`“${fileStem(file.name)}” — ${db.describe(e)}`)
            lastError = db.describe(e)
        }
    }
    hideToast()
    if (spaceProblem) toast(spaceProblem, { label: 'Free up space', fn: openStorage }, 12000)
    else if (failures.length) {
        try { localStorage.setItem('readers-delight-last-error', `${new Date().toLocaleString()} · ${lastError}`) } catch {}
        toast(`Could not add ${failures.join('; ')}`, { label: 'Repair library', fn: openStorage }, 15000)
    }
    db.persist()
    await renderLibrary().catch(console.error)
    return added
}

async function renderLibrary() {
    books = (await db.getBooks()).sort((a, b) => (b.lastOpened || b.added) - (a.lastOpened || a.added))
    const filter = $('#lib-filter').value.trim().toLowerCase()
    $('#empty').hidden = books.length > 0
    $('#shelf-wrap').hidden = books.length === 0
    $('#lib-filter').hidden = books.length < 6

    // continue reading
    const last = books.find(b => b.lastOpened && b.progress < .995)
    const cont = $('#continue')
    cont.hidden = !last || !!filter
    if (last) {
        cont.replaceChildren(
            coverEl(last),
            h('div', {},
                h('div', { class: 'eyebrow' }, 'Continue reading'),
                h('h3', {}, last.title),
                h('p', { class: 'author' }, last.author || FORMATS[last.format]),
                h('div', { class: 'bar-track' }, h('div', { class: 'bar-fill', style: `width:${pct(last.progress)}` })),
                h('div', { class: 'where' }, `${pct(last.progress)} read${last.where ? ` · ${last.where}` : ''}`)))
        cont.onclick = () => openBook(last.id)
    }

    const shown = books.filter(b => !filter || `${b.title} ${b.author}`.toLowerCase().includes(filter))
    $('#shelf-count').textContent = `(${books.length})`
    $('#shelf').replaceChildren(...shown.map(b => h('li', { class: 'book-card', tabindex: 0, 'aria-label': b.title,
        onclick: () => openBook(b.id),
        onkeydown: e => { if (e.key === 'Enter') openBook(b.id) },
    },
        h('div', { style: 'position:relative' }, coverEl(b), h('span', { class: 'badge' }, b.format.toUpperCase())),
        h('div', { class: 'card-title' }, b.title),
        h('div', { class: 'card-author' }, b.author || ' '),
        h('div', { class: 'bar-track' }, h('div', { class: 'bar-fill', style: `width:${pct(b.progress)}` })),
        h('div', { class: 'card-meta' },
            h('span', {}, b.lastOpened ? `${pct(b.progress)} read` : 'New'),
            h('span', { class: 'card-btns' },
                h('button', { class: 'icon-btn card-del', title: 'Save a copy to phone', 'aria-label': `Save a copy of ${b.title}`,
                    onclick: e => { e.stopPropagation(); saveCopy(b) } }, h('svg', {}, svgUse('i-download'))),
                h('button', { class: 'icon-btn card-del', title: 'Remove from library', 'aria-label': `Remove ${b.title}`,
                    onclick: async e => {
                        e.stopPropagation()
                        if (await removeBook(b)) renderLibrary()
                    } }, h('svg', {}, svgUse('i-trash'))))),
    )))

    const est = await db.usage()
    const total = books.reduce((n, b) => n + (b.size || 0), 0)
    $('#storage-note').textContent = books.length
        ? `${books.length} ${books.length === 1 ? 'book' : 'books'} · ${fmtSize(total)}${est?.quota ? ` · ${fmtSize(Math.max(0, est.quota - est.usage))} free for books` : ''}`
        : ''
}

/* ---------------- library health check & repair ---------------- */
const APP_VERSION = '1.3 · 22 Dec 2026'
function healthSection(list) {
    const out = h('div', { class: 'st-health' })
    const show = (title, result, extra) => out.replaceChildren(
        h('div', { class: `st-health-head ${result.ok ? 'ok' : 'warn'}` }, title),
        h('table', { class: 'st-steps' }, h('tbody', {}, result.steps.map(st => h('tr', {},
            h('td', {}, st.ok ? '✅' : '❌'), h('td', {}, st.label, st.error ? h('div', { class: 'st-sub' }, st.error) : null))))),
        ...(extra ? [extra] : []), buttons(),
        h('p', { class: 'st-sub', style: 'margin-top:10px' }, `App version ${APP_VERSION}`))
    const lastErr = (() => { try { return localStorage.getItem('readers-delight-last-error') } catch { return null } })()
    const buttons = () => h('div', { class: 'st-health-btns' },
        h('button', { class: 'btn small', onclick: async () => {
            out.querySelector('.st-health-btns')?.replaceChildren(h('span', { class: 'st-sub' }, 'Checking…'))
            const r = await db.selfTest()
            show(r.ok ? 'Library is working properly' : 'The library has a problem', r,
                r.ok ? h('p', { class: 'st-note' }, 'Saving works. If a book still won’t add, the phone could not read that file — try copying it to Downloads again.') : null)
        } }, 'Check library'),
        h('button', { class: 'btn small danger', onclick: async () => {
            const n = list.length
            const msg = n
                ? `Repair the library?\n\nThis deletes the app’s storage and starts a clean one. Your ${n} ${n === 1 ? 'book' : 'books'}, places and bookmarks in the app will be removed. Your original files on the phone are not touched.\n\nSave copies first if you no longer have the originals.`
                : 'Repair the library?\n\nThis deletes the app’s storage and starts a clean one. Your original files on the phone are not touched.'
            if (!confirm(msg)) return
            out.querySelector('.st-health-btns')?.replaceChildren(h('span', { class: 'st-sub' }, 'Repairing…'))
            let r
            try { r = await db.repair() }
            catch (e) { r = { ok: false, steps: [{ label: 'Delete the old library', ok: false, error: db.describe(e) }] } }
            try { localStorage.removeItem('readers-delight-last-error') } catch {}
            coverURLs.clear()
            await db.persist()
            await renderLibrary()
            show(r.ok ? 'Repaired — the library is working. You can add your books again.' : 'Repair did not fix it', r,
                r.ok ? null : h('p', { class: 'st-note' }, 'Please send a screenshot of this screen so the cause can be found.'))
        } }, 'Repair library'))
    out.append(
        h('div', { class: 'st-health-head' }, 'Library health'),
        lastErr ? h('p', { class: 'st-note' }, `Last problem: ${lastErr}`) : null,
        buttons(),
        h('p', { class: 'st-sub', style: 'margin-top:10px' }, `App version ${APP_VERSION}`))
    return out
}

/* ---------------- storage screen ---------------- */
async function openStorage() {
    const dlg = $('#storage-dlg')
    const est = await db.usage()
    let persisted = false
    try { persisted = await navigator.storage?.persisted?.() } catch {}
    let list = []
    try { list = (await db.getBooks()).sort((a, b) => (b.size || 0) - (a.size || 0)) }
    catch (e) { try { localStorage.setItem('readers-delight-last-error', `${new Date().toLocaleString()} · ${db.describe(e)}`) } catch {} }
    const total = list.reduce((n, b) => n + (b.size || 0), 0)
    const free = est?.quota ? Math.max(0, est.quota - est.usage) : null
    const finished = list.filter(b => (b.progress ?? 0) >= .98)

    const rows = list.map(b => h('tr', {},
        h('td', {}, h('div', { class: 'st-title' }, b.title), h('div', { class: 'st-sub' }, `${b.format.toUpperCase()} · ${b.lastOpened ? `${pct(b.progress)} read` : 'not opened yet'}`)),
        h('td', { class: 'st-size' }, fmtSize(b.size)),
        h('td', { class: 'st-act' },
            h('button', { class: 'icon-btn', title: 'Save a copy to phone', 'aria-label': `Save a copy of ${b.title}`, onclick: () => saveCopy(b) }, h('svg', {}, svgUse('i-download'))),
            h('button', { class: 'icon-btn', title: 'Remove from library', 'aria-label': `Remove ${b.title}`, onclick: async () => {
                if (await removeBook(b)) { await renderLibrary(); openStorage() }
            } }, h('svg', {}, svgUse('i-trash'))))))

    dlg.replaceChildren(h('div', { class: 'st-wrap' },
        h('div', { class: 'st-head' },
            h('h2', {}, 'Storage'),
            h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => dlg.close() }, h('svg', {}, svgUse('i-x')))),
        h('table', { class: 'st-summary' }, h('tbody', {},
            h('tr', {}, h('th', {}, 'Books in the app'), h('td', {}, `${list.length} · ${fmtSize(total)}`)),
            h('tr', {}, h('th', {}, 'Space left for books'), h('td', {}, free == null ? 'Unknown' : fmtSize(free))),
            h('tr', {}, h('th', {}, 'Protected by Chrome'), h('td', {}, persisted
                ? h('span', { class: 'ok' }, 'Yes — kept even when the phone runs low on space')
                : h('span', {}, h('span', { class: 'warn' }, 'Not yet '),
                    h('button', { class: 'btn small', onclick: async () => {
                        const ok = await db.persist()
                        toast(ok ? 'Your library is now protected.' : 'Chrome declined for now. Installing the app on your home screen usually allows it.')
                        openStorage()
                    } }, 'Protect my library')))))),
        h('p', { class: 'st-note' }, 'Books here are copies kept inside Chrome. Clearing Chrome’s “site data” deletes them. Keep the originals somewhere safe, such as Google Drive or your computer.'),
        healthSection(list),
        finished.length ? h('button', { class: 'btn', onclick: async () => {
            const size = finished.reduce((n, b) => n + (b.size || 0), 0)
            if (!confirm(`Remove ${finished.length} finished ${finished.length === 1 ? 'book' : 'books'} (${fmtSize(size)})?\n\n${finished.map(b => '• ' + b.title).join('\n')}\n\nSave copies first if you no longer have the originals.`)) return
            for (const b of finished) await removeBook(b, { ask: false })
            await renderLibrary(); openStorage()
            toast(`Freed ${fmtSize(size)}.`)
        } }, h('svg', {}, svgUse('i-trash')), h('span', {}, `Remove ${finished.length} finished ${finished.length === 1 ? 'book' : 'books'} · ${fmtSize(finished.reduce((n, b) => n + (b.size || 0), 0))}`)) : null,
        list.length ? h('table', { class: 'st-list' },
            h('thead', {}, h('tr', {}, h('th', {}, 'Book (largest first)'), h('th', { class: 'st-size' }, 'Size'), h('th', {}, ''))),
            h('tbody', {}, rows)) : h('p', { class: 'st-note' }, 'No books yet.')))
    if (!dlg.open) dlg.showModal()
}
const svgUse = id => { const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', `#${id}`); return u }

/* ---------------- reader ---------------- */
let current = null   // { book, engine, marks, ... }

async function openBook(id) {
    const book = await db.getBook(id)
    const file = await db.getFile(id)
    if (!book || !file) { toast('That book is missing from this device. Please add it again.'); return }
    closePanel(); $('#settings').hidden = true
    $('#library').hidden = true
    $('#reader').hidden = false
    $('#reader').classList.remove('chrome-hidden')
    $('#book-title').textContent = book.title
    $('#chapter-title').textContent = ''
    $('#progress-label').textContent = ''
    $('#loading').hidden = false
    const stage = h('div', { id: 'stage' })
    $('#stage').replaceWith(stage)
    if (history.state?.book !== id) history.pushState({ book: id }, '', `#book/${id}`)

    let engine
    try {
        engine = await loadEngine(file, book.format, stage)
    } catch (e) {
        console.error(e)
        $('#loading').hidden = true
        toast(`Sorry — this book could not be opened. ${e.message || ''}`)
        return
    }
    current = { book, engine, location: null, marks: [] }
    $('#reader').classList.toggle('kind-page', engine.type === 'page')
    $('#reader').classList.toggle('kind-reflow', engine.type === 'reflow')

    const r = engine.reader
    r.addEventListener('relocate', e => onRelocate(e.detail))
    r.addEventListener('tap-middle', () => toggleChrome())
    r.addEventListener('key', e => onKey(e.detail))

    const resumeFrom = book.location
    if (engine.type === 'page') {
        r.mode = prefs.pageMode
        r.page = resumeFrom?.page ?? 0
        r.layout()
    } else {
        r.setMode(prefs.flowMode)
        r.applyStyle({ theme: prefs.theme, fontSize: prefs.fontSize, lineHeight: prefs.lineHeight, font: prefs.font })
        await r.init(resumeFrom?.cfi ?? null)
    }
    $('#loading').hidden = true
    await db.updateBook(id, { lastOpened: Date.now() })
    current.marks = await db.getBookmarks(id)
    await buildTOC()
    if (current.lastDetail) onRelocate(current.lastDetail)
    renderMarks()
    syncSettingsUI()
    $('#search-input').value = ''
    $('#results').replaceChildren()
    $('#search-status').textContent = ''

    if (resumeFrom && (book.progress ?? 0) > 0.002) {
        toast(`Welcome back — picking up where you stopped${book.where ? ` (${book.where})` : ''}.`,
            { label: 'Start over', fn: () => goStart() }, 6000)
    }
}

function goStart() {
    const { engine } = current
    if (engine.type === 'page') engine.reader.goTo(0)
    else engine.reader.view.goToTextStart()
}

const saveLocation = debounce(async (loc, progress, where) => {
    if (!current) return
    await db.updateBook(current.book.id, { location: loc, progress, where })
}, 600)

function onRelocate(d) {
    if (!current) return
    current.lastDetail = d
    const { engine } = current
    let loc, label, where
    if (engine.type === 'page') {
        loc = { page: d.page }
        where = `page ${d.page + 1} of ${d.count}`
        label = `Page ${d.page + 1} of ${d.count} · ${pct(d.fraction)}`
        current.chapterHref = null
        $('#chapter-title').textContent = chapterForPage(d.page) ?? ''
    } else {
        loc = { cfi: d.cfi }
        where = d.chapter ? d.chapter : ''
        label = `${d.page ? `Location ${d.page} of ${d.count} · ` : ''}${pct(d.fraction)}`
        current.chapterHref = d.tocHref
        const parent = tocParents.get(String(d.tocHref))
        where = parent && d.chapter ? `${parent} · ${d.chapter}` : (d.chapter || '')
        $('#chapter-title').textContent = where
    }
    current.location = loc
    current.fraction = d.fraction
    current.where = where
    $('#progress-label').textContent = label
    if (!current.dragging) $('#progress').value = Math.round(d.fraction * 1000)
    highlightTOC()
    updateMarkButton()
    saveLocation(loc, d.fraction, where)
}

/* ---- contents ---- */
let tocFlat = []   // for page books: [{label, page}]
let tocParents = new Map()   // href -> top-level chapter label
async function buildTOC() {
    const nav = $('#toc')
    const { engine } = current
    let toc = engine.type === 'page' ? await engine.source.toc() : engine.reader.toc
    tocFlat = []
    tocParents = new Map()
    const note = (items, parent) => items?.forEach(it => {
        if (parent && it.href != null) tocParents.set(String(it.href), parent.label)
        note(it.subitems, parent ?? it)
    })
    note(toc)
    const walk = (items, depth = 0) => h('ol', {}, items.map(it => {
        const a = h('a', { href: '#', dataset: { href: String(it.href ?? '') } }, it.label || '(untitled)')
        a.addEventListener('click', e => {
            e.preventDefault()
            if (it.href == null || it.href === '') return
            if (engine.type === 'page') engine.reader.goTo(Number(it.href))
            else engine.reader.goTo(it.href)
            if (matchMedia('(max-width: 900px)').matches) closePanel()
        })
        if (engine.type === 'page' && it.href != null) tocFlat.push({ label: it.label, page: Number(it.href) })
        return h('li', {}, a, it.subitems?.length ? walk(it.subitems, depth + 1) : null)
    }))
    const parts = []
    if (toc?.length) parts.push(walk(toc))
    else parts.push(h('p', { class: 'toc-empty' }, engine.type === 'page' && engine.source.kind === 'cbz'
        ? 'Comics have no contents list. Use “Go to page” below.'
        : 'This book has no built-in table of contents.'))
    if (engine.type === 'page') {
        const input = h('input', { type: 'number', min: 1, max: engine.source.count, placeholder: `Go to page (1–${engine.source.count})`, 'aria-label': 'Go to page' })
        const go = () => { const n = parseInt(input.value); if (n) { engine.reader.goTo(n - 1); closePanel() } }
        input.addEventListener('keydown', e => { if (e.key === 'Enter') go() })
        parts.push(h('div', { class: 'toc-jump' }, input, h('button', { class: 'btn', onclick: go }, 'Go')))
    }
    tocFlat.sort((a, b) => a.page - b.page)
    nav.replaceChildren(...parts)
    highlightTOC()
}
function chapterForPage(page) {
    let found = null
    for (const t of tocFlat) { if (t.page <= page) found = t; else break }
    return found?.label
}
function highlightTOC() {
    if (!current) return
    const links = $$('#toc a')
    links.forEach(a => a.classList.remove('current'))
    let target
    if (current.engine.type === 'page') {
        let best = null
        for (const a of links) {
            const p = Number(a.dataset.href)
            if (a.dataset.href !== '' && p <= current.engine.reader.page && (!best || p >= Number(best.dataset.href))) best = a
        }
        target = best
    } else if (current.chapterHref) {
        target = links.find(a => a.dataset.href === current.chapterHref)
    }
    target?.classList.add('current')
    if (target && $('#panel').classList.contains('open') && currentTab === 'toc' && !current.tocScrolled) {
        target.scrollIntoView({ block: 'center' }); current.tocScrolled = true
    }
}

/* ---- bookmarks ---- */
const sameSpot = (a, b) => a && b && (a.page != null ? a.page === b.page : a.cfi === b.cfi)
function updateMarkButton() {
    const on = current?.marks.some(m => sameSpot(m.location, current.location))
    const btn = $('#mark-btn')
    btn.classList.toggle('on', !!on)
    btn.querySelector('use').setAttribute('href', on ? '#i-mark-on' : '#i-mark')
    btn.title = on ? 'Remove this bookmark (B)' : 'Bookmark this page (B)'
}
async function toggleBookmark() {
    if (!current?.location) return
    const existing = current.marks.find(m => sameSpot(m.location, current.location))
    if (existing) {
        await db.deleteBookmark(existing.id)
        toast('Bookmark removed')
    } else {
        const { engine } = current
        const label = engine.type === 'page'
            ? `Page ${engine.reader.page + 1}${chapterForPage(engine.reader.page) ? ` — ${chapterForPage(engine.reader.page)}` : ''}`
            : (current.where || 'Bookmark')
        await db.addBookmark({ bookId: current.book.id, location: current.location, fraction: current.fraction, label, created: Date.now() })
        toast('Page bookmarked')
    }
    current.marks = await db.getBookmarks(current.book.id)
    renderMarks()
    updateMarkButton()
}
function renderMarks() {
    const list = $('#marks')
    const marks = [...current.marks].sort((a, b) => (a.fraction ?? 0) - (b.fraction ?? 0))
    if (!marks.length) {
        list.replaceChildren(h('li', { class: 'empty-note' },
            'No bookmarks yet. Tap the ribbon at the top while reading to mark a page. Reader’s Delight always remembers where you stopped, even without a bookmark.'))
        return
    }
    const dateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    list.replaceChildren(...marks.map(m => h('li', {
        onclick: () => { goToLocation(m.location); if (matchMedia('(max-width: 900px)').matches) closePanel() },
    },
        h('div', { class: 'mark-main' },
            h('div', { class: 'mark-label' }, m.label),
            h('div', { class: 'mark-sub' }, `${pct(m.fraction)} · ${dateFmt.format(m.created)}`)),
        h('button', { class: 'icon-btn', title: 'Delete bookmark', 'aria-label': 'Delete bookmark', onclick: async e => {
            e.stopPropagation()
            await db.deleteBookmark(m.id)
            current.marks = await db.getBookmarks(current.book.id)
            renderMarks(); updateMarkButton()
        } }, h('svg', {}, svgUse('i-trash'))),
    )))
}
function goToLocation(loc) {
    const { engine } = current
    if (loc.page != null) engine.reader.goTo(loc.page)
    else engine.reader.goTo(loc.cfi)
}

/* ---- search ---- */
let searchRun = 0
async function runSearch(query) {
    const run = ++searchRun
    const { engine } = current
    const status = $('#search-status'), list = $('#results')
    list.replaceChildren()
    if (engine.type === 'reflow') engine.reader.clearSearch()
    query = query.trim()
    if (query.length < 2) { status.textContent = 'Type at least two letters.'; return }
    const searcher = engine.type === 'page' ? engine.source.search : engine.reader.search.bind(engine.reader)
    if (!searcher) { status.textContent = 'This book is made of pictures, so it has no words to search.'; return }
    let total = 0
    status.textContent = 'Searching…'
    const iter = engine.type === 'page' ? engine.source.search(query) : engine.reader.search(query)
    for await (const r of iter) {
        if (run !== searchRun) return
        if (r.progress != null) status.textContent = `Searching… ${pct(r.progress)}${total ? ` · ${total} found` : ''}`
        for (const f of r.found) {
            total++
            const where = f.page != null ? `Page ${f.page + 1}${chapterForPage(f.page) ? ` · ${chapterForPage(f.page)}` : ''}` : (f.chapter || '')
            const ex = f.excerpt || {}
            list.append(h('li', { onclick: () => {
                if (f.page != null) engine.reader.goTo(f.page, { highlight: query })
                else engine.reader.goTo(f.cfi)
                if (matchMedia('(max-width: 900px)').matches) closePanel()
            } },
                where ? h('div', { class: 'res-where' }, where) : null,
                h('div', { class: 'res-text' }, '…', ex.pre ?? '', h('mark', {}, ex.match ?? query), ex.post ?? '', '…')))
        }
    }
    if (run !== searchRun) return
    status.textContent = total ? `${total} ${total === 1 ? 'match' : 'matches'} for “${query}”` : `No matches for “${query}”.`
}

/* ---- panel / chrome ---- */
let currentTab = 'toc'
function openPanel(tab) {
    currentTab = tab
    $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab))
    $$('.tab-body').forEach(b => b.classList.toggle('active', b.dataset.body === tab))
    $('#panel').classList.add('open')
    $('#reader').classList.add('panel-open')
    $('#panel').setAttribute('aria-hidden', 'false')
    $('#scrim').hidden = false
    $('#settings').hidden = true
    if (current) current.tocScrolled = false
    if (tab === 'search') setTimeout(() => $('#search-input').focus(), 250)
    if (tab === 'toc') highlightTOC()
}
function closePanel() {
    $('#panel').classList.remove('open')
    $('#reader').classList.remove('panel-open')
    $('#panel').setAttribute('aria-hidden', 'true')
    $('#scrim').hidden = true
}
function toggleChrome(force) {
    const r = $('#reader')
    const hide = force ?? !r.classList.contains('chrome-hidden')
    r.classList.toggle('chrome-hidden', hide)
    if (hide) $('#settings').hidden = true
}

/* ---- settings ---- */
function syncSettingsUI() {
    if (!current) return
    const { engine } = current
    const mode = engine.type === 'page' ? engine.reader.mode : engine.reader.mode
    $$('#mode-seg button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode))
    $$('#theme-swatches button').forEach(b => b.classList.toggle('active', b.dataset.theme === prefs.theme))
    $$('#font-seg button').forEach(b => b.classList.toggle('active', b.dataset.face === prefs.font))
    $$('#spacing-seg button').forEach(b => b.classList.toggle('active', +b.dataset.spacing === prefs.lineHeight))
    $('#font-out').textContent = `${prefs.fontSize}%`
    if (engine.type === 'page') $('#zoom-out').textContent = `${Math.round(engine.reader.zoom * 100)}%`
}

/* ---- keyboard ---- */
function onKey(e) {
    if (!current || $('#reader').hidden) return
    const t = e.target
    if (t?.closest?.('input, textarea, [contenteditable]')) {
        if (e.key === 'Escape') t.blur()
        return
    }
    const r = current.engine.reader
    const k = e.key
    if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'f') { e.preventDefault(); openPanel('search'); return }
    if (e.ctrlKey || e.metaKey || e.altKey) return
    if (k === 'ArrowRight' || k === 'PageDown' || (k === ' ' && !e.shiftKey && current.engine.type === 'reflow' && r.mode === 'flip')) { e.preventDefault(); r.next() }
    else if (k === 'ArrowLeft' || k === 'PageUp' || (k === ' ' && e.shiftKey && r.mode === 'flip')) { e.preventDefault(); r.prev() }
    else if (k === 'Escape') { closePanel(); $('#settings').hidden = true }
    else if (k === 'b' || k === 'B') toggleBookmark()
    else if (k === 't' || k === 'T') openPanel('toc')
    else if (k === 'Home') goStart()
}

/* ---- leaving the reader ---- */
function closeReader() {
    if (!current) return
    const { engine, book, location, fraction, where } = current
    if (location) db.updateBook(book.id, { location, progress: fraction, where })
    engine.reader.destroy()
    current = null
    $('#reader').hidden = true
    $('#library').hidden = false
    renderLibrary()
}

/* ---------------- toast ---------------- */
let toastTimer
function toast(msg, action, ms = 3500) {
    const el = $('#toast')
    const host = $('#reader').hidden ? document.body : $('#reader')
    if (el.parentElement !== host) host.append(el)
    el.style.position = $('#reader').hidden ? 'fixed' : 'absolute'
    el.replaceChildren(h('span', {}, msg),
        action ? h('button', { onclick: () => { action.fn(); hideToast() } }, action.label) : null)
    el.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(hideToast, ms)
}
function hideToast() { $('#toast').hidden = true }

/* ---------------- wiring ---------------- */
function wire() {
    const input = $('#file-input')
    // Phone file pickers grey out formats they don't recognise (MOBI, AZW3, FB2, CBZ),
    // so on phones and tablets show every file and let the app work out the format.
    if (!matchMedia('(pointer: coarse)').matches) input.accept = ACCEPT
    const pick = () => input.click()
    $('#add-btn').onclick = pick
    $$('[data-action="add"]').forEach(b => b.onclick = pick)
    input.onchange = async () => {
        const files = [...input.files]
        input.value = ''
        if (!files.length) return
        const added = await addFiles(files)
        if (files.length === 1 && added[0]) openBook(added[0].id)
    }
    $('#lib-filter').oninput = debounce(renderLibrary, 150)
    $('#storage-btn').onclick = openStorage
    $('#storage-dlg').addEventListener('click', e => { if (e.target === $('#storage-dlg')) $('#storage-dlg').close() })

    // drag and drop anywhere on the library
    let dragDepth = 0
    addEventListener('dragenter', e => { if ($('#library').hidden || !e.dataTransfer?.types.includes('Files')) return; dragDepth++; $('#drop-overlay').hidden = false })
    addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop-overlay').hidden = true } })
    addEventListener('dragover', e => e.preventDefault())
    addEventListener('drop', async e => {
        e.preventDefault(); dragDepth = 0; $('#drop-overlay').hidden = true
        if ($('#library').hidden) return
        const files = [...(e.dataTransfer?.files ?? [])]
        if (files.length) {
            const added = await addFiles(files)
            if (files.length === 1 && added[0]) openBook(added[0].id)
        }
    })

    // reader bar
    $('#back-btn').onclick = () => history.state?.book ? history.back() : closeReader()
    $('#toc-btn').onclick = () => openPanel('toc')
    $('#search-btn').onclick = () => openPanel('search')
    $('#mark-btn').onclick = toggleBookmark
    $('#settings-btn').onclick = e => { e.stopPropagation(); $('#settings').hidden = !$('#settings').hidden; syncSettingsUI() }
    $('#prev-btn').onclick = () => current?.engine.reader.prev()
    $('#next-btn').onclick = () => current?.engine.reader.next()
    $('#panel-close').onclick = closePanel
    $('#scrim').onclick = closePanel
    $$('.tab').forEach(t => t.onclick = () => openPanel(t.dataset.tab))
    $('#search-form').onsubmit = e => { e.preventDefault(); runSearch($('#search-input').value) }
    document.addEventListener('click', e => {
        if (!$('#settings').hidden && !e.target.closest('#settings, #settings-btn')) $('#settings').hidden = true
    })

    // progress slider
    const slider = $('#progress')
    slider.addEventListener('pointerdown', () => current && (current.dragging = true))
    slider.addEventListener('input', () => {
        if (!current) return
        const f = slider.value / 1000
        const { engine } = current
        if (engine.type === 'page') $('#progress-label').textContent = `Page ${Math.round(f * (engine.source.count - 1)) + 1} of ${engine.source.count}`
        else $('#progress-label').textContent = pct(f)
    })
    slider.addEventListener('change', () => {
        if (!current) return
        const f = slider.value / 1000
        const { engine } = current
        current.dragging = false
        if (engine.type === 'page') engine.reader.goTo(Math.round(f * (engine.source.count - 1)))
        else engine.reader.goToFraction(f)
    })

    // settings
    $$('#mode-seg button').forEach(b => b.onclick = () => {
        const { engine } = current
        const mode = b.dataset.mode
        if (engine.type === 'page') { prefs.pageMode = mode; engine.reader.setMode(mode) }
        else { prefs.flowMode = mode; engine.reader.setMode(mode) }
        savePrefs(); syncSettingsUI()
    })
    $$('#theme-swatches button').forEach(b => b.onclick = () => {
        prefs.theme = b.dataset.theme; savePrefs(); setTheme(prefs.theme)
        if (current?.engine.type === 'reflow') current.engine.reader.applyStyle({ theme: prefs.theme })
        syncSettingsUI()
    })
    $$('[data-font]').forEach(b => b.onclick = () => {
        prefs.fontSize = Math.max(70, Math.min(200, prefs.fontSize + 10 * +b.dataset.font))
        savePrefs(); current?.engine.reader.applyStyle?.({ fontSize: prefs.fontSize }); syncSettingsUI()
    })
    $$('#font-seg button').forEach(b => b.onclick = () => {
        prefs.font = b.dataset.face; savePrefs(); current?.engine.reader.applyStyle?.({ font: prefs.font }); syncSettingsUI()
    })
    $$('#spacing-seg button').forEach(b => b.onclick = () => {
        prefs.lineHeight = +b.dataset.spacing; savePrefs(); current?.engine.reader.applyStyle?.({ lineHeight: prefs.lineHeight }); syncSettingsUI()
    })
    $$('[data-zoom]').forEach(b => b.onclick = () => {
        const r = current?.engine.reader
        if (!r?.setZoom) return
        r.setZoom(Math.round((r.zoom + .25 * +b.dataset.zoom) * 100) / 100); syncSettingsUI()
    })

    document.addEventListener('keydown', onKey)
    addEventListener('popstate', e => {
        if (e.state?.book) { if (!current || current.book.id !== e.state.book) openBook(e.state.book) }
        else if (current) closeReader()
    })
    addEventListener('pagehide', () => {
        if (current?.location) db.updateBook(current.book.id, { location: current.location, progress: current.fraction, where: current.where })
    })
}

wire()
try { await renderLibrary() }
catch (e) {
    console.error(e)
    $('#empty').hidden = false
    toast(`Your library could not be opened (${db.describe(e)}).`, { label: 'Repair library', fn: openStorage }, 20000)
}
// reopen a book straight from a #book/<id> link (e.g. after a refresh)
const m = location.hash.match(/^#book\/([0-9a-f]+)$/)
if (m) { history.replaceState({ book: m[1] }, '', location.hash); openBook(m[1]) }

if ('serviceWorker' in navigator && location.protocol === 'https:')
    navigator.serviceWorker.register('sw.js').catch(() => {})
