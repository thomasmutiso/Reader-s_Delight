// Tiny IndexedDB wrapper. Everything stays on the reader's own device.
const DB_NAME = 'readers-delight'
const DB_VERSION = 1
let dbPromise

const open = () => dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' })
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' })
        if (!db.objectStoreNames.contains('bookmarks')) {
            const s = db.createObjectStore('bookmarks', { keyPath: 'id', autoIncrement: true })
            s.createIndex('bookId', 'bookId')
        }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
})

const tx = async (store, mode, fn) => {
    const db = await open()
    return new Promise((resolve, reject) => {
        const t = db.transaction(store, mode)
        const s = t.objectStore(store)
        let result
        const r = fn(s)
        if (r instanceof IDBRequest) r.onsuccess = () => { result = r.result }
        else result = r
        t.oncomplete = () => resolve(result)
        t.onerror = () => reject(t.error ?? new Error('Saving failed'))
        t.onabort = () => reject(t.error ?? new Error('Saving failed — storage may be full'))
    })
}

export const db = {
    getBooks: () => tx('books', 'readonly', s => s.getAll()),
    getBook: id => tx('books', 'readonly', s => s.get(id)),
    putBook: book => tx('books', 'readwrite', s => s.put(book)),
    async updateBook(id, patch) {
        const book = await this.getBook(id)
        if (!book) return
        Object.assign(book, patch)
        await this.putBook(book)
        return book
    },
    getFile: async id => (await tx('files', 'readonly', s => s.get(id)))?.blob,
    putFile: (id, blob) => tx('files', 'readwrite', s => s.put({ id, blob })),
    async deleteBook(id) {
        await tx('books', 'readwrite', s => s.delete(id))
        await tx('files', 'readwrite', s => s.delete(id))
        const marks = await this.getBookmarks(id)
        for (const m of marks) await this.deleteBookmark(m.id)
    },
    getBookmarks: bookId => tx('bookmarks', 'readonly', s => s.index('bookId').getAll(bookId)),
    addBookmark: mark => tx('bookmarks', 'readwrite', s => s.add(mark)),
    deleteBookmark: id => tx('bookmarks', 'readwrite', s => s.delete(id)),
    async persist() {
        // ask the browser not to evict the library when space runs low
        try { return await navigator.storage?.persist?.() } catch { return false }
    },
    async usage() {
        try { return await navigator.storage?.estimate?.() } catch { return null }
    },
}
