import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { components } from '../lib/api-schema';
import { useApi } from '../lib/hooks';
import { queryClient } from '../lib/queryClient';
import { Button, ErrorBox, Section } from './ui';

const endpoint = '/push/subscription';
type PushStatus = components['schemas']['PushStatus'];

function applicationKey(value: string) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

function keyMatches(subscription: PushSubscription, key: Uint8Array) {
  const currentKey = subscription.options.applicationServerKey;
  return (
    currentKey?.byteLength === key.byteLength &&
    new Uint8Array(currentKey).every((byte, index) => byte === key[index])
  );
}

export function PushSettings() {
  const supported =
    window.isSecureContext &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window;
  const status = useApi<PushStatus>(supported ? endpoint : null);
  const [registration, setRegistration] = useState<ServiceWorkerRegistration>();
  const [subscription, setSubscription] = useState<PushSubscription | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const denied = supported && Notification.permission === 'denied';
  const active = Boolean(status.data?.active && subscription && !denied);

  useEffect(() => {
    if (!supported) return;
    let active = true;
    void navigator.serviceWorker.ready
      .then(async (ready) => {
        const existing = await ready.pushManager.getSubscription();
        if (active) {
          setRegistration(ready);
          setSubscription(existing);
        }
      })
      .catch(() => {
        if (active) setError(new Error('Не удалось проверить подписку в браузере.'));
      });
    return () => {
      active = false;
    };
  }, [supported]);

  async function enable() {
    if (!registration || !status.data?.public_key) return;
    setBusy(true);
    setError(undefined);
    try {
      const key = applicationKey(status.data.public_key);
      let existing = subscription;
      if (existing && !keyMatches(existing, key)) {
        await existing.unsubscribe();
        existing = null;
        setSubscription(null);
      }
      // When no browser subscription exists, subscribe requests permission on this click.
      const next =
        existing ??
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: key,
        }));
      setSubscription(next);
      const { keys } = next.toJSON();
      if (!keys?.p256dh || !keys.auth) throw new Error('Браузер не вернул данные для подписки.');
      const saved = await api<PushStatus>(endpoint, {
        method: 'PUT',
        body: { endpoint: next.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } },
      });
      queryClient.setQueryData(['api', endpoint], saved);
    } catch (cause) {
      if (Notification.permission !== 'denied') {
        setError(
          cause instanceof DOMException
            ? new Error('Не удалось включить пуши в браузере. Попробуйте ещё раз.')
            : cause,
        );
      }
    } finally {
      setBusy(false);
    }
  }

  async function disable() {
    setBusy(true);
    setError(undefined);
    try {
      await api(endpoint, { method: 'DELETE' });
      queryClient.setQueryData(['api', endpoint], { ...status.data, active: false });
      await subscription?.unsubscribe();
      setSubscription(null);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  let summary = active ? 'Пуши включены на этом устройстве.' : 'Пуши выключены на этом устройстве.';
  if (!supported) {
    summary = 'Пуши недоступны в этом браузере. На iPhone и iPad откройте CRM с экрана «Домой».';
  } else if (denied) {
    summary = 'Разрешите уведомления в настройках браузера или устройства.';
  } else if (status.loading) {
    summary = 'Проверяем настройки пушей…';
  } else if (!status.error && !status.data?.public_key) {
    summary = 'Системные пуши пока не настроены на сервере.';
  } else if (!registration) {
    summary = 'Ожидаем запуска PWA.';
  }

  const canEnable = registration && status.data?.public_key && !denied;
  return (
    <Section title="Пуш-уведомления">
      <div className="form-body">
        <p role="status">{summary}</p>
        <ErrorBox error={error || status.error} retry={status.error ? status.refresh : undefined} />
        {active || (denied && status.data?.active) ? (
          <Button variant="secondary" busy={busy} onClick={() => void disable()}>
            Выключить пуши
          </Button>
        ) : (
          canEnable && (
            <Button busy={busy} onClick={() => void enable()}>
              Включить пуши
            </Button>
          )
        )}
      </div>
    </Section>
  );
}
