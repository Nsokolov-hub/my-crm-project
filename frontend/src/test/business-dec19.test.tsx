import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { api } from '../lib/api';
import { Waves } from '../pages/Fulfillment';
import { SiteRequests } from '../pages/SiteRequests';
import { WaveBoard, type BoardWave } from '../pages/WaveBoard';

vi.mock('../app/Auth', () => ({
  useAuth: () => ({
    can: () => true,
    session: { user: { id: 'owner', name: 'Тимур' } },
  }),
}));

vi.mock('../lib/api', async (original) => ({
  ...(await original<typeof import('../lib/api')>()),
  api: vi.fn(),
  download: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
});

const baseWave: BoardWave = {
  id: 'w-1',
  version: 1,
  number: 'Рабочая Chemicea 1',
  kind: 'work',
  status: 'assembling',
  route: 'Индия — РФ',
  supplier_name: 'CHEMICEA PHARMACEUTICALS PRIVATE LIMITED',
  plan_number: 'Плановая Chemicea',
  planned_quantity: null,
  requests: 2,
  hidden_requests: 0,
  requests_without_proposal: 0,
  proposals: 2,
  quantity: '7',
  offered_quantity: '0',
  summary: {
    sales: '500000.00',
    sale_net: '409836.07',
    logistics: '45000.00',
    logistics_per_unit: '6428.57',
    accepted_quantity: '7',
    accepted_sales: '500000.00',
    offered_quantity: '0',
    offered_sales: '0.00',
    incomplete: false,
    profit: '95000.00',
    profitability_percent: '23.18',
  },
  close_date: '2026-12-20',
  departure_date: '2026-12-24',
  arrival_date: '2026-12-30',
  close_week: 51,
  departure_week: 52,
  arrival_week: 53,
};

it('renders the «Расходы» tab inside the wave modal with latest 80 000 INR target and coverage %', async () => {
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.startsWith('/waves/board')) {
      return {
        items: [baseWave],
        basis: 'Тест',
        amounts: true,
        profitability: true,
      };
    }
    if (path === '/waves/w-1') {
      return {
        ...baseWave,
        archived: false,
        forecasts: [],
        allocations: [],
        expenses_tab: {
          kind: 'work',
          status: 'current',
          wave_id: 'w-1',
          wave_number: 'Рабочая Chemicea 1',
          calculations_count: 2,
          proposals_count: 2,
          totals_rub: {
            target_rub: '78400.00',
            covered_rub: '44100.00',
            remaining_rub: '34300.00',
            fill_percent: '56.25',
            filled: false,
          },
          proposals: [],
          items: [
            {
              name: 'Международная логистика',
              stage: 'INTERNATIONAL_LOGISTICS',
              calculation_type: 'FIXED',
              method: 'BY_QUANTITY',
              currency: 'INR',
              target_amount: '80000.00',
              target_rub: '78400.00',
              covered_amount: '45000.00',
              covered_rub: '44100.00',
              remaining_amount: '35000.00',
              remaining_rub: '34300.00',
              overcovered_amount: '0.00',
              fill_percent: '56.25',
              filled: false,
              source_calculation_id: 'calc-2',
              source_calculation_number: '325-V1',
              source_request_id: 'req-2',
              source_request_number: '325',
              source_calculated_at: '2026-12-17T10:00:00Z',
              proposals: [
                {
                  id: 'prop-1',
                  proposal_id: 'prop-1',
                  proposal_number: '2026-KP-000001',
                  request_id: 'req-1',
                  request_number: '320',
                  client_name: 'ООО Фарма-1',
                  calculation_number: '320-V1',
                  calculated_at: '2026-12-15T10:00:00Z',
                  quantity: '5',
                  covered_amount: '25000.00',
                  covered_rub: '24500.00',
                  currency: 'INR',
                  fill_percent: '31.25',
                  is_target_source: false,
                },
                {
                  id: 'prop-2',
                  proposal_id: 'prop-2',
                  proposal_number: '2026-KP-000002',
                  request_id: 'req-2',
                  request_number: '325',
                  client_name: 'ООО Фарма-2',
                  calculation_number: '325-V1',
                  calculated_at: '2026-12-17T10:00:00Z',
                  quantity: '2',
                  covered_amount: '20000.00',
                  covered_rub: '19600.00',
                  currency: 'INR',
                  fill_percent: '25.00',
                  is_target_source: true,
                },
              ],
            },
          ],
        },
      };
    }
    return { items: [], total: 0 };
  });

  render(
    <MemoryRouter>
      <Waves />
    </MemoryRouter>,
  );

  fireEvent.click(await screen.findByText('Рабочая Chemicea 1'));
  const dialog = await screen.findByRole('dialog', { name: 'Волна Рабочая Chemicea 1' });
  const expensesTabBtn = within(dialog).getByRole('tab', { name: 'Расходы' });
  fireEvent.click(expensesTabBtn);

  expect(within(dialog).getByText('Международная логистика')).toBeVisible();
  expect(within(dialog).getByText('80 000 INR')).toBeVisible();
  expect(within(dialog).getByText('45 000 INR')).toBeVisible();
  expect(within(dialog).getByText('35 000 INR')).toBeVisible();
  expect(within(dialog).getAllByText('56,25 %').length).toBeGreaterThanOrEqual(1);
  expect(within(dialog).getByText('2026-KP-000001')).toBeVisible();
  expect(within(dialog).getByText('2026-KP-000002')).toBeVisible();
  expect(within(dialog).getByText('Актуальная сумма')).toBeVisible();
  expect(within(dialog).queryByText('40 000 INR')).not.toBeInTheDocument();
  expect(within(dialog).queryByText('120 000 INR')).not.toBeInTheDocument();
});

it('groups waves by supplier and filters empty waves on WaveBoard', async () => {
  const emptyPlan: BoardWave = {
    ...baseWave,
    id: 'plan-empty',
    number: 'Плановая EmptySupplier',
    kind: 'plan',
    status: 'planned',
    supplier_name: 'Empty Supplier Co',
    requests: 0,
    quantity: '0',
    offered_quantity: '0',
    summary: null,
  };
  vi.mocked(api).mockResolvedValue({
    items: [baseWave, emptyPlan],
    basis: 'База',
    amounts: true,
    profitability: true,
  });

  render(<WaveBoard onOpen={vi.fn()} />);
  expect(await screen.findByText('Empty Supplier Co')).toBeVisible();

  // Filter out empty planned waves in 1 click.
  fireEvent.click(screen.getByRole('button', { name: 'Только с заявками' }));
  expect(screen.queryByText('Empty Supplier Co')).not.toBeInTheDocument();
  expect(screen.getByText('CHEMICEA PHARMACEUTICALS PRIVATE LIMITED')).toBeVisible();

  // Switch to «По поставщикам» accordion view.
  fireEvent.click(screen.getByRole('button', { name: 'Только с заявками' }));
  fireEvent.click(screen.getByRole('button', { name: 'По поставщикам' }));
  expect(screen.getByText(/Поставщиков:/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Свернуть все' })).toBeVisible();
});

it('adds spam sender from site request card into blacklist with WhatsApp phrase suggestion', async () => {
  const spamRow = {
    id: 'sr-20',
    version: 1,
    number: 'W-20',
    site_number: 'S-20',
    kind: 'general',
    kind_label: 'Общая форма',
    lang: 'ru',
    status: 'new',
    status_label: 'Новая',
    received_at: '2026-12-17T10:19:47Z',
    company: '',
    inn: null,
    customer_name: 'Иванова Анна Сергеевна',
    phone: '+79027504609',
    email: 'oauajlviwztf@mail.ru',
    comment: 'Здравствуйте, если не отвечу напишите в ватсап +79027504609',
    items_count: 0,
    marketing_consent: false,
    items: [],
    files: [],
    history: [],
    can_assign: true,
    can_process: true,
  };

  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path === '/site-requests/sr-20/blacklist' && options?.method === 'POST') {
      return {
        ...spamRow,
        status: 'rejected',
        status_label: 'Отклонена',
        blacklisted: true,
        rejected_other_count: 1,
      };
    }
    if (path === '/site-requests/sr-20') return spamRow;
    if (path.startsWith('/site-requests/blacklist')) {
      return {
        items: [
          {
            id: 'bl-1',
            kind: 'contact_name',
            kind_label: 'Контакт (ФИО)',
            value: 'Иванова Анна Сергеевна',
            normalized_value: 'иванова анна сергеевна',
            reason: 'Не отвечает, предлагает рекламу и пиар',
            active: true,
            hits_count: 2,
            created_at: '2026-12-17T10:30:00Z',
            version: 1,
          },
        ],
        total: 1,
        counts: { active: 1, archived: 0 },
        kinds: {},
        can_write: true,
      };
    }
    if (path.startsWith('/site-requests')) {
      return {
        items: [spamRow],
        total: 1,
        counts: { new: 1, in_work: 0, converted: 0, rejected: 0 },
        blacklist_active_count: 1,
        statuses: {},
      };
    }
    return { items: [], total: 0 };
  });

  render(
    <MemoryRouter>
      <SiteRequests />
    </MemoryRouter>,
  );

  fireEvent.click(await screen.findByText('W-20'));
  const card = await screen.findByRole('dialog', { name: 'Заявка с сайта W-20' });
  fireEvent.click(within(card).getByRole('button', { name: /В чёрный список/ }));

  const blDialog = await screen.findByRole('dialog', { name: 'Добавить в чёрный список' });
  // WhatsApp phrase suggestion is detected automatically from comment!
  fireEvent.click(within(blDialog).getByRole('button', { name: /подставить «напишите в ватсап»/ }));
  fireEvent.click(within(blDialog).getByRole('button', { name: /В чёрный список и отклонить/ }));

  await waitFor(() =>
    expect(api).toHaveBeenCalledWith(
      '/site-requests/sr-20/blacklist',
      expect.objectContaining({
        method: 'POST',
        body: expect.objectContaining({
          block_email: true,
          block_phone: true,
          block_name: true,
          phrase: 'напишите в ватсап',
          reason: 'Не отвечает, предлагает рекламу и пиар',
          reject_matching_open: true,
        }),
      }),
    ),
  );
});
