import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Layout } from '../app/Layout';
import { EmailLink, PhoneLinks } from '../components/ContactActions';
import { DataTable } from '../components/ui';

vi.mock('../app/Auth', () => ({
  useAuth: () => ({
    phase: 'ready',
    can: (code: string) => ['requests.read', 'tasks.read'].includes(code),
    logout: vi.fn(),
  }),
}));
vi.mock('../lib/hooks', () => ({
  useApi: () => ({ data: { unread: 0 }, loading: false, refresh: vi.fn() }),
  usePolling: () => undefined,
}));

describe('mobile CRM presentation', () => {
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    vi.stubGlobal('matchMedia', (media: string) => ({
      matches: media.includes('768px'),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('places only permitted routes in the bottom navigation and opens More', () => {
    render(
      <MemoryRouter>
        <Routes>
          <Route element={<Layout />}>
            <Route index element={<p>Рабочий экран</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const nav = screen.getByRole('navigation', { name: 'Мобильная навигация' });
    expect(within(nav).getByRole('link', { name: 'Сегодня' })).toHaveAttribute('href', '/');
    expect(within(nav).getByRole('link', { name: 'Заявки' })).toHaveAttribute('href', '/requests');
    expect(within(nav).queryByRole('link', { name: 'Клиенты' })).not.toBeInTheDocument();

    const more = within(nav).getByRole('button', { name: 'Ещё' });
    more.focus();
    fireEvent.click(more);
    const dialog = screen.getByRole('dialog', { name: 'Ещё' });
    expect(within(dialog).getByRole('link', { name: 'Задачи' })).toHaveAttribute('href', '/tasks');
    expect(
      within(dialog).getByRole('button', { name: 'Установить приложение' }),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Закрыть' }));
    expect(more).toHaveFocus();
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
