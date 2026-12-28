import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Layout } from '../app/Layout';
import { useAuth } from '../app/Auth';

vi.mock('../app/Auth', () => ({ useAuth: vi.fn() }));
vi.mock('../lib/hooks', () => ({
  useApi: () => ({ data: { unread: 0 }, loading: false, error: undefined, refresh: () => {} }),
  usePolling: () => undefined,
}));

function renderLayout(permissions: string[]) {
  const saveAppearance = vi.fn<ReturnType<typeof useAuth>['saveAppearance']>();
  vi.mocked(useAuth).mockReturnValue({
    session: {
      user: {
        id: 'user-1',
        name: 'Тестовый сотрудник',
        email: 'test@example.com',
        active: true,
        own_requests_only: false,
        version: 1,
        mfa_enabled: false,
        roles: [],
        grants: [],
        permissions: {},
      },
      csrf_token: 'test',
      appearance_theme: 'basic',
      can_audit_chats: false,
      permissions: {},
    },
    phase: 'ready',
    recheck: vi.fn(),
    loading: false,
    login: vi.fn(),
    logout: vi.fn(),
    saveAppearance,
    can: (code: string) => permissions.includes(code),
  });
  render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="/" element={<Layout />}>
          <Route index element={<div>Главная страница</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  return saveAppearance;
}

beforeEach(() => vi.clearAllMocks());

describe('navigation access', () => {
  it('shows an administrator only modules that their read rights open', () => {
    renderLayout([
      'admin.users',
      'admin.settings',
      'clients.read',
      'catalog.read',
      'chats.use',
      'tasks.read',
    ]);
    expect(screen.getByRole('link', { name: 'Рабочий стол' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Клиенты' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'База обзвона' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Номенклатура' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Настройки' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Заявки' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Документы' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Аналитика' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Поиск заявок')).not.toBeInTheDocument();
  });

  it('keeps request registries and search available to a sales manager', () => {
    renderLayout([
      'requests.read',
      'clients.read',
      'tasks.read',
      'catalog.read',
      'analytics.read',
      'chats.use',
    ]);
    for (const label of [
      'Заявки',
      'Документы',
      'Оплаты',
      'Согласования',
      'Волны поставок',
      'Аналитика',
    ]) {
      expect(screen.getByRole('link', { name: label })).toBeInTheDocument();
    }
    expect(screen.getByLabelText('Поиск заявок')).toBeInTheDocument();
  });
});

it('keeps all assistant entry points hidden even for a CRM administrator with procurement rights', () => {
  renderLayout([
    'admin.users',
    'admin.settings',
    'catalog.read',
    'requests.read',
    'quotes.write',
    'finance.purchase.read',
  ]);
  expect(screen.queryByText(/ИИ-ассистент|Распознавание КП|Доступ к ИИ/)).not.toBeInTheDocument();
  expect(
    document.querySelector('[href="/supplier-quotes"],[href="/assistant-access"],.assistant-dock'),
  ).toBeNull();
});

describe('appearance shortcut', () => {
  it('saves the next theme through the authenticated preference API', async () => {
    const saveAppearance = renderLayout([]);
    saveAppearance.mockResolvedValue(undefined);
    const toggle = screen.getByRole('button', { name: 'Включить тёмную тему' });
    fireEvent.click(toggle);
    expect(saveAppearance).toHaveBeenCalledWith('custom');
    await waitFor(() => expect(toggle).toBeEnabled());
  });

  it('reports a failed save and allows another attempt', async () => {
    const saveAppearance = renderLayout([]);
    saveAppearance.mockRejectedValueOnce(new Error('Ошибка сохранения темы'));
    saveAppearance.mockResolvedValueOnce(undefined);
    const toggle = screen.getByRole('button', { name: 'Включить тёмную тему' });
    fireEvent.click(toggle);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(saveAppearance).toHaveBeenCalledTimes(2);
  });
});
