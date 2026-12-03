import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { useAuth } from '../app/Auth';
import { api } from '../lib/api';
import { Requests } from '../pages/Requests';

vi.mock('../app/Auth', () => ({ useAuth: vi.fn() }));
vi.mock('../lib/api', async (original) => ({
  ...(await original<typeof import('../lib/api')>()),
  api: vi.fn(),
}));

afterEach(() => vi.unstubAllGlobals());

it('puts the counterparty in the mobile card heading and filters overdue requests', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.mocked(useAuth).mockReturnValue({ can: () => true } as unknown as ReturnType<typeof useAuth>);
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
  const overdue = {
    id: 'overdue',
    number: '264',
    title: 'Аналоги',
    client_name: 'Уралхимресурс ООО',
    commercial_stage: 'new',
    quote_wait_days: 5,
  };
  const waiting = {
    ...overdue,
    id: 'waiting',
    number: '263',
    title: 'Китай Маркет',
    quote_wait_days: 4,
  };
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.startsWith('/me/preferences/')) return { value: null };
    if (!path.startsWith('/requests?')) return { items: [] };
    const query = new URLSearchParams(path.split('?')[1]);
    const items = query.get('quote_wait_min_days') === '5' ? [overdue] : [overdue, waiting];
    return { items, total: items.length };
  });

  render(
    <MemoryRouter>
      <Requests />
    </MemoryRouter>,
  );

  const overdueCard = (await screen.findByText('264')).closest('li');
  expect(overdueCard).toHaveClass('request-quote-overdue');
  expect(screen.getByText('263').closest('li')).not.toHaveClass('request-quote-overdue');
  const heading = within(overdueCard!).getByRole('button', { name: /264 Уралхимресурс ООО/ });
  expect(within(heading).getByText('Уралхимресурс ООО')).toHaveClass('request-card-client');
  expect(within(heading).getByText('Ждём квоту 5 раб. дн.')).toBeVisible();

  fireEvent.click(screen.getByRole('button', { name: 'Фильтры' }));
  const proposalFrom = screen.getByLabelText('Последнее КП: с даты');
  fireEvent.change(proposalFrom, { target: { value: '2026-11-30' } });
  fireEvent.change(screen.getByRole('combobox', { name: 'Ожидание квоты' }), {
    target: { value: '5' },
  });
  expect(proposalFrom).toHaveValue('');
  fireEvent.click(screen.getByRole('button', { name: 'Показать заявки' }));
  expect(await screen.findByText('264')).toBeVisible();
  expect(screen.queryByText('263')).not.toBeInTheDocument();
});
