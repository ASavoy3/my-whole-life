/* Our planner: keeps a copy of the app on the phone so it opens without signal, and shows phone notifications.
   Your planner data itself is saved on the phone by Firebase and syncs when you're back online. */
const V = 'op-v2';
const FB = 'https://www.gstatic.com/firebasejs/10.12.2/';
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(V);
    await Promise.all(SHELL.map(u => c.add(new Request(u, { cache: 'reload' })).catch(() => {})));
    await Promise.all([FB + 'firebase-app.js', FB + 'firebase-firestore.js'].map(u => c.add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== V) await caches.delete(k);
  await self.clients.claim();
})()));

const fromCache = async req => req.mode === 'navigate' ? ((await caches.match('index.html')) || caches.match(req, { ignoreSearch: true })) : caches.match(req);
const keep = async (req, res) => { if (res && (res.ok || res.type === 'opaque')) { const c = await caches.open(V); await c.put(req, res.clone()); } return res; };

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET') return;
  /* the app page: get the newest when online (waiting up to 4 seconds), otherwise use the saved copy */
  if (req.mode === 'navigate' || (url.origin === location.origin && /\/(index\.html)?$/.test(url.pathname))) {
    e.respondWith((async () => {
      const net = fetch(req).then(r => keep(req.mode === 'navigate' ? new Request('index.html') : req, r));
      const slow = new Promise(r => setTimeout(r, 4000));
      try { const r = await Promise.race([net, slow]); if (r) return r; } catch (_) {}
      const c = await fromCache(req); if (c) { net.catch(() => {}); return c; }
      return net;
    })());
    return;
  }
  /* Firebase's code never changes for a given version, so the saved copy is always right */
  if (url.href.startsWith(FB)) { e.respondWith(caches.match(req).then(c => c || fetch(req).then(r => keep(req, r)))); return; }
  /* fonts and our own icons: use the saved copy, refresh it in the background */
  if (url.origin === location.origin || url.host === 'fonts.googleapis.com' || url.host === 'fonts.gstatic.com') {
    e.respondWith((async () => {
      const c = await caches.match(req), net = fetch(req).then(r => keep(req, r)).catch(() => c);
      return c || net;
    })());
  }
  /* everything else (the live database connection) goes straight to the internet */
});

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { title: 'Our planner', body: e.data ? e.data.text() : '' }; }
  const title = d.title || 'Our planner';
  e.waitUntil(self.registration.showNotification(title, {
    body: d.body || '',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    data: { url: d.url || './' }
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if (c.url.startsWith(self.registration.scope)) {
        try { await c.focus(); } catch (_) {}
        try { await c.navigate(url); } catch (_) {}
        return;
      }
    }
    return self.clients.openWindow(url);
  })());
});
