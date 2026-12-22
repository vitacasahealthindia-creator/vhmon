// Minimal service worker: makes the app installable and caches the shell.
// Live video, signaling and API calls always go to the network.
const CACHE = 'vhmon-v37';
const SHELL = ['/', '/index.html', '/app.js', '/style.css', '/icon.svg', '/manifest.webmanifest', '/vendor/supabase.js'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api') || url.pathname.startsWith('/ws')) return;
  // Network first so updates show up; cache as offline fallback. Camera pages (/<handle>/<slug>) are the app shell.
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok && e.request.mode !== 'navigate') { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request.mode === 'navigate' ? '/index.html' : e.request)));
});

// Alerts from vhmon's on-device watching (noise, movement, help button…).
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch { d = { title: 'vhmon', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'vhmon alert', {
    body: d.body || '', tag: d.tag || 'vhmon', renotify: true, requireInteraction: true,
    icon: '/icon.svg', badge: '/icon.svg', vibrate: [300, 100, 300, 100, 300],
    data: { url: d.url || '/' },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
    const w = wins.find((c) => c.url === url) || wins[0];
    if (w) { w.navigate(url).catch(() => {}); return w.focus(); }
    return self.clients.openWindow(url);
  }));
});
