import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { AssistantDock } from '../components/assistant/AssistantDock';
import { api } from '../lib/api';
import type { components } from '../lib/api-schema';

vi.mock('../app/Auth', () => ({
  useAuth: () => ({ session: { user: { id: 'manager' } } }),
}));
vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  api: vi.fn(),
}));

beforeEach(() => vi.resetAllMocks());

function openDock(canRecognizeQuotes = false) {
  render(
    <MemoryRouter initialEntries={['/requests/request-1']}>
      <AssistantDock canRecognizeQuotes={canRecognizeQuotes} />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'ИИ-ассистент' }));
}

function send(question: string) {
  fireEvent.change(screen.getByRole('textbox', { name: 'Вопрос ИИ-ассистенту' }), {
    target: { value: question },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
}

it('keeps desk and request conversations available when switching or minimizing the dock', async () => {
  vi.mocked(api).mockImplementation(async (_path, options) => {
    const body = options?.body as components['schemas']['AssistantChatInput'];
    return {
      answer: body.scope === 'desk' ? 'Ответ по CRM' : 'Ответ по заявке',
      sources: [
        { label: 'Каталог', href: '/catalog' },
        { label: 'КП и счета', href: '/requests/request-1?tab=documents' },
        { label: 'Посторонняя ссылка', href: 'https://example.com' },
      ],
    };
  });
  openDock();
  expect(screen.queryByRole('link', { name: 'Разобрать КП' })).not.toBeInTheDocument();
  send('Что запросил клиент?');
  expect(await screen.findByText('Ответ по заявке')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Каталог' })).toHaveAttribute('href', '/catalog');
  expect(screen.getByRole('link', { name: 'КП и счета' })).toHaveAttribute(
    'href',
    '/requests/request-1?tab=documents',
  );
  expect(screen.queryByRole('link', { name: 'Посторонняя ссылка' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Вся CRM' }));
  expect(screen.getByText('Ответ по заявке')).not.toBeVisible();
  send('Какие заявки в работе?');
  expect(await screen.findByText('Ответ по CRM')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Свернуть ассистента' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'ИИ-ассистент' }));
  expect(screen.getByText('Ответ по CRM')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Текущая заявка' }));
  expect(screen.getByText('Ответ по заявке')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Новый диалог' }));
  expect(screen.queryByText('Ответ по заявке')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Какие позиции запросил клиент?' }));
  expect(screen.getByRole('textbox', { name: 'Вопрос ИИ-ассистенту' })).toHaveValue(
    'Какие позиции запросил клиент?',
  );
});

it('restores a canceled question and ignores an old response after resubmission', async () => {
  type Reply = components['schemas']['AssistantChatReply'];
  let first!: (reply: Reply) => void;
  let second!: (reply: Reply) => void;
  vi.mocked(api)
    .mockImplementationOnce(
      () =>
        new Promise<Reply>((resolve) => {
          first = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise<Reply>((resolve) => {
          second = resolve;
        }),
    );
  openDock();
  send('Каков срок поставки?');
  const firstSignal = vi.mocked(api).mock.calls[0][1]?.signal;
  fireEvent.click(screen.getByRole('button', { name: 'Остановить' }));
  expect(firstSignal?.aborted).toBe(true);
  expect(screen.getByRole('textbox', { name: 'Вопрос ИИ-ассистенту' })).toHaveValue(
    'Каков срок поставки?',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
  first({ answer: 'Устаревший ответ', sources: [] });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Остановить' })).toBeVisible());
  expect(screen.queryByText('Устаревший ответ')).not.toBeInTheDocument();
  second({ answer: 'Актуальный ответ', sources: [] });
  expect(await screen.findByText('Актуальный ответ')).toBeVisible();
});

it('offers the quote recognition shortcut to staff with procurement access', () => {
  openDock(true);
  const link = screen.getByRole('link', { name: 'Разобрать КП' });
  expect(link).toHaveAttribute('href', '/supplier-quotes');
  fireEvent.click(link);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('restores a private conversation and sends only the explicit web query', async () => {
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/ai/history'
      ? {
          items: [
            {
              id: 'thread',
              date: '2026-12-20T10:00:00Z',
              messages: [
                { role: 'user', content: 'Первый вопрос' },
                { role: 'assistant', content: 'Данные CRM' },
              ],
            },
          ],
        }
      : {
          answer: 'Поиск завершён',
          sources: [
            { label: 'Открытый источник', href: 'https://example.org/info', external: true },
          ],
        },
  );
  openDock();
  fireEvent.click(screen.getByRole('button', { name: 'История' }));
  fireEvent.click(await screen.findByText('Первый вопрос'));
  expect(screen.getByText('Данные CRM')).toBeVisible();
  send('Найди в интернете официальный реестр');
  expect(await screen.findByText('Открытый источник')).toHaveAttribute(
    'href',
    'https://example.org/info',
  );
  expect(vi.mocked(api).mock.calls.at(-1)?.[1]?.body).toMatchObject({
    thread_id: 'thread',
    web_search: true,
    messages: [{ role: 'user', content: 'Найди в интернете официальный реестр' }],
  });
});

it('passes page_path and shows contextual section subtitle across CRM pages', async () => {
  vi.mocked(api).mockResolvedValue({
    answer: 'Активные волны показаны',
    sources: [{ label: 'Волны', href: '/waves' }],
  });
  render(
    <MemoryRouter initialEntries={['/waves']}>
      <AssistantDock canRecognizeQuotes={false} />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'ИИ-ассистент' }));
  expect(screen.getByText('Контекст раздела «Волны поставок»')).toBeVisible();
  send('Какие волны сейчас активны?');
  expect(await screen.findByText('Активные волны показаны')).toBeVisible();
  expect(vi.mocked(api).mock.calls.at(-1)?.[1]?.body).toMatchObject({
    scope: 'desk',
    page_path: '/waves',
  });
});
