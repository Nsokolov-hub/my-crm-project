import { createHash, webcrypto } from 'node:crypto';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PushSettings } from '../components/PushSettings';
import { api } from '../lib/api';
import { queryClient } from '../lib/queryClient';
import { handlePushEvents } from '../pwa/pushEvents';

vi.mock('../lib/api', async (original) => ({
  ...(await original<typeof import('../lib/api')>()),
  api: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  queryClient.clear();
  Reflect.deleteProperty(navigator, 'serviceWorker');
});

it('registers a browser subscription only on click and removes it when disabled', async () => {
  const serverKey = 'BAE';
  const browserSubscription = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/testing',
    options: { applicationServerKey: new Uint8Array([4, 1]).buffer },
    toJSON: () => ({ keys: { p256dh: 'public', auth: 'auth' } }),
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
  const notifications = { permission: 'default' };
  const subscribe = vi.fn(async () => {
    notifications.permission = 'granted';
    return browserSubscription;
  });
  const registration = {
    active: {},
    pushManager: { getSubscription: vi.fn().mockResolvedValue(null), subscribe },
  };
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('Notification', notifications);
  vi.stubGlobal('crypto', webcrypto);
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      ready: Promise.resolve(registration),
      getRegistration: vi.fn().mockResolvedValue(registration),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  vi.mocked(api).mockImplementation(async (_path, options) => ({
    active: options?.method === 'PUT',
    public_key: serverKey,
    subscription_fingerprint:
      options?.method === 'PUT'
        ? createHash('sha256').update(`${browserSubscription.endpoint}\npublic\nauth`).digest('hex')
        : null,
  }));
  render(<PushSettings />);

  const enable = await screen.findByRole('button', { name: 'Включить пуши' });
  expect(subscribe).not.toHaveBeenCalled();
  fireEvent.click(enable);
  expect(subscribe).toHaveBeenCalledWith({
    userVisibleOnly: true,
    applicationServerKey: new Uint8Array([4, 1]),
  });
  const disable = await screen.findByRole('button', { name: 'Выключить пуши' });
  expect(api).toHaveBeenCalledWith('/push/subscription', {
    method: 'PUT',
    body: { endpoint: browserSubscription.endpoint, keys: { p256dh: 'public', auth: 'auth' } },
  });
  fireEvent.click(disable);
  await waitFor(() => expect(browserSubscription.unsubscribe).toHaveBeenCalledOnce());
  expect(api).toHaveBeenCalledWith('/push/subscription', { method: 'DELETE' });
  expect(await screen.findByRole('button', { name: 'Включить пуши' })).toBeVisible();
});

it('repairs a renewed local endpoint and reflects permission revoked outside CRM', async () => {
  const subscription = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/new',
    options: { applicationServerKey: new Uint8Array([4, 1]).buffer },
    toJSON: () => ({ keys: { p256dh: 'public', auth: 'auth' } }),
  };
  const subscribe = vi.fn();
  const registration = {
    active: {},
    pushManager: { getSubscription: vi.fn().mockResolvedValue(subscription), subscribe },
  };
  const notifications = { permission: 'granted' };
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('Notification', notifications);
  vi.stubGlobal('crypto', webcrypto);
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      ready: Promise.resolve(registration),
      getRegistration: vi.fn().mockResolvedValue(registration),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  let fingerprint = 'obsolete-device';
  vi.mocked(api).mockImplementation(async (_path, options) => {
    if (options?.method === 'PUT') {
      fingerprint = createHash('sha256')
        .update(`${subscription.endpoint}\npublic\nauth`)
        .digest('hex');
    }
    return { active: true, public_key: 'BAE', subscription_fingerprint: fingerprint };
  });
  render(<PushSettings />);

  fireEvent.click(await screen.findByRole('button', { name: 'Восстановить пуши' }));
  expect(await screen.findByRole('button', { name: 'Выключить пуши' })).toBeVisible();
  expect(subscribe).not.toHaveBeenCalled();
  notifications.permission = 'denied';
  fireEvent.focus(window);
  expect(await screen.findByText(/Браузер заблокировал уведомления/)).toBeVisible();
});

it('displays a push, focuses an open chat, and sends invalid paths to the inbox', async () => {
  const origin = 'https://crm.example.com';
  const path = '/chats?chat=chat-id';
  const focus = vi.fn().mockResolvedValue(undefined);
  const close = vi.fn();
  const openWindow = vi.fn().mockResolvedValue(undefined);
  const showNotification = vi.fn().mockResolvedValue(undefined);
  const handlers = new Map<string, (event: unknown) => void>();
  const worker = {
    location: { origin },
    registration: { scope: origin + '/', showNotification },
    clients: { matchAll: async () => [{ url: origin + path, focus }], openWindow },
    addEventListener: (type: string, handler: (event: unknown) => void) =>
      handlers.set(type, handler),
  };
  handlePushEvents(worker as unknown as ServiceWorkerGlobalScope);
  const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
  handlers.get('push')?.({
    data: { json: () => ({ body: 'Новое сообщение в чате', path, tag: 'crm-id' }) },
    waitUntil,
  });
  await waitUntil.mock.lastCall?.[0];
  expect(showNotification).toHaveBeenCalledWith(
    'Реактив CRM',
    expect.objectContaining({ body: 'Новое сообщение в чате', data: { path } }),
  );
  handlers.get('notificationclick')?.({ notification: { close, data: { path } }, waitUntil });
  await waitUntil.mock.lastCall?.[0];
  expect(close).toHaveBeenCalledOnce();
  expect(focus).toHaveBeenCalledOnce();
  expect(openWindow).not.toHaveBeenCalled();

  handlers.get('notificationclick')?.({
    notification: { close, data: { path: '//example.net/' } },
    waitUntil,
  });
  await waitUntil.mock.lastCall?.[0];
  expect(openWindow).toHaveBeenCalledWith(origin + '/notifications');
  handlers.get('notificationclick')?.({
    notification: { close, data: { path: '/requests/request-id' } },
    waitUntil,
  });
  await waitUntil.mock.lastCall?.[0];
  expect(openWindow).toHaveBeenCalledWith(origin + '/requests/request-id');
});
