// Offline support: the app keeps working without internet once visited.
const VERSION = 'readers-delight-v3'
const CORE = [
  './', 'index.html', 'css/app.css', 'css/textlayer.css',
  'js/app.js', 'js/db.js', 'js/formats.js', 'js/page-reader.js', 'js/reflow-reader.js',
  'lib/mammoth/mammoth.browser.min.js', 'lib/pdfjs/pdf.min.js', 'lib/pdfjs/pdf.worker.min.js',
  'lib/foliate/view.js', 'lib/foliate/paginator.js', 'lib/foliate/epub.js', 'lib/foliate/epubcfi.js',
  'lib/foliate/progress.js', 'lib/foliate/overlayer.js', 'lib/foliate/text-walker.js', 'lib/foliate/search.js',
  'lib/foliate/mobi.js', 'lib/foliate/fb2.js', 'lib/foliate/vendor/zip.js', 'lib/foliate/vendor/fflate.js',
  'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png',
]
self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(CORE)).then(() => self.skipWaiting()))
})
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()))
})
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url)
  if (e.request.method !== 'GET' || url.origin !== location.origin) return
  const isPage = e.request.mode === 'navigate'
  if (isPage || /\/(js|css)\//.test(url.pathname)) {
    // network first, so updates arrive; fall back to the cache when offline
    e.respondWith(fetch(e.request).then(res => {
      const copy = res.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)); return res
    }).catch(() => caches.match(e.request).then(r => r || caches.match('index.html'))))
  } else {
    // libraries, fonts, icons: cache first
    e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)) }
      return res
    })))
  }
})
