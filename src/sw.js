// Makes the app work offline. The page itself comes from the network when there is one. The
// files it points to live in folders that never change, so a saved copy is always right.
const CACHE = 'facedrag', RELEASE = 'releases/__RELEASE__/';
const FILES = ['./', 'manifest.json', 'icon-180.png', 'icon-512.png',
  ...['style.css', 'app.js', 'engine.js', 'face.js', 'mesh.js', 'save.js'].map(name => RELEASE + name)];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(FILES.map(file => new Request(file, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', event => event.waitUntil((async () => {
  await self.clients.claim();
  // Clears out everything from earlier versions, but keeps the big face model.
  const cache = await caches.open(CACHE), keep = new Set(FILES.map(file => new URL(file, self.registration.scope).href));
  for (const request of await cache.keys()) {
    if (!keep.has(request.url) && !request.url.includes('/vendor/')) await cache.delete(request);
  }
})()));

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const saved = () => cache.match(request, { ignoreSearch: true });
    if (/\/(releases|vendor)\//.test(request.url)) {
      const copy = await saved();
      if (copy) return copy;
    }
    try {
      const response = await fetch(request, { cache: 'no-cache' });
      if (response.ok) event.waitUntil(cache.put(request, response.clone()));
      return response;
    } catch {
      return await saved() ?? Response.error();
    }
  })());
});
