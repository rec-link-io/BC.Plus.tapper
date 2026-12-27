const CACHE_NAME = 'myschool-v1-2-3';
const SHELL = ['/','/index.html','/css/office-nav.css','/js/office-nav.js','/css/design-system.css','/js/app.js','/js/auth.js','/js/student-accounts.js','/js/router.js','/js/firebase-config.js','/js/ads.js','/js/theme.js','/js/ai-widget.js','/js/calculator.js','/js/notifications.js','/js/edu-widget.js','/manifest.json','/icons/icon-192.png','/icons/icon-512.png','/check-result.html','/verify-result.html','/find-school.html','/partner.html','/settings.html','/manual-publish.html','/app.html','/feedback.html','/support.html','/teacher-network.html'];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SHELL).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);

  if (request.method !== 'GET' || url.pathname.includes('/.netlify/functions/') || url.hostname.includes('firebase') || url.hostname.includes('googleapis') || url.hostname.includes('gstatic')) {
    event.respondWith(fetch(request).catch(() => caches.match(request)));
    return;
  }

  // Always prefer the network for HTML/CSS/JS so a newly deployed portal is
  // not trapped behind an old cached version. If the network is unavailable,
  // fall back to the last cached copy for offline/PWA use.
  const isCodeOrDocument = request.destination === 'document' ||
    request.destination === 'script' ||
    request.destination === 'style' ||
    /\.(html?|js|css)(\?|$)/i.test(url.pathname);

  if (isCodeOrDocument) {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response && response.status === 200 && url.origin === self.location.origin) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => caches.match(request).then(cached => cached || caches.match('/index.html')))
    );
    return;
  }

  // Images/fonts/other static assets can remain cache-first for fast PWA loads.
  event.respondWith(
    caches.match(request).then(cached => {
      if (cached) return cached;
      return fetch(request).then(response => {
        if (response && response.status === 200 && url.origin === self.location.origin) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(request, clone));
        }
        return response;
      });
    })
  );
});

self.addEventListener('push', event => {
  let data = { title: 'SchoolCore', body: 'You have a new update', url: '/' };
  try { if (event.data) data = { ...data, ...event.data.json() }; } catch (_) {}
  event.waitUntil(self.registration.showNotification(data.title, { body: data.body, icon: '/icons/icon-192.png', data: { url: data.url || '/' } }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) {
      if (c.url.includes(self.location.origin) && 'focus' in c) {
        c.navigate(url);
        return c.focus();
      }
    }
    if (clients.openWindow) return clients.openWindow(url);
  }));
});
