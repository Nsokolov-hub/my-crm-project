/// <reference lib="webworker" />

import { PrecacheController } from 'workbox-precaching';
import type { PrecacheEntry } from 'workbox-precaching';
import { BUILD_ID } from './pwa/buildInfo';
import { handlePushEvents } from './pwa/pushEvents';
import { handleWorkerMessages, removeVersionCaches, scopedWindows } from './pwa/workerLifecycle';
import { isSpaPath, VERSION_CACHE_PREFIX, versionedAsset } from './pwa/workerPolicy';

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: PrecacheEntry[] };

const cacheName = `${VERSION_CACHE_PREFIX}${BUILD_ID}`;
const precache = new PrecacheController({
  cacheName,
  plugins: [
    {
      async requestWillFetch({ request }) {
        return new Request(request, { credentials: 'omit', redirect: 'error' });
      },
      async cacheWillUpdate({ response }) {
        return response.status === 200 ? response : null;
      },
    },
  ],
});
precache.addToCacheList(self.__WB_MANIFEST);

self.addEventListener('install', (event) => {
  event.waitUntil(
    precache.install(event).catch(async (error: unknown) => {
      await caches.delete(cacheName).catch(() => undefined);
      throw error;
    }),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const cacheNames = await caches.keys().catch((): string[] => []);
      const releaseIndex = cacheNames.indexOf(cacheName);
      if (releaseIndex > 0 && (await scopedWindows(self)).length === 0) {
        // During natural activation with no clients, only generations created before this one
        // can be obsolete. On forced activation old pages may still need their lazy assets.
        await removeVersionCaches(cacheNames.slice(0, releaseIndex)).catch(() => undefined);
      }
      await self.clients.claim();
    })(),
  );
});

async function servePrecached(request: Request, cacheKey?: string) {
  try {
    if (cacheKey) {
      const cached = await caches.match(cacheKey, { cacheName });
      if (cached) return cached;
    } else {
      // An old page may still run after a coordinated controller change. Only content-hashed
      // assets can be recovered from older generations, never their shell or user responses.
      const cacheNames = await caches.keys();
      for (const previous of cacheNames) {
        if (previous === cacheName || !previous.startsWith(VERSION_CACHE_PREFIX)) continue;
        const cached = await caches.match(request, { cacheName: previous });
        if (cached) return cached;
      }
    }
  } catch {
    // Cache Storage can be unavailable or emptied while the application is in use.
  }

  return fetch(request);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  const cacheKey = precache.getCacheKeyForURL(
    request.mode === 'navigate' && isSpaPath(url.pathname) ? '/index.html' : url.href,
  );
  if (cacheKey || (!url.search && versionedAsset.test(url.pathname))) {
    event.respondWith(servePrecached(request, cacheKey));
  }
});

handleWorkerMessages(self);
handlePushEvents(self);
