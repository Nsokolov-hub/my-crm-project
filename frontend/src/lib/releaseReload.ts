import { BUILD_ID, SERVICE_WORKER_ENABLED } from '../pwa/buildInfo';
import { getWork } from '../pwa/work';

type ReleaseState = {
  available: boolean;
  preloadFailed: boolean;
  message?: string;
  updating?: boolean;
};

let state: ReleaseState = { available: false, preloadFailed: false };
let registration: ServiceWorkerRegistration | undefined;
let waiting: ServiceWorker | undefined;
let latestBuild: string | undefined;
let requestedBuild: string | undefined;
let serverBuild: string | undefined;
let refreshInProgress: Promise<void> | undefined;
let started = false;
let attemptedReload = false;
const listeners = new Set<() => void>();

export const getReleaseState = () => state;
export function watchRelease(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function report(partial: Partial<ReleaseState>) {
  state = { ...state, ...partial };
  listeners.forEach((listener) => listener());
}

function detectWaiting() {
  waiting = registration?.waiting || undefined;
  report({ available: Boolean(waiting || latestBuild) });
}

function workerRequest<T>(worker: ServiceWorker, type: string) {
  return new Promise<T | undefined>((resolve) => {
    const channel = new MessageChannel();
    const finish = (result?: T) => {
      window.clearTimeout(timer);
      channel.port1.close();
      resolve(result);
    };
    const timer = window.setTimeout(() => finish(), 4000);
    channel.port1.onmessage = (event) => finish(event.data as T);
    try {
      worker.postMessage({ type }, [channel.port2]);
    } catch {
      channel.port2.close();
      finish();
    }
  });
}

export function refreshRelease() {
  refreshInProgress ??= (async () => {
    const tasks = [
      (async () => {
        try {
          const response = await fetch('/release.json', {
            cache: 'no-store',
            signal: AbortSignal.timeout(5000),
          });
          if (!response.ok) return;
          const data = (await response.json()) as { build_id?: unknown };
          serverBuild = typeof data.build_id === 'string' ? data.build_id : undefined;
          latestBuild = serverBuild !== BUILD_ID ? serverBuild : undefined;
        } catch {
          // Keep the running release when version metadata is unavailable.
        }
      })(),
      registration?.update().catch(() => undefined),
    ];
    await Promise.all(tasks);
    detectWaiting();
  })().finally(() => {
    refreshInProgress = undefined;
  });
  return refreshInProgress;
}

function reload(buildId: string) {
  if (attemptedReload) return;
  const key = 'crm:version-reload';
  try {
    if (sessionStorage.getItem(key) === buildId) {
      report({ message: 'Версия пока недоступна. Повторите проверку позже.', updating: false });
      return;
    }
    sessionStorage.setItem(key, buildId);
  } catch {
    // The in-memory guard still protects a window that cannot use storage.
  }
  attemptedReload = true;
  window.location.reload();
}

export function safeToUpdate() {
  const { dirty, pending, unknown, call } = getWork();
  if (call) {
    report({ message: 'Завершите аудиозвонок, чтобы обновить CRM.' });
    return false;
  }
  if (pending || unknown) {
    report({
      message: 'Дождитесь ответа сервера или проверьте результат операции перед обновлением.',
    });
    return false;
  }
  if (dirty) {
    report({ message: 'Сохраните изменения или закройте форму, чтобы обновить CRM.' });
    return false;
  }
  return true;
}

export async function applyRelease() {
  if (state.updating || !safeToUpdate()) return;
  report({ updating: true, message: undefined });
  await refreshRelease();
  if (!safeToUpdate()) {
    report({ updating: false });
    return;
  }
  if (waiting) {
    const candidate = waiting;
    const info = await workerRequest<{ buildId: string; disabled?: boolean }>(
      candidate,
      'CRM_BUILD_ID',
    );
    if (!info?.buildId || (serverBuild && info.buildId !== serverBuild)) {
      report({
        updating: false,
        message: 'Версия на сервере изменилась. Повторите проверку обновления.',
      });
      return;
    }
    if (!safeToUpdate()) {
      report({ updating: false });
      return;
    }
    requestedBuild = info.buildId;
    const result = await workerRequest<{ accepted: boolean }>(candidate, 'CRM_ACTIVATE_UPDATE');
    if (!result?.accepted) {
      requestedBuild = undefined;
      report({
        updating: false,
        message: 'Закройте другие окна CRM и попробуйте обновить ещё раз.',
      });
    } else if (info.disabled) {
      requestedBuild = undefined;
      if (safeToUpdate()) reload(info.buildId);
      else report({ updating: false });
    } else {
      window.setTimeout(() => {
        if (!state.updating) return;
        report({
          updating: false,
          message: 'Переключение версии ещё не подтверждено. Проверьте состояние обновления.',
        });
      }, 8000);
    }
  } else if (latestBuild && !registration?.active) {
    reload(latestBuild);
  } else if (latestBuild) {
    report({ updating: false, message: 'Новая версия ещё загружается. Повторите проверку позже.' });
  } else {
    report({ updating: false, message: 'Проверьте подключение и повторите попытку.' });
  }
}

export function reloadOnMissingBuild(event: Event) {
  event.preventDefault();
  report({ preloadFailed: true, message: undefined });
  void refreshRelease();
}

export function startReleaseUpdates() {
  if (started) return;
  started = true;
  if (!import.meta.env.PROD) return;

  const refreshVisible = () => {
    if (document.visibilityState !== 'hidden') void refreshRelease();
  };
  window.addEventListener('online', refreshVisible);
  document.addEventListener('visibilitychange', refreshVisible);
  window.setInterval(refreshVisible, 60_000);
  if (!SERVICE_WORKER_ENABLED || !navigator.serviceWorker) return;

  const container = navigator.serviceWorker;
  container.addEventListener('controllerchange', () => {
    const controller = container.controller;
    if (!controller || !requestedBuild) return;
    void workerRequest<{ buildId: string }>(controller, 'CRM_BUILD_ID').then((result) => {
      if (!result?.buildId || result.buildId !== requestedBuild) return;
      requestedBuild = undefined;
      if (!safeToUpdate()) {
        report({ updating: false });
        return;
      }
      if (result?.buildId && result.buildId !== BUILD_ID) reload(result.buildId);
      else report({ updating: false });
    });
  });
  void container
    .register('/sw.js', { scope: '/', updateViaCache: 'none' })
    .then((reg) => {
      registration = reg;
      const observe = () => {
        const installing = reg.installing;
        installing?.addEventListener('statechange', detectWaiting);
      };
      reg.addEventListener('updatefound', observe);
      observe();
      detectWaiting();
    })
    .catch(() => {
      // The online web client also runs without a registered worker.
    });
}
