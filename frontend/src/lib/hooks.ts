import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from './api';
import { useLive } from './liveEvents';
import { queryClient } from './queryClient';
import { createRequestKey } from './requestKey';
import { setWork } from '../pwa/work';
import { supportsPwaReplay } from '../pwa/replay';
/**
 * Server data at `path` (null: nothing to load). The data stays on screen while `refresh` reloads it,
 * and a page visited again shows the cached data at once while it is reloaded.
 */
export function useApi<T>(path: string | null) {
  const query = useQuery(
    {
      queryKey: ['api', path],
      queryFn: ({ signal }) => api<T>(path as string, { signal }),
      enabled: Boolean(path),
    },
    queryClient,
  );
  const { refetch } = query;
  const refresh = useCallback(() => void refetch(), [refetch]);
  return {
    data: query.data,
    error: (query.error ?? undefined) as unknown,
    loading: Boolean(path) && query.isPending,
    refresh,
  };
}
type CommandBody = Record<string, unknown> | FormData;
type CommandIdentity = {
  path: string;
  method: string;
  bodyKey: boolean;
  payload: string | [string, FormDataEntryValue][];
};

function sameCommand(a: CommandIdentity, b: CommandIdentity) {
  if (a.path !== b.path || a.method !== b.method || a.bodyKey !== b.bodyKey) return false;
  const other = b.payload;
  if (typeof a.payload === 'string' || typeof other === 'string') return a.payload === other;
  return (
    a.payload.length === other.length &&
    a.payload.every(([key, value], i) => key === other[i][0] && value === other[i][1])
  );
}

export function useCommand() {
  const id = useRef(Symbol('command'));
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [uncertain, setUncertain] = useState(false);
  const operation = useRef<{ identity: CommandIdentity; key: string; unknown: boolean }>(undefined);

  async function reconcile() {
    await queryClient.invalidateQueries({ queryKey: ['api'] }, { throwOnError: true });
    if (operation.current) operation.current.unknown = false;
    setUncertain(false);
    setError(undefined);
    setWork(id.current);
  }

  function markUnknown() {
    setWork(id.current, 'unknown', { reconcile });
    setUncertain(true);
  }

  async function run<T>(
    path: string,
    body: CommandBody = {},
    method = 'POST',
    bodyKey = false,
  ): Promise<T | undefined> {
    if (pending.current) return undefined;
    const identity = {
      path,
      method,
      bodyKey,
      payload: body instanceof FormData ? [...body.entries()] : JSON.stringify(body),
    };
    if (operation.current?.unknown && !supportsPwaReplay(path, method)) {
      const unresolved = new Error(
        'Перед повтором перечитайте данные и проверьте результат последней команды.',
      );
      setError(unresolved);
      throw unresolved;
    }
    if (operation.current && !sameCommand(operation.current.identity, identity)) {
      if (operation.current.unknown) {
        const conflict = new Error(
          'Сначала повторите исходную команду без изменений или проверьте её результат.',
        );
        setError(conflict);
        throw conflict;
      }
      operation.current = undefined;
    }
    operation.current ??= { identity, key: createRequestKey(), unknown: false };
    const current = operation.current;
    pending.current = true;
    setWork(id.current, 'pending');
    setBusy(true);
    setError(undefined);
    try {
      const result = await api<T>(path, {
        method,
        body: bodyKey ? { ...body, idempotency_key: current.key } : body,
        key: current.key,
      });
      operation.current = undefined;
      setUncertain(false);
      return result;
    } catch (e) {
      const apiError = e as { code?: string; status?: number; name?: string };
      if (apiError.code === 'result_unknown') current.unknown = true;
      else if (apiError.status && ![401, 403, 409].includes(apiError.status))
        current.unknown = false;
      else if (apiError.name === 'AbortError') current.unknown = false;
      if (apiError.status === 409) {
        void queryClient.invalidateQueries({ queryKey: ['api'] });
      }
      setError(e);
      throw e;
    } finally {
      pending.current = false;
      setBusy(false);
      if (operation.current?.unknown) markUnknown();
      else {
        setUncertain(false);
        setWork(id.current);
      }
    }
  }
  return { run, busy, error, setError, uncertain, reconcile };
}
export function useDebounced<T>(value: T, delay = 300) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(id);
  }, [value, delay]);
  return debounced;
}
export function useDirtyProtection(dirty: boolean) {
  const id = useRef(Symbol('form'));
  useLayoutEffect(() => {
    if (!dirty) return;
    const key = id.current;
    setWork(key, 'dirty');
    return () => setWork(key);
  }, [dirty]);
  return () => setWork(id.current);
}

// Polling is a fallback while live events arrive, so it runs this many times less often then.
const LIVE_SLOWDOWN = 6;

/**
 * Calls `refresh` every `intervalMs` while the tab is visible (six times less often while live
 * events arrive). The session check handles refreshing data on return. `null` turns polling off.
 */
export function usePolling(refresh: () => void, intervalMs: number | null) {
  const live = useLive();
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  });
  useEffect(() => {
    if (intervalMs === null) return;
    const period = live ? intervalMs * LIVE_SLOWDOWN : intervalMs;
    let timer: number | undefined;
    const stop = () => {
      if (timer !== undefined) window.clearInterval(timer);
      timer = undefined;
    };
    const start = () => {
      stop();
      if (document.visibilityState !== 'hidden')
        timer = window.setInterval(() => latest.current(), period);
    };
    const visibility = () => {
      if (document.visibilityState === 'hidden') return stop();
      start();
    };
    start();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [intervalMs, live]);
}
