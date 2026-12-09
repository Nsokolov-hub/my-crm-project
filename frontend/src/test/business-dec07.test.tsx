import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { RecordForm } from '../components/Form';
import { SupplierMailEditor } from '../components/SupplierMailEditor';
import { api } from '../lib/api';
import { clientFields } from '../lib/fields';
import { queryClient } from '../lib/queryClient';
import { RequestCalculations } from '../pages/RequestCalculations';
import { RequestDetail } from '../pages/RequestDetail';

vi.mock('../app/Auth', () => ({ useAuth: () => ({ can: () => true }) }));
vi.mock('../lib/api', async (original) => ({
  ...(await original<typeof import('../lib/api')>()),
  api: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
});

it('launches supplier email editor for selected request items and allows toggling items', async () => {
  const items = [
    {
      id: 'item-1',
      position_number: 1,
      description: 'Acetonitrile HPLC',
      article: 'ACN-1',
      cas: '75-05-8',
      quantity: '2',
      unit: 'pcs',
      packaging: '2.5 L',
    },
    {
      id: 'item-2',
      position_number: 2,
      description: 'Methanol LC-MS',
      article: 'MEOH-2',
      cas: '67-56-1',
      quantity: '5',
      unit: 'pcs',
      packaging: '1 L',
    },
  ];
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/requests/req-1')
      return { id: 'req-1', number: '205', title: 'Закупка растворителей', version: 1 };
    if (path.startsWith('/requests/req-1/items')) return { items, total: 2 };
    if (path === '/requests/req-1/supplier-mail/items') return { items, total: 2 };
    if (path === '/counterparties/sup-1')
      return { id: 'sup-1', name: 'Aozeal', email: 'sales@aozeal.example' };
    if (path.endsWith('/supplier-mail/preview'))
      return { items: [{ recipient: 'sales@aozeal.example', body: 'Preview table' }] };
    return { items: [{ id: 'sup-1', name: 'Aozeal' }], total: 1 };
  });

  render(
    <MemoryRouter initialEntries={['/requests/req-1?tab=items']}>
      <Routes>
        <Route path="/requests/:id" element={<RequestDetail />} />
      </Routes>
    </MemoryRouter>,
  );

  fireEvent.click(await screen.findByLabelText('Выбрать позицию Acetonitrile HPLC'));
  fireEvent.click(screen.getByRole('button', { name: 'Сформировать запрос поставщикам в почту' }));

  const dialog = await screen.findByRole('dialog', { name: 'Письма поставщикам' });
  expect(within(dialog).getByText(/Выбрано позиций: 1/)).toBeVisible();
  const secondCheckbox = within(dialog).getByLabelText('Включить позицию Methanol LC-MS');
  expect(secondCheckbox).not.toBeChecked();
  fireEvent.click(secondCheckbox);
  expect(within(dialog).getByText(/Выбрано позиций: 2/)).toBeVisible();
});

it('allows toggling positions directly inside SupplierMailEditor', async () => {
  const items = [
    { id: 'item-1', position_number: 1, description: 'Позиция 1', quantity: '1', unit: 'pcs' },
    { id: 'item-2', position_number: 2, description: 'Позиция 2', quantity: '3', unit: 'pcs' },
  ];
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/counterparties/sup-1')
      return { id: 'sup-1', name: 'Aozeal', email: 'sales@aozeal.example' };
    if (path.endsWith('/preview'))
      return { items: [{ recipient: 'sales@aozeal.example', body: 'Body' }] };
    return { items: [{ id: 'sup-1', name: 'Aozeal' }], total: 1 };
  });

  render(
    <SupplierMailEditor
      requestId="req-1"
      requestNumber="205"
      items={items}
      itemIds={['item-1', 'item-2']}
      onClose={vi.fn()}
      onSuccess={vi.fn()}
    />,
  );

  fireEvent.click(screen.getByLabelText('Включить позицию Позиция 2'));
  fireEvent.focus(screen.getByRole('combobox'));
  fireEvent.click(await screen.findByRole('option', { name: 'Aozeal' }));
  fireEvent.click(screen.getByRole('button', { name: 'Добавить получателя' }));
  await screen.findByText('sales@aozeal.example');
  fireEvent.click(screen.getByRole('button', { name: 'Предпросмотр' }));

  await waitFor(() =>
    expect(api).toHaveBeenCalledWith(
      '/requests/req-1/supplier-mail/preview',
      expect.objectContaining({
        body: expect.objectContaining({ item_ids: ['item-1'] }),
      }),
    ),
  );
});

it('combines client phone extension and submits multiple contacts when creating a client', async () => {
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path === '/counterparties' && options?.method === 'POST')
      return { id: 'client-1', name: 'ООО Клиент' };
    return { items: [], total: 0 };
  });
  const onSuccess = vi.fn();
  render(
    <RecordForm
      title="Добавить контрагента"
      endpoint="/counterparties"
      fields={clientFields}
      onClose={vi.fn()}
      onSuccess={onSuccess}
    />,
  );

  fireEvent.change(screen.getByLabelText(/Название организации/), {
    target: { value: 'ООО Клиент' },
  });
  fireEvent.change(screen.getByLabelText('Телефон'), {
    target: { value: '+7 495 123-45-67' },
  });
  fireEvent.change(screen.getByLabelText('Добавочный номер'), {
    target: { value: '305' },
  });
  expect(screen.getByLabelText('Телефон')).toHaveValue('+7 495 123-45-67 доб. 305');

  fireEvent.click(screen.getByRole('button', { name: /Добавить контакт/ }));
  fireEvent.click(screen.getByRole('button', { name: /Добавить контакт/ }));

  fireEvent.change(screen.getByLabelText('Имя контакта 1'), {
    target: { value: 'Анна Смирнова' },
  });
  fireEvent.change(screen.getByLabelText('Отдел контакта 1'), {
    target: { value: 'Закупки' },
  });
  fireEvent.change(screen.getByLabelText('Телефон контакта 1'), {
    target: { value: '+7 495 123-45-67' },
  });
  fireEvent.change(screen.getByLabelText('Добавочный номер контакта 1'), {
    target: { value: '410' },
  });
  fireEvent.change(screen.getByLabelText('Электронная почта контакта 1'), {
    target: { value: 'anna@client.example' },
  });

  fireEvent.change(screen.getByLabelText('Имя контакта 2'), {
    target: { value: 'Игорь Волков' },
  });
  fireEvent.change(screen.getByLabelText('Должность контакта 2'), {
    target: { value: 'Главный инженер' },
  });

  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));

  await waitFor(() =>
    expect(api).toHaveBeenCalledWith(
      '/counterparties',
      expect.objectContaining({
        method: 'POST',
        body: expect.objectContaining({
          name: 'ООО Клиент',
          phone: '+7 495 123-45-67 доб. 305',
          contacts: [
            {
              name: 'Анна Смирнова',
              department: 'Закупки',
              phone: '+7 495 123-45-67 доб. 410',
              email: 'anna@client.example',
            },
            {
              name: 'Игорь Волков',
              position: 'Главный инженер',
            },
          ],
        }),
      }),
    ),
  );
  expect(onSuccess).toHaveBeenCalledOnce();
});

it('renders a summary row at the bottom of the calculation preview table with sums and average markup', async () => {
  const quotes = [
    {
      id: 'q1',
      nomenclature_name: '[6]-Gingerol IH CRM',
      packing_name: '100 mg',
      supplier_name: 'Aozeal',
      quantity: '1',
      request_packings: '1',
      currency_code: 'RUB',
      product_group_id: 'standards',
      product_group_slug: 'reference_standards',
      product_group_name: 'Стандартные образцы',
      unit_price: '24500',
      delivery_days: 14,
      calculation_type: 'IMPORT',
    },
    {
      id: 'q2',
      nomenclature_name: 'Valerenic acid IH CRM',
      packing_name: '10 mg',
      supplier_name: 'Aozeal',
      quantity: '4',
      request_packings: '4',
      currency_code: 'RUB',
      product_group_id: 'standards',
      product_group_slug: 'reference_standards',
      product_group_name: 'Стандартные образцы',
      unit_price: '58800',
      delivery_days: 14,
      calculation_type: 'IMPORT',
    },
    {
      id: 'q3',
      nomenclature_name: 'Histidine hydrochloride monohydrate BP CRM',
      packing_name: '1 g',
      supplier_name: 'Aozeal',
      quantity: '1',
      request_packings: '1',
      currency_code: 'RUB',
      product_group_id: 'standards',
      product_group_slug: 'reference_standards',
      product_group_name: 'Стандартные образцы',
      unit_price: '2940',
      delivery_days: 14,
      calculation_type: 'IMPORT',
    },
  ];
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.endsWith('/preview'))
      return {
        snapshot: {
          lines: [
            {
              line_id: 'q1',
              quote_item_id: 'q1',
              description: '[6]-Gingerol IH CRM 100 mg',
              packing: '100 mg',
              quantity: '1',
              unit_price: '61998',
              total: '61998',
              detail: {
                purchase_rub: '24500',
                duty: '1429.17',
                expenses_total: '9581.72',
                customs_fee: '410.33',
                import_vat: '6602.75',
                markup_coefficient: '1.51',
              },
            },
            {
              line_id: 'q2',
              quote_item_id: 'q2',
              description: 'Valerenic acid IH CRM 10 mg',
              packing: '10 mg',
              quantity: '4',
              unit_price: '119484',
              total: '477936',
              detail: {
                purchase_rub: '235200',
                duty: '12576.67',
                expenses_total: '38326.88',
                customs_fee: '1641.33',
                import_vat: '58104.2',
                markup_coefficient: '1.4',
              },
            },
            {
              line_id: 'q3',
              quote_item_id: 'q3',
              description: 'Histidine hydrochloride monohydrate BP CRM 1 g',
              packing: '1 g',
              quantity: '1',
              unit_price: '22453',
              total: '22453',
              detail: {
                purchase_rub: '2940',
                duty: '351.17',
                expenses_total: '9581.73',
                customs_fee: '410.34',
                import_vat: '1622.39',
                markup_coefficient: '1.75',
              },
            },
          ],
          totals: {
            total: '562387',
          },
          wave_distribution: {
            total_quantity: '6',
            existing_quantity: '0',
            selected_quantity: '6',
            digest: 'a'.repeat(64),
          },
        },
      };
    if (path.includes('/quote-items')) return { items: quotes };
    if (path.startsWith('/profiles'))
      return {
        items: [
          {
            id: 'profile',
            name: 'Профиль',
            status: 'published',
            definition: { methodology: 'itemized_v2', default_expenses: [], exchange_rates: [] },
          },
        ],
      };
    if (path.includes('/wave-expenses'))
      return {
        expenses: [],
        complete_budget: true,
        wave_version: 1,
        planned_volume: [],
      };
    return { items: [] };
  });

  render(
    <MemoryRouter>
      <RequestCalculations
        request={{ id: 'request', version: 1, wave_id: 'work', client_name: 'Покупатель' }}
        launchQuoteItemIds={['q1', 'q2', 'q3']}
      />
    </MemoryRouter>,
  );

  fireEvent.change(await screen.findByLabelText('Профиль расчёта'), {
    target: { value: 'profile' },
  });

  const summaryCell = await screen.findByText('Итого / среднее');
  const summaryRow = summaryCell.closest('tr')!;
  expect(summaryRow).toHaveClass('summary-table-row');
  expect(within(summaryRow).getByText('6')).toBeVisible();
  expect(within(summaryRow).getByText('262 640')).toBeVisible();
  expect(within(summaryRow).getByText('14 357,01')).toBeVisible();
  expect(within(summaryRow).getByText('57 490,33')).toBeVisible();
  expect(within(summaryRow).getByText('2 462')).toBeVisible();
  expect(within(summaryRow).getByText('66 329,34')).toBeVisible();
  expect(within(summaryRow).getByText('1,55')).toBeVisible();
  expect(within(summaryRow).getByText('562 387')).toBeVisible();
});
