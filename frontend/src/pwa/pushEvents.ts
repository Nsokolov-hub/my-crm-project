/// <reference lib="webworker" />

import { scopedWindows } from './workerLifecycle';

const inbox = '/notifications';

function notificationPath(value: unknown): string {
  return typeof value === 'string' &&
    /^\/(?:chats\?chat=|requests\/|site-requests\?id=)[\w-]{1,36}$/.test(value)
    ? value
    : inbox;
}

function pushPayload(data: PushMessageData | null): Record<string, unknown> {
  try {
    const value: unknown = data?.json();
    if (value && typeof value === 'object') return value as Record<string, unknown>;
  } catch {
    // Display the general CRM notification if the provider delivered an unreadable payload.
  }
  return {};
}

export function handlePushEvents(worker: ServiceWorkerGlobalScope) {
  worker.addEventListener('push', (event) => {
    const { body, path, tag } = pushPayload(event.data);
    event.waitUntil(
      worker.registration.showNotification('Реактив CRM', {
        body: typeof body === 'string' && body ? body.slice(0, 160) : 'В CRM новое уведомление',
        icon: '/icons/icon-192.png',
        tag: typeof tag === 'string' && /^crm-[\w-]{1,36}$/.test(tag) ? tag : undefined,
        data: { path: notificationPath(path) },
      }),
    );
  });

  worker.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const target = new URL(notificationPath(event.notification.data?.path), worker.location.origin);
    event.waitUntil(
      (async () => {
        const existing = (await scopedWindows(worker)).find((client) => client.url === target.href);
        if (existing) await existing.focus();
        else await worker.clients.openWindow(target.href);
      })(),
    );
  });
}
