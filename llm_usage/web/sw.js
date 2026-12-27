'use strict';
// Notifications and an offline copy of the page. Answers only page loads (network
// first, last copy when offline) and content-hashed / versioned assets.
// Data requests are never intercepted here: the React API client stores only
// allowlisted read-only statistics GET responses in its own Cache Storage.
const CACHE = 'llm-usage-v2';
const MAX_CACHED_ASSETS = 32;
const VERSIONED = /^[0-9a-f]{12}$/;
const HASHED_ASSET = /-[A-Za-z0-9_-]{8}\.(?:js|css|woff2?)$/;

self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) =>
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('llm-usage-v') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  )
);

async function cached(key) {
  try {
    const cache = await caches.open(CACHE);
    return await cache.match(key);
  } catch {
    return undefined;
  }
}

async function save(key, copy) {
  const cache = await caches.open(CACHE);
  await cache.put(key, copy);
  if (key === '/') return;
  const keys = (await cache.keys()).filter((k) => new URL(k.url).pathname.startsWith('/assets/'));
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_CACHED_ASSETS))) {
    await cache.delete(stale);
  }
}

async function load(request, url) {
  const navigation = request.mode === 'navigate';
  if (!navigation) {
    const hit = await cached(request);
    if (hit) return { response: hit };
  }
  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    const copy = navigation && await cached('/');
    if (copy) return { response: copy };
    throw error;
  }
  const key = navigation ? '/' : request;
  const write = response.ok && (!navigation || url.pathname === '/') ? save(key, response.clone()) : undefined;
  return { response, write };
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  const asset = url.pathname.startsWith('/assets/') &&
    (HASHED_ASSET.test(url.pathname) || VERSIONED.test(url.searchParams.get('v') || ''));
  if (request.mode !== 'navigate' && !asset) return;

  // Clone before handing the response to the page. A failed or slow cache write
  // must never delay the network response or replace it with an older build.
  const result = load(request, url);
  event.respondWith(result.then(({ response }) => response));
  event.waitUntil(result.then(({ write }) => write).catch(() => {}));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const url = new URL('/', self.location.origin).href;
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const dashboard = windows.find(
        (client) => new URL(client.url).origin === self.location.origin && new URL(client.url).pathname === '/'
      );
      if (dashboard) await dashboard.focus();
      else await self.clients.openWindow(url);
    })()
  );
});
