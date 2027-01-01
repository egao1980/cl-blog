const BUILD = {"name":"drawn-ui","digest":"d04a6de855b84267","files":["app.mir.gz","config/app.toml","favicon.ico","icons/icon-192.png","icons/icon-512.png","icons/maskable-512.png","index.html","js/html-canvas.js","js/http-fetch.js","js/js-bridge.js","js/late-answers.js","js/modules.js","js/rendered-ui.js","js/web-worker-storage.js","js/web-worker.js","manifest.webmanifest","miser-worker.js","miser-worker.wasm","page.js","pwa.js","style.css","worker-ui.js","worker.js"]};

// sw.js -- The service worker: it answers for the application's own files from a cache, so
// the application starts with no network. Every other request it leaves to the browser.
// app-package-backend-pwa writes BUILD, above these lines: the application's name, a digest
// of its files, and their names.
//
// A new build is another sw.js. The browser installs it beside the one in use, with a cache
// of its own, and starts it when no page of the application is open any more; the old cache
// is deleted then. So page, virtual machine and world always come from one build.
'use strict';

// Caches belong to the origin: another application there, or another copy of this one in
// another directory, must not lose its own.
const PREFIX = `${BUILD.name}:${self.registration.scope}:`;
const CACHE = PREFIX + BUILD.digest;
const URLS = ['', ...BUILD.files].map((name) =>
  new URL(`./${name.split('/').map(encodeURIComponent).join('/')}`, self.location).href);
const KEPT = new Set(URLS);

self.addEventListener('install', (event) => {
  // no-cache: ask the server whether the browser's copy is current. A file of the last
  // build must not get into this cache, and one the page just loaded is not sent again.
  // When one file cannot be had, nothing is installed.
  event.waitUntil(caches.open(CACHE).then((cache) =>
    cache.addAll(URLS.map((url) => new Request(url, { cache: 'no-cache' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((names) => Promise.all(
    names.filter((name) => name.startsWith(PREFIX) && name !== CACHE).map((name) => caches.delete(name)))));
});

self.addEventListener('fetch', (event) => {
  const url = event.request.url.replace(/[?#].*$/, '');
  if (event.request.method !== 'GET' || !KEPT.has(url)) return;
  event.respondWith(caches.open(CACHE)
    .then((cache) => cache.match(url))
    .then((hit) => hit ?? fetch(event.request))); // the browser may have deleted the cache
});
