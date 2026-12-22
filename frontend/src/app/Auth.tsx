import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { ApiError, api, authenticate, clearSession, setCsrf, setWriteStatus } from '../lib/api';
import { connectLiveEvents, disconnectLiveEvents } from '../lib/liveEvents';
import { queryClient } from '../lib/queryClient';
import type { AppearanceTheme, Session } from '../lib/types';
import { clearLegacyPreferences } from '../pwa/preferences';
import {
  isLogoutPending,
  notifySessionChange,
  setLogoutPending,
  watchSessionChange,
  withSessionChange,
} from '../pwa/sessionSignals';
import { clearWork, getWork } from '../pwa/work';

type Phase = 'checking' | 'ready' | 'signed-out' | 'offline' | 'error' | 'logout';
type AuthState = { phase: Phase; error?: unknown; retryLogout?: boolean };
type AuthContext = AuthState & {
  session?: Session;
  sessionEpoch?: number;
  loading: boolean;
  login: (email: string, password: string, otp?: string) => Promise<void>;
  logout: () => Promise<void>;
  saveAppearance: (theme: AppearanceTheme) => Promise<void>;
  recheck: () => void;
  can: (permission: string) => boolean;
};
const Context = createContext<AuthContext>({
  phase: 'checking',
  loading: true,
  login: async () => {},
  logout: async () => {},
  saveAppearance: async () => {},
  recheck: () => {},
  can: () => false,
});

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session>();
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const sessionRef = useRef<Session>(undefined);
  const [state, setState] = useState<AuthState>({ phase: 'checking' });
  const flight = useRef<AbortController>(undefined);
  const logoutInProgress = useRef(false);
  const loginInProgress = useRef(false);

  const isCustomAppearance = session?.appearance_theme === 'custom';
  useLayoutEffect(() => {
    if (!isCustomAppearance) return;
    const root = document.documentElement;
    const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const previousColor = themeColor?.content;
    root.dataset.theme = 'custom';
    if (themeColor) themeColor.content = '#f6f8fb';
    return () => {
      delete root.dataset.theme;
      if (themeColor && previousColor !== undefined) themeColor.content = previousColor;
    };
  }, [isCustomAppearance]);

  async function saveAppearance(theme: AppearanceTheme) {
    const userId = sessionRef.current?.user.id;
    await api('/me/preferences/appearance', { method: 'PUT', body: { value: { theme } } });
    const current = sessionRef.current;
    if (!current || current.user.id !== userId) return;
    const updated = { ...current, appearance_theme: theme };
    sessionRef.current = updated;
    setSession(updated);
  }

  const hideSession = useCallback(() => {
    setWriteStatus('signed-out');
    clearSession();
    disconnectLiveEvents();
    void queryClient.cancelQueries();
    queryClient.clear();
    clearWork();
    sessionRef.current = undefined;
    setSession(undefined);
    setSessionEpoch((epoch) => epoch + 1);
  }, []);

  const check = useCallback(
    async (refresh = true, silent = false) => {
      if (flight.current || logoutInProgress.current || loginInProgress.current) return;
      const controller = new AbortController();
      flight.current = controller;
      const locked = isLogoutPending();
      if (!silent) {
        setWriteStatus('verifying');
        disconnectLiveEvents();
        setState({ phase: locked ? 'logout' : 'checking' });
      }
      try {
        const value = await api<Session>('/auth/me', { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (isLogoutPending()) {
          hideSession();
          setState({ phase: 'logout', retryLogout: true });
          return;
        }
        const previous = sessionRef.current;
        if (previous) {
          const before = previous.permissions || previous.user.permissions;
          const after = value.permissions || value.user.permissions;
          const grants = new Set([...Object.keys(before), ...Object.keys(after)]);
          const changed = [...grants].some(
            (permission) => before[permission] !== after[permission],
          );
          if (
            previous.csrf_token !== value.csrf_token ||
            previous.can_audit_chats !== value.can_audit_chats ||
            changed
          ) {
            hideSession();
          }
        }
        setCsrf(value.csrf_token);
        sessionRef.current = value;
        setSession(value);
        setWriteStatus(undefined);
        setState({ phase: 'ready' });
        if (document.visibilityState !== 'hidden') connectLiveEvents();
        if (refresh && previous?.csrf_token === value.csrf_token)
          void queryClient.invalidateQueries({ queryKey: ['api'] });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) {
          const hadSession = Boolean(sessionRef.current);
          hideSession();
          if (isLogoutPending()) {
            await withSessionChange(async () => {
              if (!controller.signal.aborted && isLogoutPending()) setLogoutPending(false);
            });
          }
          if (!controller.signal.aborted) {
            setState({ phase: 'signed-out' });
            if (hadSession) notifySessionChange();
          }
          return;
        }
        const offline =
          navigator.onLine === false ||
          (error instanceof ApiError && error.code === 'NETWORK_ERROR');
        setWriteStatus(offline ? 'offline' : 'error');
        setState({ phase: isLogoutPending() ? 'logout' : offline ? 'offline' : 'error', error });
      } finally {
        if (flight.current === controller) flight.current = undefined;
      }
    },
    [hideSession],
  );

  const recheck = useCallback(() => {
    void check();
  }, [check]);

  useEffect(() => {
    clearLegacyPreferences();
    recheck();
    const visible = () => {
      if (document.visibilityState === 'visible') recheck();
      else {
        setWriteStatus('verifying');
        disconnectLiveEvents();
      }
    };
    const online = () => recheck();
    let reconnect: number | undefined;
    const offline = () => {
      flight.current?.abort();
      flight.current = undefined;
      setWriteStatus('offline');
      disconnectLiveEvents();
      setState((prior) =>
        isLogoutPending()
          ? { ...prior, phase: 'logout', retryLogout: false }
          : { phase: 'offline' },
      );
    };
    const missedResponse = () => {
      offline();
      if (navigator.onLine && reconnect === undefined) {
        reconnect = window.setTimeout(() => {
          reconnect = undefined;
          void check(true, true);
        }, 1200);
      }
    };
    const expired = () => {
      if (logoutInProgress.current) return;
      flight.current?.abort();
      flight.current = undefined;
      hideSession();
      setState({ phase: isLogoutPending() ? 'logout' : 'signed-out' });
      notifySessionChange();
    };
    const permissionsChanged = () => {
      if (!sessionRef.current || logoutInProgress.current || loginInProgress.current) return;
      flight.current?.abort();
      flight.current = undefined;
      hideSession();
      void check(false);
    };
    const refreshGrants = () => {
      if (sessionRef.current && document.visibilityState !== 'hidden') void check(false, true);
    };
    window.addEventListener('session-resync', refreshGrants);
    const sessionChanged = () => {
      if (logoutInProgress.current || loginInProgress.current) return;
      flight.current?.abort();
      flight.current = undefined;
      hideSession();
      recheck();
    };
    const pageShown = (event: PageTransitionEvent) => {
      if (event.persisted) recheck();
    };
    const unsubscribe = watchSessionChange(sessionChanged);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    window.addEventListener('crm:network-error', missedResponse);
    window.addEventListener('pageshow', pageShown);
    window.addEventListener('session-expired', expired);
    window.addEventListener('session-permissions-changed', permissionsChanged);
    return () => {
      flight.current?.abort();
      flight.current = undefined;
      unsubscribe();
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      window.removeEventListener('crm:network-error', missedResponse);
      if (reconnect !== undefined) window.clearTimeout(reconnect);
      window.removeEventListener('pageshow', pageShown);
      window.removeEventListener('session-resync', refreshGrants);
      window.removeEventListener('session-expired', expired);
      window.removeEventListener('session-permissions-changed', permissionsChanged);
      disconnectLiveEvents();
    };
  }, [check, hideSession, recheck]);

  useEffect(() => {
    if (!session || (state.phase !== 'offline' && state.phase !== 'error')) return;
    const retry = window.setInterval(() => {
      if (navigator.onLine === false || document.visibilityState === 'hidden' || isLogoutPending())
        return;
      void check(true, true);
    }, 5000);
    return () => window.clearInterval(retry);
  }, [check, session, state.phase]);

  async function login(email: string, password: string, otp?: string) {
    if (loginInProgress.current) return;
    loginInProgress.current = true;
    try {
      await withSessionChange(async () => {
        if (isLogoutPending())
          throw new ApiError(0, 'logout_pending', 'Сначала завершите выход из предыдущей сессии.');
        await authenticate(email, password, otp);
        notifySessionChange();
      });
    } finally {
      loginInProgress.current = false;
    }
    await check();
  }

  async function logout() {
    if (logoutInProgress.current) return;
    if (!isLogoutPending()) {
      const { dirty, pending, unknown, call } = getWork();
      if (call && !window.confirm('Прервать аудиозвонок и выйти из CRM?')) return;
      if (pending || unknown || dirty) {
        const message =
          pending || unknown
            ? 'Результат операции может остаться неизвестным. Выйти из CRM и проверить запись после следующего входа?'
            : 'Есть несохранённые изменения. Выйти из CRM без сохранения?';
        if (!window.confirm(message)) return;
      }
    }
    window.dispatchEvent(new Event('crm:before-logout'));
    logoutInProgress.current = true;
    flight.current?.abort();
    flight.current = undefined;
    setLogoutPending(true);
    hideSession();
    setState({ phase: 'logout' });
    try {
      await withSessionChange(async () => {
        if (!isLogoutPending()) return;
        if (navigator.onLine === false) throw new ApiError(0, 'offline', 'Нет связи.');
        try {
          const current = await api<Session>('/auth/me');
          await api('/auth/logout', {
            method: 'POST',
            headers: { 'X-CSRF-Token': current.csrf_token },
          });
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 401)) throw error;
        }
        setLogoutPending(false);
      });
      setState({ phase: 'signed-out' });
    } catch (error) {
      setState({ phase: 'logout', retryLogout: navigator.onLine !== false, error });
    } finally {
      logoutInProgress.current = false;
    }
  }

  function can(code: string) {
    const grants = session?.permissions || session?.user.permissions || {};
    return Boolean(grants[code] || (!code.startsWith('ai.') && grants['*']));
  }

  return (
    <Context.Provider
      value={{
        ...state,
        session,
        sessionEpoch,
        loading: state.phase === 'checking' && !session,
        login,
        logout,
        saveAppearance,
        recheck,
        can,
      }}
    >
      {children}
    </Context.Provider>
  );
}

export const useAuth = () => useContext(Context);
