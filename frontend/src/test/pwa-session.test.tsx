import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from '../app/Auth';
import { AppearanceSettings } from '../components/AppearanceSettings';
import { api, clearSession, setWriteStatus } from '../lib/api';
import { supportsPwaReplay } from '../pwa/replay';
import { setLogoutPending } from '../pwa/sessionSignals';

function renderAuth(showAppearance = false) {
  function State() {
    const auth = useAuth();
    return (
      <main>
        <output>{auth.phase}</output>
        {auth.session && <p>{auth.session.user.name}</p>}
        {auth.session && showAppearance && <AppearanceSettings />}
        <button onClick={() => void auth.logout()}>Выйти</button>
      </main>
    );
  }
  return render(
    <AuthProvider>
      <State />
    </AuthProvider>,
  );
}

afterEach(() => {
  cleanup();
  clearSession();
  setWriteStatus(undefined);
  setLogoutPending(false);
  vi.unstubAllGlobals();
});

it('applies appearance only after saving and restores it from the signed-in session', async () => {
  let theme = 'basic';
  const fetcher = vi.fn(async (path: string, options: RequestInit) => {
    if (path === '/api/v1/auth/me') {
      return Response.json({
        user: { id: 'account', name: 'Сотрудник', permissions: {} },
        csrf_token: 'example',
        permissions: {},
        appearance_theme: theme,
      });
    }
    if (path === '/api/v1/me/preferences/appearance' && typeof options.body === 'string') {
      theme = JSON.parse(options.body).value.theme;
      return Response.json({ value: { theme } });
    }
    throw new Error(`Unexpected request ${path}`);
  });
  vi.stubGlobal('fetch', fetcher);
  const page = renderAuth(true);
  const select = await screen.findByLabelText('Вариант оформления');
  const save = screen.getByRole('button', { name: 'Сохранить оформление' });
  expect(select).toHaveValue('basic');
  expect(save).toBeDisabled();
  expect(document.documentElement).not.toHaveAttribute('data-theme');

  fireEvent.change(select, { target: { value: 'custom' } });
  expect(document.documentElement).not.toHaveAttribute('data-theme');
  fireEvent.click(save);
  await waitFor(() => expect(document.documentElement).toHaveAttribute('data-theme', 'custom'));

  page.unmount();
  expect(document.documentElement).not.toHaveAttribute('data-theme');
  renderAuth(true);
  expect(await screen.findByLabelText('Вариант оформления')).toHaveValue('custom');
  expect(document.documentElement).toHaveAttribute('data-theme', 'custom');
  fireEvent.change(screen.getByLabelText('Вариант оформления'), { target: { value: 'basic' } });
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить оформление' }));
  await waitFor(() => expect(document.documentElement).not.toHaveAttribute('data-theme'));
});

it.each([
  [() => Promise.resolve(new Response(null, { status: 401 })), 'signed-out'],
  [() => Promise.reject(new TypeError('Failed to fetch')), 'offline'],
  [() => Promise.resolve(new Response(null, { status: 503 })), 'error'],
])('handles session verification failures as distinct states', async (respond, phase) => {
  vi.stubGlobal('fetch', vi.fn(respond));
  renderAuth();
  await screen.findByText(phase);
});

it('ignores an old response when it completes after the session is cleared', async () => {
  let finish!: (value: Response) => void;
  const fetcher = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  vi.stubGlobal('fetch', fetcher);
  const oldRead = api('/tasks');
  const result = expect(oldRead).rejects.toMatchObject({ name: 'AbortError' });
  clearSession();
  finish(Response.json({ items: ['previous account'] }));
  await result;
  expect(fetcher).toHaveBeenCalledWith(
    '/api/v1/tasks',
    expect.objectContaining({
      signal: expect.objectContaining({ aborted: true }),
    }),
  );
});

it('hides a locally signed-out account until the server confirms it', async () => {
  const fetcher = vi.fn().mockResolvedValue(
    Response.json({
      user: { id: 'account', name: 'Сотрудник', permissions: {} },
      csrf_token: 'example',
      permissions: {},
    }),
  );
  vi.stubGlobal('fetch', fetcher);
  const page = renderAuth();
  await screen.findByText('Сотрудник');
  const offline = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  act(() => screen.getByRole('button', { name: 'Выйти' }).click());
  await screen.findByText('logout');
  expect(screen.queryByText('Сотрудник')).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
  page.unmount();

  fetcher.mockResolvedValue(new Response(null, { status: 401 }));
  offline.mockReturnValue(true);
  renderAuth();
  await waitFor(() => expect(screen.getByText('signed-out')).toBeInTheDocument());
});

it('recovers automatically after a transient outage longer than the initial retry', async () => {
  vi.useFakeTimers();
  try {
    const session = {
      user: { id: 'account', name: 'Сотрудник', permissions: {} },
      csrf_token: 'example',
      permissions: {},
    };
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(session))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(Response.json(session));
    vi.stubGlobal('fetch', fetcher);
    renderAuth();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText('ready')).toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new Event('crm:network-error'));
    });
    expect(screen.getByText('offline')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200);
    });
    expect(screen.getByText('offline')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(screen.getByText('ready')).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it('allows idempotent replay for wave allocation transfer', () => {
  expect(supportsPwaReplay('/allocations/alloc-1/transfer', 'POST')).toBe(true);
});
