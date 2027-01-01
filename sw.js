// Cache names are internal. App files: newest from the network, saved copy if offline or slow. So a push to GitHub shows up on the next load.
const APP = 'telly-app', POSTERS = 'telly-posters';
const FILES = ['./', 'index.html', 'style.css', 'js/app.js', 'js/logic.js', 'js/tvmaze.js', 'js/tmdb.js', 'js/db.js', 'manifest.webmanifest',
  'fonts/archivo.woff2', 'fonts/archivo-ext.woff2', 'icons/icon-192.png', 'icons/icon-512.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(APP).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

async function appFile(req) {
  const cache = await caches.open(APP);
  const net = fetch(req, { cache: 'no-cache' }).then(r => { if (r.ok) cache.put(req, r.clone()); return r; });
  const saved = await cache.match(req, { ignoreSearch: true });
  if (!saved) return net;
  net.catch(() => {});
  return Promise.race([net, new Promise(r => setTimeout(r, 3000, saved))]).catch(() => saved);
}
async function poster(req) {
  const cache = await caches.open(POSTERS);
  const saved = await cache.match(req.url);
  if (saved) return saved;
  try {
    const r = await fetch(req.url, { mode: 'cors', credentials: 'omit' });
    if (r.ok) { cache.put(req.url, r.clone()); return r; }
  } catch { /* no CORS on the image: show it without saving it */ }
  return fetch(req);
}
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.origin === location.origin) e.respondWith(appFile(e.request));
  else if (url.hostname === 'static.tvmaze.com') e.respondWith(poster(e.request));
});
