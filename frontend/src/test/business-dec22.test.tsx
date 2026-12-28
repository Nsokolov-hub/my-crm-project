import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import type { AssistantQuoteDocument } from '../components/assistant/quoteTypes';
import { api } from '../lib/api';
import { queryClient } from '../lib/queryClient';
import { AiWorkspace } from '../pages/AiWorkspace';
import { QuoteSheetEditor } from '../pages/RequestProcurement';

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  api: vi.fn(),
  download: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../app/Auth', () => ({
  useAuth: () => ({ can: () => true, session: { user: { id: 'owner', name: 'Тимур' } } }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  queryClient.clear();
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
});

it('auto-enables nomenclature and packing creation a priori for unmatched recognized quote rows', async () => {
  const document: AssistantQuoteDocument = {
    job_id: 'job-1',
    review_version: 1,
    file_id: 'file-1',
    filename: 'Hawach.png',
    supplier: 'Hawach',
    supplier_id: 'sup-1',
    payment_terms: null,
    items: [
      {
        name: 'Column 13011198',
        article: '13011198',
        manufacturer: 'Hawach',
        cas: null,
        packaging: '1 pcs',
        product_group: 'Колонки',
        quantity: '1',
        unit_price: '3200.00',
        quantity_basis: 'package',
        price_basis: 'package',
        draft_quantity: '1',
        draft_unit_price: '3200.00',
        currency: 'CNY',
        delivery_days: 28,
        page: 1,
        match_status: 'missing',
        catalog_action_suggested: 'product',
        catalog_packaging: '1 pcs',
        candidates: [],
        nomenclature_id: null,
        packing_id: null,
        currency_id: 'cny',
        source_request_item_id: null,
        unit_price_rub: null,
      },
      {
        name: 'Existing Item New Pack',
        article: 'EX-1',
        manufacturer: 'Hawach',
        cas: null,
        packaging: '5 pcs',
        product_group: 'Колонки',
        quantity: '1',
        unit_price: '5330.00',
        quantity_basis: 'package',
        price_basis: 'package',
        draft_quantity: '1',
        draft_unit_price: '5330.00',
        currency: 'CNY',
        delivery_days: 10,
        page: 1,
        match_status: 'matched',
        catalog_action_suggested: 'packing',
        catalog_packaging: '5 pcs',
        candidates: [],
        nomenclature_id: 'nom-1',
        packing_id: null,
        currency_id: 'cny',
        source_request_item_id: null,
        unit_price_rub: null,
      },
    ],
  };

  vi.mocked(api).mockImplementation(async (path) => {
    if (path.startsWith('/currencies')) return { items: [{ id: 'cny', code: 'CNY' }] };
    if (path.startsWith('/ai/quote-choices'))
      return { product_group: ['Колонки'], storage_temperature: [], transport_hazard: [] };
    if (path.endsWith('/review')) return { version: 2, quote_number: 'Q-1' };
    return { items: [], total: 0 };
  });

  const saved = vi.fn();
  render(
    <MemoryRouter>
      <QuoteSheetEditor
        requestId="req-1"
        initialDraft={document}
        onClose={vi.fn()}
        onSaved={saved}
      />
    </MemoryRouter>,
  );

  // Both rows are marked for creation immediately with ZERO clicks!
  expect(await screen.findByText(/Новый товар и фасовка · 1 pcs/)).toBeVisible();
  expect(screen.getByText(/Новая фасовка · 5 pcs/)).toBeVisible();
  expect(screen.queryByText(/Укажите товар, фасовку/)).not.toBeInTheDocument();

  // Posting succeeds right away without clicking "+ Создать номенклатуру" on every row.
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить и провести' }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(api).toHaveBeenCalledWith(
    '/ai/requests/req-1/jobs/job-1/files/file-1/review',
    expect.objectContaining({
      body: expect.objectContaining({
        action: 'post',
        draft: expect.objectContaining({
          rows: [
            expect.objectContaining({ catalog_action: 'product' }),
            expect.objectContaining({ catalog_action: 'packing' }),
          ],
        }),
      }),
    }),
  );
});

it('provides a ChatGPT-like workspace with persistent history and sticky web search', async () => {
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path === '/ai/history') {
      return {
        items: [
          {
            id: 'thread-old',
            date: new Date().toISOString(),
            messages: [
              { role: 'user', content: 'Старый сохранённый вопрос' },
              { role: 'assistant', content: 'Старый ответ из истории' },
            ],
          },
        ],
        limited: false,
      };
    }
    if (path === '/ai/chat' && options?.method === 'POST') {
      return {
        thread_id: 'thread-new',
        answer: 'Актуальный ответ с **Markdown** [1]',
        sources: [{ label: '[1] ЦБ РФ · cbr.ru', href: 'https://cbr.ru/', external: true }],
      };
    }
    return { items: [], total: 0 };
  });

  render(
    <MemoryRouter>
      <AiWorkspace />
    </MemoryRouter>,
  );

  // Saved history loads automatically in the sidebar.
  expect(await screen.findByText('Старый сохранённый вопрос')).toBeVisible();

  // Web search pill defaults ON in free AI workspace and stays ON after sending.
  const webButton = screen.getByRole('button', { name: /Поиск в интернете: Вкл/ });
  expect(webButton).toHaveAttribute('aria-pressed', 'true');

  fireEvent.change(screen.getByLabelText('Сообщение ИИ-ассистенту'), {
    target: { value: 'Курс доллара ЦБ сегодня' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));

  expect(await screen.findByText(/Актуальный ответ с/)).toBeVisible();
  expect(screen.getByRole('link', { name: '[1] ЦБ РФ · cbr.ru' })).toHaveAttribute(
    'href',
    'https://cbr.ru/',
  );
  // Web search stays ON for follow-up turns!
  expect(screen.getByRole('button', { name: /Поиск в интернете: Вкл/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  // Request was sent with scope='general' and web_search=true.
  expect(api).toHaveBeenCalledWith(
    '/ai/chat',
    expect.objectContaining({
      method: 'POST',
      body: expect.objectContaining({
        scope: 'general',
        context_id: 'owner',
        web_search: true,
      }),
    }),
  );

  // Switching to CRM mode defaults web search OFF so CRM questions are NOT hijacked to web search.
  fireEvent.click(screen.getByRole('button', { name: /По данным CRM/ }));
  expect(screen.getByRole('button', { name: /Поиск в интернете: Выкл/ })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  fireEvent.change(screen.getByLabelText('Сообщение ИИ-ассистенту'), {
    target: { value: 'Какие заявки сейчас в работе?' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith(
      '/ai/chat',
      expect.objectContaining({
        method: 'POST',
        body: expect.objectContaining({
          scope: 'desk',
          context_id: 'owner',
        }),
      }),
    ),
  );
  const lastCallBody = vi.mocked(api).mock.calls.at(-1)?.[1]?.body as Record<string, unknown>;
  expect(lastCallBody.web_search).toBeUndefined();
});
