// Service worker: keeps the page, the runtime and the world in a cache named
// after the build, so the app starts with no network. A new build has a new
// CACHE name: its files are fetched on install, and the old cache is dropped
// when the new worker takes over (on the next start of the app). Only caches of
// this app are dropped: other pages of the same site have their own.
// wasm-pages-repl, db934b073729 and 'icon.svg','index.html','manifest.webmanifest','miser.js','miser.wasm','repl.mir.gz','worker.js' are filled in by the build. Every URL is
// relative, so the app works under any path of a static host.
const PREFIX = 'wasm-pages-repl-';
const CACHE = PREFIX + 'db934b073729';
const FILES = ['./', 'icon.svg','index.html','manifest.webmanifest','miser.js','miser.wasm','repl.mir.gz','worker.js'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(names.filter((name) => name.startsWith(PREFIX) && name !== CACHE).map((name) => caches.delete(name))))
      .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(caches.open(CACHE).then((cache) => cache.match(event.request, { ignoreSearch: true })).then((hit) => hit || fetch(event.request)));
});
