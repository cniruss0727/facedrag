// Makes the app work offline. Always prefers the newest version when there is a connection.
const CACHE = 'facedrag';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'engine.js', 'face.js', 'mesh.js', 'manifest.json', 'icon-180.png', 'icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(FILES)));
  self.skipWaiting();
});
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || new URL(event.request.url).origin !== location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // The face model is big and its folder is named by version, so one download is enough.
    if (event.request.url.includes('/vendor/')) {
      const saved = await cache.match(event.request);
      if (saved) return saved;
    }
    try {
      const response = await fetch(event.request, { cache: 'no-cache' });
      if (response.ok) event.waitUntil(cache.put(event.request, response.clone()));
      return response;
    } catch {
      return await cache.match(event.request, { ignoreSearch: true }) ?? Response.error();
    }
  })());
});
