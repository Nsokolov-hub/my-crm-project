/// <reference lib="webworker" />

import { handleWorkerMessages, removeVersionCaches } from '../workerLifecycle';

declare const self: ServiceWorkerGlobalScope;

// The emergency worker waits for the previous clients to finish and has no fetch handler.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const cacheNames = await caches.keys().catch(() => []);
      await removeVersionCaches(cacheNames).catch(() => undefined);
      await self.registration.unregister();
    })(),
  );
});

handleWorkerMessages(self, true);
