/* Service Worker — O Chronographo PWA (v7)
 * - Network-First para data/*.json e para o App Shell (HTML/CSS/JS/ícones), garantindo
 *   que atualizações da Vercel apareçam imediatamente no desktop e no iPhone PWA,
 *   com fallback completo offline via cache.
 */

const CACHE_NAME = 'o-chronographo-v7';
const DATA_CACHE = 'o-chronographo-data-v7';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './css/styles.css?v=7',
  './js/app.js?v=7',
  './manifest.json',
  './favicon.svg?v=7',
  './assets/icon.svg',
  './assets/apple-touch-icon.png?v=7',
  './assets/icon-192.png?v=7',
  './assets/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  const validCaches = new Set([CACHE_NAME, DATA_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => !validCaches.has(key))
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

function isDataRequest(url) {
  return /\/data\/[^/]+\.json$/i.test(url.pathname);
}

async function networkFirst(request, cacheName, { fallbackToIndex = false } = {}) {
  const cache = await caches.open(cacheName);
  try {
    const networkResponse = await fetch(request, { cache: 'no-store' });
    if (networkResponse && networkResponse.ok) {
      cache.put(request, networkResponse.clone());
    }
    return networkResponse;
  } catch (error) {
    const cachedResponse = await cache.match(request);
    if (cachedResponse) {
      return cachedResponse;
    }
    if (fallbackToIndex) {
      const indexResponse = await cache.match('./index.html');
      if (indexResponse) return indexResponse;
    }
    throw error;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (isDataRequest(url)) {
    event.respondWith(networkFirst(request, DATA_CACHE));
  } else {
    event.respondWith(
      networkFirst(request, CACHE_NAME, { fallbackToIndex: request.mode === 'navigate' }).catch(
        () => new Response('Offline', { status: 503, statusText: 'Offline' })
      )
    );
  }
});
