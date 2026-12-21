// 马来安家手记 as an app: every page and listing comes fresh from the network; only the "no connection" page is kept on the phone.
const CACHE = 'anjia-offline-1', OFFLINE = '/explore/app/offline.html', KEEP = [OFFLINE, '/explore/app/icon-192.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(KEEP)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('anjia-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  if (e.request.mode === 'navigate') e.respondWith(fetch(e.request).catch(() => caches.match(OFFLINE)));
  else if (new URL(e.request.url).pathname === KEEP[1]) e.respondWith(fetch(e.request).catch(() => caches.match(KEEP[1])));
});
