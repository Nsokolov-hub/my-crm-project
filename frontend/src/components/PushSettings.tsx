import { useEffect, useRef, useState } from 'react';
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

function subscriptionBody(subscription: PushSubscription) {
  const { keys } = subscription.toJSON();
  if (!keys?.p256dh || !keys.auth) throw new Error('Браузер не вернул данные для подписки.');
  return { endpoint: subscription.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

async function subscriptionFingerprint(subscription: PushSubscription) {
  const { endpoint, keys } = subscriptionBody(subscription);
  const bytes = new TextEncoder().encode(`${endpoint}\n${keys.p256dh}\n${keys.auth}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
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
  const [verified, setVerified] = useState<{
    subscription: PushSubscription;
    fingerprint: string;
  }>();
  const [permission, setPermission] = useState(() => (supported ? Notification.permission : null));
  const [workerUnavailable, setWorkerUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const changing = useRef(false);
  const refreshStatus = status.refresh;
  const denied = permission === 'denied';
  const key = status.data?.public_key ? applicationKey(status.data.public_key) : null;
  const keyIsCurrent = Boolean(subscription && key && keyMatches(subscription, key));
  const fingerprint = verified?.subscription === subscription ? verified?.fingerprint : undefined;
  const checking = Boolean(subscription && !fingerprint && !error);
  const active = Boolean(
    permission === 'granted' &&
    keyIsCurrent &&
    fingerprint &&
    status.data?.active &&
    fingerprint === status.data.subscription_fingerprint,
  );

  useEffect(() => {
    if (!supported) return;
    const container = navigator.serviceWorker;
    let mounted = true;
    let check = 0;
    let permissionStatus: PermissionStatus | undefined;
    const browserError = () => {
      if (mounted) setError(new Error('Не удалось проверить подписку в браузере.'));
    };
    const readBrowser = async (ready?: ServiceWorkerRegistration) => {
      if (!mounted || changing.current) return;
      const current = ++check;
      setPermission(Notification.permission);
      const worker = ready ?? (await container.getRegistration());
      const existing = worker?.active ? await worker.pushManager.getSubscription() : null;
      if (!mounted || changing.current || check !== current) return;
      setRegistration(worker?.active ? worker : undefined);
      setSubscription(existing);
      if (worker?.active) setWorkerUnavailable(false);
    };
    const recheck = () => {
      if (document.visibilityState === 'hidden' || changing.current) return;
      refreshStatus();
      void readBrowser().catch(browserError);
    };
    // This promise never rejects or resolves without an active worker. Make that state visible as well.
    const wait = window.setTimeout(() => setWorkerUnavailable(true), 5000);
    void container.ready
      .then((ready) => {
        window.clearTimeout(wait);
        return readBrowser(ready);
      })
      .catch(browserError);
    void navigator.permissions
      ?.query({ name: 'notifications' })
      .then((value) => {
        if (!mounted) return;
        permissionStatus = value;
        value.addEventListener('change', recheck);
      })
      .catch(() => {
        // Focus and visibility changes remain available on browsers without this permission query.
      });
    container.addEventListener('controllerchange', recheck);
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      mounted = false;
      window.clearTimeout(wait);
      permissionStatus?.removeEventListener('change', recheck);
      container.removeEventListener('controllerchange', recheck);
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [refreshStatus, supported]);

  useEffect(() => {
    let mounted = true;
    if (subscription) {
      void subscriptionFingerprint(subscription)
        .then((value) => {
          if (mounted) setVerified({ subscription, fingerprint: value });
        })
        .catch(() => {
          if (mounted) setError(new Error('Не удалось подтвердить подписку этого браузера.'));
        });
    }
    return () => {
      mounted = false;
    };
  }, [subscription]);

  async function enable() {
    if (!registration || !key || changing.current) return;
    changing.current = true;
    setBusy(true);
    setError(undefined);
    try {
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
      const saved = await api<PushStatus>(endpoint, {
        method: 'PUT',
        body: subscriptionBody(next),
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
      setPermission(Notification.permission);
      changing.current = false;
      setBusy(false);
    }
  }

  async function disable() {
    if (changing.current) return;
    changing.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await api(endpoint, { method: 'DELETE' });
      queryClient.setQueryData(['api', endpoint], {
        ...status.data,
        active: false,
        subscription_fingerprint: null,
      });
      await subscription?.unsubscribe();
      setSubscription(null);
    } catch (cause) {
      setError(cause);
    } finally {
      changing.current = false;
      setBusy(false);
    }
  }

  let summary = active ? 'Пуши включены на этом устройстве.' : 'Пуши выключены на этом устройстве.';
  if (!supported) {
    summary = 'Пуши недоступны в этом браузере. На iPhone и iPad откройте CRM с экрана «Домой».';
  } else if (denied) {
    summary =
      'Браузер заблокировал уведомления CRM. Разрешите их для этого сайта в настройках браузера.';
  } else if (status.loading) {
    summary = 'Проверяем настройки пушей…';
  } else if (!status.error && !status.data?.public_key) {
    summary = 'Системные пуши пока не настроены на сервере.';
  } else if (!registration) {
    summary = workerUnavailable
      ? 'Браузер не запустил службу уведомлений. Обновите страницу для повторной проверки.'
      : 'Ожидаем запуска службы уведомлений в браузере…';
  } else if (checking) {
    summary = 'Проверяем подписку в браузере…';
  } else if (!active && status.data?.active) {
    summary =
      'Подписка на сервере отличается от подписки браузера. Восстановите пуши на этом устройстве.';
  }

  const canEnable = registration && status.data?.public_key && !denied && !checking;
  return (
    <Section title="Пуш-уведомления">
      <div className="form-body">
        <p role="status">{summary}</p>
        {active && (
          <p>
            Если уведомления не видны, проверьте системные настройки уведомлений для этого браузера.
          </p>
        )}
        <ErrorBox error={error || status.error} retry={status.error ? status.refresh : undefined} />
        {active || (denied && status.data?.active) ? (
          <Button variant="secondary" busy={busy} onClick={() => void disable()}>
            Выключить пуши
          </Button>
        ) : (
          canEnable && (
            <Button busy={busy} onClick={() => void enable()}>
              {status.data?.active ? 'Восстановить пуши' : 'Включить пуши'}
            </Button>
          )
        )}
      </div>
    </Section>
  );
}
