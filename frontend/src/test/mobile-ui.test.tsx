import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Layout } from '../app/Layout';
import { EmailLink, PhoneLinks } from '../components/ContactActions';
import { DataTable } from '../components/ui';

const navigation = vi.hoisted(() => ({ permissions: [] as string[], installed: false }));

vi.mock('../app/Auth', () => ({
  useAuth: () => ({
    phase: 'ready',
    can: (code: string) => navigation.permissions.includes(code),
    logout: vi.fn(),
  }),
}));
vi.mock('../lib/api', async (original) => ({
  ...(await original<typeof import('../lib/api')>()),
  api: vi.fn().mockResolvedValue({ unread: 120 }),
}));
vi.mock('../lib/hooks', () => ({
  useApi: () => ({ data: { unread: 0 }, loading: false, refresh: vi.fn() }),
  usePolling: () => undefined,
}));

describe('mobile CRM presentation', () => {
  beforeEach(() => {
    navigation.permissions = ['requests.read', 'tasks.read', 'chats.use', 'site_requests.read'];
    navigation.installed = false;
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    vi.stubGlobal('matchMedia', (media: string) => ({
      matches: media.includes('768px') || (navigation.installed && media.includes('standalone')),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  function renderWorkspace() {
    render(
      <MemoryRouter>
        <Routes>
          <Route element={<Layout />}>
            <Route index element={<p>Рабочий экран</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
  }

  it('places chats with their unread count and site requests in the dock', async () => {
    renderWorkspace();
    const nav = screen.getByRole('navigation', { name: 'Мобильная навигация' });
    const chats = within(nav).getByRole('link', { name: 'Чаты' });
    expect(chats).toHaveAttribute('href', '/chats');
    expect(await within(chats).findByText('99+')).toBeInTheDocument();
    expect(chats).toHaveAccessibleDescription('Непрочитанных: 120');
    expect(within(nav).getByRole('link', { name: 'Заявки с сайта' })).toHaveAttribute(
      'href',
      '/site-requests',
    );
    expect(within(nav).getAllByRole('link')).toHaveLength(2);

    const more = within(nav).getByRole('button', { name: 'Ещё' });
    more.focus();
    fireEvent.click(more);
    const dialog = screen.getByRole('dialog', { name: 'Ещё' });
    expect(within(dialog).getByRole('link', { name: 'Сегодня' })).toHaveAttribute('href', '/');
    expect(within(dialog).getByRole('link', { name: 'Заявки' })).toHaveAttribute(
      'href',
      '/requests',
    );
    expect(within(dialog).getByRole('link', { name: 'Задачи' })).toHaveAttribute('href', '/tasks');
    expect(within(dialog).queryByRole('link', { name: 'Клиенты' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('link', { name: 'Чаты' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('link', { name: 'Заявки с сайта' })).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: 'Установить приложение' }),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Закрыть' }));
    expect(more).toHaveFocus();
  });

  it('respects shortcut permissions and omits the install action in standalone mode', () => {
    navigation.permissions = ['requests.read'];
    navigation.installed = true;
    renderWorkspace();
    const nav = screen.getByRole('navigation', { name: 'Мобильная навигация' });
    expect(within(nav).queryByRole('link')).not.toBeInTheDocument();
    fireEvent.click(within(nav).getByRole('button', { name: 'Ещё' }));
    const dialog = screen.getByRole('dialog', { name: 'Ещё' });
    expect(within(dialog).getByRole('link', { name: 'Заявки' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('link', { name: 'Заявки с сайта' })).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole('button', { name: 'Установить приложение' }),
    ).not.toBeInTheDocument();
  });

  it('uses mobile cards with an accessible open action and keeps all selected fields', () => {
    const row = { id: 'task-1', title: 'Проверить сроки', state: 'В работе' };
    const open = vi.fn();
    render(
      <DataTable
        cardsOnMobile
        rows={[row]}
        onRow={open}
        columns={[
          { key: 'title', label: 'Задача' },
          { key: 'state', label: 'Состояние' },
        ]}
      />,
    );
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByText('Состояние')).toBeInTheDocument();
    expect(screen.getByText('В работе')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Проверить сроки' }));
    expect(open).toHaveBeenCalledWith(row);
  });
});

it('creates separate contact links with controlled schemes and preserves one extension', () => {
  render(
    <>
      <PhoneLinks value="+7 495 123-45-67 доб. 22; +375 29 123 45 67; javascript:alert(1)" />
      <EmailLink value="worker+test@example.ru" />
      <EmailLink value="javascript:alert(1)" />
    </>,
  );
  expect(screen.getByRole('link', { name: '+7 495 123-45-67 доб. 22' })).toHaveAttribute(
    'href',
    'tel:+74951234567;ext=22',
  );
  expect(screen.getByRole('link', { name: '+375 29 123 45 67' })).toHaveAttribute(
    'href',
    'tel:+375291234567',
  );
  expect(screen.getByRole('link', { name: 'worker+test@example.ru' })).toHaveAttribute(
    'href',
    'mailto:worker%2Btest@example.ru',
  );
  expect(screen.getAllByRole('link')).toHaveLength(3);
});
