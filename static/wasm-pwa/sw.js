// The service worker: it answers for the application's own files (FILES) from a cache, so
// the application starts with no network. Every other request, such as the one for the
// board, it leaves to the browser: with no server it fails, and Lisp gets the condition.
//
// The build fills in BUILD_ID, a hash of the files, and APP_FILES. A new build is another
// sw.js. The browser installs it beside the one in use, with a cache of its own, and starts
// it when no page of the application is open any more; the old cache is deleted then.
const PREFIX = 'web-worker-pwa-';
const CACHE = `${PREFIX}29d2e9ef4c84`;
const FILES = ['./', 'app.mir.gz','app.toml','dom-view.js','icon-192.png','icon-512.png','index.html','js/http-fetch.js','js/js-bridge.js','js/modules.js','js/web-worker-storage.js','js/web-worker.js','manifest.webmanifest','miser-worker.js','miser-worker.wasm','wire-view.js','worker.js'];
const URLS = new Set(FILES.map((name) => new URL(name, self.location).href));

self.addEventListener('install', (event) => {
  // no-cache: ask the server whether the browser's copy is current. A file of the last
  // build must not get into this cache, and one the page just loaded is not sent again.
  event.waitUntil(caches.open(CACHE).then((cache) =>
    cache.addAll(FILES.map((name) => new Request(name, { cache: 'no-cache' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((names) => Promise.all(
    names.filter((name) => name.startsWith(PREFIX) && name !== CACHE).map((name) => caches.delete(name)))));
});

self.addEventListener('fetch', (event) => {
  const { method, url } = event.request;
  if (method !== 'GET' || !URLS.has(url.replace(/[?#].*$/, ''))) return;
  event.respondWith(caches.open(CACHE)
    .then((cache) => cache.match(event.request, { ignoreSearch: true }))
    .then((hit) => hit ?? fetch(event.request))); // the browser may have deleted the cache
});
