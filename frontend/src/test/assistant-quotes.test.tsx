import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import type { AssistantQuoteDocument, AssistantQuoteJob } from '../components/assistant/quoteTypes';
import { api, download } from '../lib/api';
import { queryClient } from '../lib/queryClient';
import { RequestQuotes } from '../pages/RequestProcurement';

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  api: vi.fn(),
  download: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../app/Auth', () => ({
  useAuth: () => ({ can: () => true, session: { user: { id: 'manager' } } }),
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

it('keeps package amounts in a reviewed draft and requires verification for other quoted units', async () => {
  const document: AssistantQuoteDocument = {
    file_id: 'quote-1',
    filename: 'Поставщик.pdf',
    supplier: 'Первый поставщик',
    supplier_id: 'supplier',
    payment_terms: 'Предоплата 50%',
    items: [
      {
        name: 'Колба',
        article: 'K-250',
        cas: null,
        packaging: '1 шт.',
        quantity: '2',
        unit_price: '120',
        quantity_basis: 'package',
        price_basis: 'package',
        draft_quantity: '2',
        draft_unit_price: '120',
        currency: 'RUB',
        delivery_days: 5,
        page: 1,
        match_status: 'matched',
        candidates: [],
        nomenclature_id: 'item',
        packing_id: 'pack',
        currency_id: 'rub',
        source_request_item_id: 'position',
        unit_price_rub: '120',
      },
    ],
  };
  const other: AssistantQuoteDocument = {
    ...document,
    file_id: 'quote-2',
    filename: 'Другое предложение.pdf',
    supplier: 'Второй поставщик',
    supplier_id: 'other-supplier',
    payment_terms: 'Отсрочка 10 дней',
    warnings: ['Строки считаны из таблицы. Проверьте условия оплаты по исходнику.'],
    items: [
      { ...document.items[0], article: 'NO-PRICE', unit_price: null, draft_unit_price: null },
      { ...document.items[0], unit_price: '160', draft_unit_price: '160', unit_price_rub: '160' },
      {
        ...document.items[0],
        name: 'Реактив',
        manufacturer: 'Acme Chemicals',
        page: 2,
        quantity: '5',
        unit_price: '800',
        quantity_basis: 'volume',
        price_basis: 'mass',
        draft_quantity: null,
        draft_unit_price: null,
        unit_price_rub: null,
      },
    ],
  };
  const job: AssistantQuoteJob = {
    id: 'analysis',
    created_at: '2026-12-13T10:00:00Z',
    status: 'completed',
    files: [document, other].map((source) => ({
      id: source.file_id,
      name: source.filename,
      status: 'completed',
    })),
    result: {
      documents: [document, other],
      rates_profile: 'Основной',
      groups: [
        {
          title: 'Колба · 1 шт.',
          nomenclature_id: 'item',
          packing_id: 'pack',
          offers: [document, other].map((source) => ({ file_id: source.file_id, item_index: 0 })),
        },
      ],
    },
  };
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/ai/requests/request/jobs') return { enabled: true, items: [job] };
    if (path === '/ai/requests/request/jobs/analysis') return job;
    if (path === '/ai/chat')
      return {
        answer: 'По этому КП срок поставки — 5 дней.',
        sources: [{ label: 'Другое предложение.pdf', href: '/api/v1/files/quote-2/download' }],
      };
    if (path.endsWith('/review')) return { version: 2 };
    if (path.startsWith('/nomenclatures/item/packings'))
      return { items: [{ id: 'pack', display_name: '1 шт.' }] };
    if (path.startsWith('/nomenclatures')) return { items: [{ id: 'item', name: 'Колба' }] };
    if (path.startsWith('/currencies')) return { items: [{ id: 'rub', code: 'RUB' }] };
    if (path.startsWith('/counterparties'))
      return { items: [{ id: 'supplier', name: 'Первый поставщик' }] };
    if (path.startsWith('/requests/request/items?'))
      return { items: [{ id: 'position', description: 'Колба' }] };
    return { items: [], total: 0 };
  });
  const save = vi.fn();

  render(
    <MemoryRouter>
      <RequestQuotes requestId="request" onCalculate={vi.fn()} onChanged={save} />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Сравнить КП с помощником' }));
  expect(await screen.findByText('Колба · 1 шт.')).toBeVisible();
  fireEvent.click(
    screen.getByRole('button', { name: 'Скачать Другое предложение.pdf, страница 1' }),
  );
  expect(download).toHaveBeenCalledWith('/files/quote-2/download', 'Другое предложение.pdf');

  fireEvent.click(screen.getByRole('button', { name: 'Спросить ИИ-ассистента' }));
  fireEvent.change(screen.getByLabelText('КП для вопроса'), { target: { value: 'quote-2' } });
  fireEvent.change(screen.getByLabelText('Вопрос ИИ-ассистенту'), {
    target: { value: 'Какой срок поставки?' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
  expect(await screen.findByText('По этому КП срок поставки — 5 дней.')).toBeVisible();
  expect(api).toHaveBeenCalledWith(
    '/ai/chat',
    expect.objectContaining({
      method: 'POST',
      body: {
        scope: 'quote',
        context_id: 'analysis',
        request_id: 'request',
        file_id: 'quote-2',
        messages: [{ role: 'user', content: 'Какой срок поставки?' }],
      },
    }),
  );
  fireEvent.change(screen.getByLabelText('КП для вопроса'), { target: { value: 'quote-1' } });
  expect(screen.queryByText('По этому КП срок поставки — 5 дней.')).not.toBeInTheDocument();

  expect(screen.queryByRole('list', { name: 'Замечания к распознаванию' })).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Предложение'), { target: { value: 'quote-2' } });
  expect(
    screen.getByText('Строки считаны из таблицы. Проверьте условия оплаты по исходнику.'),
  ).toBeVisible();
  expect(screen.getByText('800 RUB · за единицу массы')).toBeVisible();
  expect(screen.getByText('Acme Chemicals')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Проверить черновик квоты' }));
  expect(await screen.findByLabelText('Цена, строка 1')).toHaveValue('');
  expect(screen.getByLabelText('Цена, строка 2')).toHaveValue('160');
  expect(screen.getByLabelText('Цена, строка 3')).toHaveValue('');
  fireEvent.click(screen.getByLabelText('Подробности, строка 3'));
  expect(screen.getByLabelText('Количество, строка 3')).toHaveValue(null);
  expect(screen.getByText('Производитель по КП: Acme Chemicals')).toBeVisible();
  expect(screen.getByText('Количество по КП 5 · единиц объёма')).toBeVisible();
  expect(screen.getByText('Цена по КП 800 RUB · за единицу массы')).toBeVisible();

  fireEvent.click(screen.getByRole('button', { name: 'Общий производитель' }));
  fireEvent.change(screen.getByLabelText('Общий производитель'), { target: { value: 'USP' } });
  fireEvent.click(screen.getByText('Заполнить пустые · 2'));
  expect(screen.getByLabelText('Производитель, строка 3')).toHaveValue('Acme Chemicals');
  expect(screen.getByLabelText('Производитель, строка 1')).toHaveValue('USP');
  fireEvent.click(screen.getByLabelText('Удалить строку 1'));
  expect(screen.getByLabelText('Цена, строка 1')).toHaveValue('160');
  fireEvent.click(screen.getByText('Вернуть строку 1'));
  expect(screen.getByLabelText('Артикул, строка 1')).toHaveValue('NO-PRICE');
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить и провести' }));
  expect(api).not.toHaveBeenCalledWith(expect.stringMatching(/review$/), expect.anything());
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить черновик' }));
  expect(await screen.findByText('Черновик сохранён')).toBeVisible();
  expect(api).toHaveBeenCalledWith(
    '/ai/requests/request/jobs/analysis/files/quote-2/review',
    expect.objectContaining({
      body: expect.objectContaining({
        action: 'save',
        version: 1,
        draft: expect.objectContaining({
          rows: expect.arrayContaining([
            expect.objectContaining({
              source_index: 0,
              unit_price: '',
              details: expect.objectContaining({ manufacturer: 'USP' }),
            }),
          ]),
        }),
      }),
    }),
  );
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Закрыть', { selector: 'button' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Проверить черновик квоты' }));
  expect(await screen.findByLabelText('Цена, строка 1')).toHaveValue('120');
  fireEvent.change(screen.getByLabelText('Цена, строка 1'), { target: { value: '125.30' } });
  fireEvent.change(screen.getByLabelText('Производитель, строка 1'), {
    target: { value: 'Test brand' },
  });
  job.result!.documents[0] = {
    ...document,
    items: [
      { ...document.items[0], manufacturer: 'New supplier brand', catalog_temperature: '2-8' },
    ],
  };
  fireEvent.click(screen.getByRole('button', { name: 'Перепроверить все позиции' }));
  await waitFor(() => expect(screen.getByLabelText('t °C, строка 1')).toHaveValue('2-8'));
  expect(screen.getByLabelText('Производитель, строка 1')).toHaveValue('Test brand');
  expect(screen.getByLabelText('Цена, строка 1')).toHaveValue('125.30');
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить и провести' }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(api).toHaveBeenCalledWith(
    '/ai/requests/request/jobs/analysis/files/quote-1/review',
    expect.objectContaining({
      body: expect.objectContaining({
        action: 'post',
        version: 1,
        draft: expect.objectContaining({
          supplier_id: 'supplier',
          rows: [
            expect.objectContaining({
              source_request_item_id: 'position',
              nomenclature_id: 'item',
              packing_id: 'pack',
              quantity: '2',
              unit_price: '125.30',
              currency_id: 'rub',
              delivery_days: '5',
              manual_fields: expect.arrayContaining(['unit_price', 'details.manufacturer']),
              details: expect.objectContaining({ manufacturer: 'Test brand' }),
            }),
          ],
        }),
      }),
    }),
  );
  expect(api).not.toHaveBeenCalledWith(
    expect.stringMatching('/quote-items/latest'),
    expect.anything(),
  );
});
