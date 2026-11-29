/// <reference lib="webworker" />

import { BUILD_ID } from './buildInfo';
import { VERSION_CACHE_PREFIX } from './workerPolicy';

export async function scopedWindows(worker: ServiceWorkerGlobalScope) {
  const windows = await worker.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return windows.filter((client) => client.url.startsWith(worker.registration.scope));
}

export async function removeVersionCaches(names: string[]) {
  await Promise.all(
    names
      .filter((name) => name.startsWith(VERSION_CACHE_PREFIX))
      .map((name) => caches.delete(name)),
  );
}

export function handleWorkerMessages(worker: ServiceWorkerGlobalScope, disabled = false) {
  worker.addEventListener('message', (event) => {
    const reply = event.ports[0];
    if (!reply) return;
    if (event.data?.type === 'CRM_BUILD_ID') {
      reply.postMessage({ buildId: BUILD_ID, disabled });
      return;
    }
    if (event.data?.type !== 'CRM_ACTIVATE_UPDATE') return;

    event.waitUntil(
      (async () => {
        // The waiting worker can see windows that cannot participate in client coordination.
        const windows = await scopedWindows(worker);
        const source = event.source;
        if (windows.length !== 1 || !source || !('id' in source) || windows[0].id !== source.id) {
          reply.postMessage({ accepted: false });
          return;
        }
        await worker.skipWaiting();
        reply.postMessage({ accepted: true });
      })().catch(() => reply.postMessage({ accepted: false })),
    );
  });
}
