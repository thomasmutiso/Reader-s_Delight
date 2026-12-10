// Works out what kind of file the reader picked, and turns DOCX / TXT / HTML
// into a "book" object that the reflowable engine (foliate-js) can display.

const ext = name => (name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '')

const head = async (file, n = 64) => new Uint8Array(await file.slice(0, n).arrayBuffer())
const startsWith = (bytes, str) => [...str].every((c, i) => bytes[i] === c.charCodeAt(0))

export const FORMATS = {
    pdf: 'PDF', epub: 'EPUB', mobi: 'MOBI', azw3: 'AZW3', fb2: 'FB2',
    cbz: 'Comic (CBZ)', docx: 'Word (DOCX)', txt: 'Text', html: 'HTML',
}

export const ACCEPT = [
    '.pdf', '.epub', '.mobi', '.azw3', '.azw', '.prc', '.kf8', '.fb2', '.fbz',
    '.cbz', '.docx', '.txt', '.md', '.html', '.htm', '.xhtml',
    'application/pdf', 'application/epub+zip',
].join(',')

export async function detectFormat(file) {
    const e = ext(file.name)
    const bytes = await head(file)
    if (startsWith(bytes, '%PDF') || e === 'pdf') return 'pdf'
    const isZip = startsWith(bytes, 'PK\x03\x04')
    if (e === 'cbz') return 'cbz'
    if (e === 'docx') return 'docx'
    if (e === 'epub') return 'epub'
    if (e === 'fb2' || e === 'fbz') return 'fb2'
    if (['mobi', 'azw3', 'azw', 'prc', 'kf8'].includes(e)) return e === 'mobi' || e === 'prc' ? 'mobi' : 'azw3'
    // Kindle/Mobipocket files carry "BOOKMOBI" at byte 60
    if (String.fromCharCode(...bytes.slice(60, 68)) === 'BOOKMOBI') return 'mobi'
    if (['html', 'htm', 'xhtml'].includes(e)) return 'html'
    if (e === 'txt' || e === 'md') return 'txt'
    if (isZip) {
        const text = new TextDecoder().decode(await head(file, 4096))
        if (text.includes('application/epub+zip')) return 'epub'
        if (text.includes('word/')) return 'docx'
        return 'cbz'
    }
    if (file.type.startsWith('text/')) return 'txt'
    return null
}

/* ---------- text helpers ---------- */

const escapeHTML = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

export async function decodeText(file) {
    const buf = await file.arrayBuffer()
    let text = new TextDecoder('utf-8').decode(buf)
    // lots of replacement characters means it was not UTF-8; try Windows-1252
    const bad = (text.match(/�/g) || []).length
    if (bad > 10 && bad > text.length / 1000) text = new TextDecoder('windows-1252').decode(buf)
    return text.replace(/^﻿/, '').replace(/\r\n?/g, '\n')
}

const HEADING_RE = /^(?:(?:chapter|part|book|section|prologue|epilogue|introduction|preface|appendix|unit|lesson|topic)\b[^\n]{0,80}|(?:[IVXLC]+|\d{1,3})\.?\s+[A-Z][^\n]{0,70})$/i

export function textToHTML(text) {
    const isMarkdownish = /^#{1,3}\s/m.test(text)
    let blocks = text.split(/\n\s*\n/)
    // a file with no blank lines: treat each line as a paragraph
    if (blocks.length < 3) blocks = text.split('\n')
    const out = []
    for (let block of blocks) {
        block = block.trim()
        if (!block) continue
        const md = isMarkdownish && block.match(/^(#{1,3})\s+(.+)$/)
        if (md && !block.includes('\n')) {
            const level = md[1].length
            out.push(`<h${level}>${escapeHTML(md[2])}</h${level}>`)
        } else if (!block.includes('\n') && block.length < 90 && HEADING_RE.test(block)) {
            out.push(`<h2>${escapeHTML(block)}</h2>`)
        } else {
            out.push(`<p>${escapeHTML(block).replace(/\n/g, ' ')}</p>`)
        }
    }
    return out.join('\n')
}

export async function docxToHTML(file) {
    const mammoth = globalThis.mammoth
    const { value } = await mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() }, {
        styleMap: [
            "p[style-name='Title'] => p.doc-title:fresh",
            "p[style-name='Subtitle'] => p.doc-subtitle:fresh",
        ],
    })
    return value
}

/* ---------- build a foliate "book" from one long HTML body ---------- */

const SECTION_CSS = `
    body { margin: 0; }
    img { max-width: 100%; height: auto; }
    table { border-collapse: collapse; max-width: 100%; }
    td, th { border: 1px solid rgba(128,128,128,.4); padding: .3em .5em; vertical-align: top; }
    pre { white-space: pre-wrap; }
    .doc-title { font-size: 2em; font-weight: bold; line-height: 1.2; margin: 0 0 .5em; text-align: start; }
    .doc-subtitle { font-size: 1.3em; opacity: .8; margin: 0 0 1em; }
`

export function makeHTMLBook(bodyHTML, { title, author, language = 'en' } = {}) {
    const parsed = new DOMParser().parseFromString(`<body>${bodyHTML}</body>`, 'text/html')
    const body = parsed.body
    // strip anything executable
    body.querySelectorAll('script, iframe, object, embed').forEach(el => el.remove())

    // give every heading an id so the contents list can point at it
    let n = 0
    for (const h of body.querySelectorAll('h1, h2, h3')) if (!h.id) h.id = `kh-${++n}`

    // choose the heading level to break sections on
    const count = tag => body.querySelectorAll(`:scope > ${tag}`).length
    const splitTag = count('h1') >= 2 ? 'H1' : count('h2') >= 2 ? 'H2' : null

    const chunks = [[]]
    let blocksInChunk = 0
    for (const node of [...body.childNodes]) {
        const isSplit = splitTag && node.nodeName === splitTag
        // without headings, still cut very long text into ~60-block sections
        const tooLong = !splitTag && blocksInChunk >= 60 && node.nodeType === 1
        if ((isSplit || tooLong) && chunks.at(-1).length) { chunks.push([]); blocksInChunk = 0 }
        chunks.at(-1).push(node)
        if (node.nodeType === 1) blocksInChunk++
    }

    // a short preamble (e.g. just the document title) joins the first chapter
    if (chunks.length > 1 && chunks[0].filter(n => n.nodeType === 1).length < 4
        && !chunks[0].some(n => /^H[1-3]$/.test(n.nodeName))) {
        const [pre] = chunks.splice(0, 1)
        chunks[0].unshift(...pre)
    }
    const idToSection = new Map()
    const sections = chunks.map((nodes, index) => {
        const wrap = parsed.createElement('div')
        nodes.forEach(nd => wrap.append(nd.cloneNode(true)))
        wrap.querySelectorAll('[id]').forEach(el => idToSection.set(el.id, index))
        const html = `<!DOCTYPE html><html lang="${language}"><head><meta charset="utf-8">`
            + `<title>${escapeHTML(title || '')}</title><style>${SECTION_CSS}</style></head>`
            + `<body>${wrap.innerHTML}</body></html>`
        let url
        return {
            id: index,
            size: html.length,
            linear: 'yes',
            html,
            load: () => (url ??= URL.createObjectURL(new Blob([html], { type: 'text/html' }))),
            unload: () => { if (url) URL.revokeObjectURL(url); url = null },
            createDocument: () => new DOMParser().parseFromString(html, 'text/html'),
        }
    })

    // contents: h1-h3 nested by level
    const toc = []
    const stack = []
    sections.forEach((s, index) => {
        const doc = new DOMParser().parseFromString(s.html, 'text/html')
        for (const h of doc.querySelectorAll('h1, h2, h3')) {
            const label = h.textContent.trim()
            if (!label) continue
            const level = +h.tagName[1]
            const item = { label: label.slice(0, 120), href: `${index}#${h.id}`, level, subitems: [] }
            while (stack.length && stack.at(-1).level >= level) stack.pop()
            ;(stack.at(-1)?.subitems ?? toc).push(item)
            stack.push(item)
        }
    })
    const clean = items => items.map(({ label, href, subitems }) =>
        ({ label, href, subitems: subitems.length ? clean(subitems) : null }))

    const split = href => {
        const [a, frag] = String(href).split('#')
        if (a === '' && frag) return [idToSection.get(frag) ?? 0, frag]
        return [Number(a) || 0, frag]
    }

    return {
        sections,
        dir: 'ltr',
        toc: clean(toc),
        metadata: { title, author, language },
        rendition: {},
        resolveHref(href) {
            const [index, frag] = split(href)
            return { index, anchor: doc => (frag && doc.getElementById(frag)) || 0 }
        },
        splitTOCHref: href => split(href),
        getTOCFragment: (doc, frag) => (frag && doc.getElementById(frag)) || doc.body,
        isExternal: href => /^\w+:/i.test(href),
    }
}
