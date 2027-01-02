import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StockCatalog } from '../pages/StockCatalog';
import { useAuth } from '../app/Auth';
import { ApiError, api, download } from '../lib/api';
import { useApi } from '../lib/hooks';

vi.mock('../app/Auth', () => ({ useAuth: vi.fn() }));
vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  api: vi.fn(),
  download: vi.fn(),
}));
vi.mock('../lib/hooks', () => ({ useApi: vi.fn(), useDebounced: (value: string) => value }));
const AT = '2026-11-20T10:00:00+00:00';
const refresh = vi.fn();
const publicRow = {
  id: 'product:5g',
  name: 'Вымышленный реактив',
  article: '000123',
  cas: '50-00-0',
  manufacturer: 'Demo Brand',
  purity: '99%',
  packaging: '5 g',
  availability: 'in_stock',
  checked_at: AT,
  offers: [
    {
      source: 'demo',
      source_name: 'Тестовый поставщик',
      offer_id: 'offer',
      catalog_number: 'SRC-1',
      pack: '5 g',
      quantity: 3,
      match: 'exact_pack',
      seen_at: AT,
      valid_until: '2099-01-01T00:00:00+00:00',
      url: 'https://supplier.test/stock',
    },
  ],
};

function signIn(permissions: string[]) {
  vi.mocked(useAuth).mockReturnValue({
    can: (code: string) => permissions.includes(code),
  } as ReturnType<typeof useAuth>);
}

beforeEach(() => {
  vi.clearAllMocks();
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
  signIn(['catalog.read', 'clients.read', 'exports.download']);
  vi.mocked(download).mockResolvedValue(undefined);
  vi.mocked(useApi).mockImplementation((path) => {
    const params = new URLSearchParams(path?.split('?')[1]);
    const review = params.get('mode') === 'review';
    return {
      loading: false,
      error: undefined,
      refresh,
      data: {
        as_of: AT,
        items: [
          {
            ...publicRow,
            ...(review ? { availability: 'unknown', fresh: false } : {}),
            ...(params.has('cursor') ? { id: 'product:other', name: 'Следующая позиция' } : {}),
          },
        ],
        next_cursor: params.has('cursor') ? null : 'cursor-next',
        has_more: !params.has('cursor'),
        can_review: true,
        sources: [
          {
            id: 'demo',
            name: 'Тестовый поставщик',
            status: 'supported',
            reason: '',
            last_check: {
              checked_at: AT,
              refused: 'robots',
              errors: 2,
              complete: false,
              offers: 0,
              matched: 0,
            },
          },
          {
            id: 'manual',
            name: 'Ручная проверка',
            status: 'review_only',
            reason: 'manufacturer_and_article_require_manager_review',
          },
          {
            id: 'offline',
            name: 'Недоступный источник',
            status: 'temporarily_unavailable',
            reason: '',
            last_check: { incomplete: 'no_verified_public_stock_evidence', complete: false },
          },
        ],
      },
    } as ReturnType<typeof useApi>;
  });
});

function open() {
  render(
    <MemoryRouter>
      <StockCatalog />
    </MemoryRouter>,
  );
}

function details() {
  fireEvent.click(screen.getByRole('button', { name: publicRow.name }));
  return within(screen.getByRole('dialog', { name: publicRow.name }));
}

describe('stock catalogue', () => {
  it('loads similarity suggestions only on demand for a disputed internal offer', async () => {
    const listMock = vi.mocked(useApi).getMockImplementation()!;
    vi.mocked(useApi).mockImplementation((path) => {
      if (path === '/stock-catalog/match-suggestions?offer_id=unresolved') {
        return {
          loading: false,
          error: undefined,
          refresh,
          data: {
            items: [
              {
                product_id: 'candidate',
                article: 'A1234',
                name: 'Возможная карточка',
                score: 0.91,
                pack_match: true,
                packaging: ['5 g'],
              },
            ],
          },
        };
      }
      const state = listMock(path);
      if (path?.includes('mode=review')) {
        const data = state.data as { items: (typeof publicRow)[] };
        return { ...state, data: { ...data, items: [{ ...data.items[0], id: 'unresolved' }] } };
      }
      return state;
    });
    open();
    fireEvent.click(screen.getByRole('button', { name: 'На проверке менеджера' }));
    const dialog = details();
    fireEvent.click(dialog.getByRole('button', { name: 'Найти похожие карточки' }));
    expect(await dialog.findByText('Возможная карточка')).toBeVisible();
    expect(dialog.getByText('A1234 · сходство 91%')).toBeVisible();
    expect(api).not.toHaveBeenCalled();
  });

  it('shows exact packaging and internal source evidence without prices', () => {
    open();
    expect(screen.getByRole('heading', { name: 'Каталог наличия' })).toBeInTheDocument();
    expect(screen.getByText('000123')).toBeInTheDocument();
    expect(screen.getAllByText('5 g')).toHaveLength(1);
    const row = details();
    expect(row.getByText('Остаток источника: 3')).toBeVisible();
    expect(row.getByRole('link', { name: 'Открыть источник' })).toHaveAttribute(
      'href',
      'https://supplier.test/stock',
    );
    expect(screen.queryByText('Цена')).not.toBeInTheDocument();
  });

  it('exports all filtered results at the selected snapshot, never just the current cursor', async () => {
    open();
    fireEvent.change(screen.getByRole('textbox', { name: 'Поиск по наличию' }), {
      target: { value: '000123' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Производитель' }), {
      target: { value: 'Demo Brand' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'Источник наличия' }), {
      target: { value: 'demo' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Далее' }));
    expect(screen.getByText('Страница 2')).toBeInTheDocument();
    const listPath = vi.mocked(useApi).mock.calls.at(-1)?.[0];
    const listParams = new URLSearchParams(listPath?.split('?')[1]);
    expect(listParams.get('cursor')).toBe('cursor-next');
    expect(listParams.get('as_of')).toBe(AT);
    fireEvent.click(screen.getByRole('button', { name: 'Excel для клиента' }));
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    const [exportPath] = vi.mocked(download).mock.calls[0];
    const params = new URLSearchParams(exportPath.split('?')[1]);
    expect(params.get('audience')).toBe('client');
    expect(params.get('q')).toBe('000123');
    expect(params.get('brand')).toBe('Demo Brand');
    expect(params.get('source')).toBe('demo');
    expect(params.get('as_of')).toBe(AT);
    expect(params.has('cursor')).toBe(false);
  });

  it('keeps review a manager workflow and offers only the internal file', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'На проверке менеджера' }));
    fireEvent.click(screen.getByRole('button', { name: 'Как проверить' }));
    expect(screen.getByText('Сначала проверьте товар и фасовку')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Номенклатуру' })).toHaveAttribute('href', '/catalog');
    expect(screen.getByText(/Создание карточки само не свяжет предложение/)).toBeInTheDocument();
    expect(screen.getByText(/Химические решения \(ЦСДБ\)/)).toBeInTheDocument();
    expect(screen.getByText('Требует проверки')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Excel для клиента' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Внутренний Excel' })).toBeInTheDocument();
  });

  it('shows refused and incomplete source checks without implying successful availability', () => {
    open();
    fireEvent.click(screen.getByText('Состояние источников'));
    expect(
      screen.getByText('Доступ ограничен: Автоматическая проверка запрещена источником'),
    ).toBeVisible();
    expect(screen.getByText('Ошибок: 2')).toBeVisible();
    expect(screen.getByText('Предложений: 0. Сопоставлено: 0')).toBeVisible();
    expect(screen.getByText('Проверка менеджером')).toBeVisible();
    expect(screen.getByText('Временно недоступен')).toBeVisible();
    expect(screen.getByText('Производитель и артикул требуют проверки менеджером')).toBeVisible();
    expect(
      screen.getByText('Проверка не завершена: Нет подтверждения наличия на открытых страницах'),
    ).toBeVisible();
    expect(screen.queryByText('Проверка завершена')).not.toBeInTheDocument();
  });

  it('shows current crawl coverage and review counts before the whole run finishes', () => {
    const sample = vi.mocked(useApi).getMockImplementation()!('/stock-catalog');
    vi.mocked(useApi).mockReturnValue({
      ...sample,
      data: {
        ...(sample.data as Record<string, unknown>),
        sources: [
          {
            id: 'skygen',
            name: 'Скайклад',
            status: 'supported',
            reason: '',
            last_check: {
              running: true,
              complete: false,
              checked_at: null,
              started_at: AT,
              pending_pages: 420,
              offers: 30,
              matched: 2,
              stored_offers: 28,
              fresh_offers: 27,
              exact_packagings: 2,
              pending_review: 26,
            },
          },
        ],
      },
    });
    open();
    fireEvent.click(screen.getByText('Состояние источников'));
    expect(screen.getByText('Идёт обход источников. В очереди страниц: 420')).toBeVisible();
    expect(
      screen.getByText('Сохранено предложений: 28. Свежих: 27. Точных фасовок: 2. На проверке: 26'),
    ).toBeVisible();
    expect(screen.getByText(/^Текущий обход начат:/)).toBeVisible();
    expect(screen.queryByText('Проверка ещё не выполнялась')).not.toBeInTheDocument();
    expect(screen.queryByText('Проверка не завершена')).not.toBeInTheDocument();
    expect(screen.queryByText('Проверка завершена')).not.toBeInTheDocument();
  });

  it('shows a frequent stock refresh separately from incomplete catalogue coverage', () => {
    const sample = vi.mocked(useApi).getMockImplementation()!('/stock-catalog');
    vi.mocked(useApi).mockReturnValue({
      ...sample,
      data: {
        ...(sample.data as Record<string, unknown>),
        sources: [
          {
            id: 'chimmed',
            name: 'Химмед',
            status: 'supported',
            reason: '',
            last_check: {
              checked_at: AT,
              complete: false,
              offers: 18800,
              matched: 5680,
              refresh: {
                running: true,
                checked_at: null,
                started_at: AT,
                pending_pages: 20,
                pages: 2,
                offers: 5,
                withdrawn: 15,
                interval_hours: 2,
                fresh_hours: 6,
                scope: 'known_stock',
                complete: false,
              },
            },
          },
        ],
      },
    });
    open();
    fireEvent.click(screen.getByText('Состояние источников'));
    expect(screen.getByText(/Перепроверка известного наличия — каждые 2 ч/)).toBeVisible();
    expect(screen.getByText(/Подтверждение действует не более 6 ч/)).toBeVisible();
    expect(screen.getByText('Идёт перепроверка остатков. В очереди страниц: 20')).toBeVisible();
    expect(
      screen.getByText(
        'Перепроверено страниц: 2. Подтверждено предложений: 5. Снято подтверждений: 15',
      ),
    ).toBeVisible();
    expect(screen.getByText('Предложений: 18800. Сопоставлено: 5680')).toBeVisible();
    expect(screen.getByText('Проверка не завершена')).toBeVisible();
    expect(screen.queryByText('Проверка завершена')).not.toBeInTheDocument();
  });

  it('distinguishes paused stock checks from historical source observations', () => {
    const sample = vi.mocked(useApi).getMockImplementation()!('/stock-catalog');
    vi.mocked(useApi).mockReturnValue({
      ...sample,
      data: {
        ...(sample.data as Record<string, unknown>),
        sources: [
          {
            id: 'paused',
            name: 'Поставщик',
            status: 'supported',
            reason: '',
            stock_enabled: false,
            stock_mode: 'paused',
            last_check: { checked_at: AT, running: true, refused: 'captcha' },
          },
        ],
      },
    });
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Состояние источников' }));
    expect(screen.getByText('Приостановлен')).toBeVisible();
    expect(screen.getByText(/^Предыдущая проверка:/)).toBeVisible();
    expect(screen.queryByText(/^Идёт обход источников/)).not.toBeInTheDocument();
    expect(screen.queryByText(/CAPTCHA/)).not.toBeInTheDocument();
  });

  it('hides source data, review and internal download without counterparty rights', () => {
    signIn(['catalog.read', 'exports.download']);
    open();
    expect(screen.queryByRole('button', { name: 'На проверке менеджера' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Внутренний Excel' })).not.toBeInTheDocument();
    expect(details().queryByText('Источников: 1')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Источник наличия' })).not.toBeInTheDocument();
    expect(vi.mocked(useApi).mock.calls.at(-1)?.[0]).toContain('audience=client');
  });

  it('does not fetch the catalogue without catalog.read or offer exports without exports.download', () => {
    signIn([]);
    open();
    expect(screen.getByText('Каталог недоступен')).toBeInTheDocument();
    expect(vi.mocked(useApi).mock.calls.at(-1)?.[0]).toBeNull();
  });

  it.each([false, true])(
    'shows a failed load without empty or cached stock when cached data exists: %s',
    (hasCachedData) => {
      const cached = vi.mocked(useApi).getMockImplementation()!('/stock-catalog');
      vi.mocked(useApi).mockReturnValue({
        ...cached,
        data: hasCachedData ? cached.data : undefined,
        loading: false,
        error: new ApiError(503, 'SITE_UNAVAILABLE', 'Каталог сайта временно недоступен'),
      });
      open();

      expect(screen.getByRole('alert')).toHaveTextContent('Каталог сайта временно недоступен');
      expect(screen.getByText('Не удалось загрузить наличие')).toBeVisible();
      expect(screen.queryByText('Загрузка наличия')).not.toBeInTheDocument();
      expect(screen.queryByText('Позиций в наличии нет')).not.toBeInTheDocument();
      expect(screen.queryByText('000123')).not.toBeInTheDocument();
      expect(screen.queryByRole('table')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Назад' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Далее' })).not.toBeInTheDocument();
      expect(screen.queryByText('Состояние источников')).not.toBeInTheDocument();
      expect(screen.queryByText(/^Срез:/)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Excel для клиента' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Внутренний Excel' })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
      expect(refresh).toHaveBeenCalledOnce();
      expect(download).not.toHaveBeenCalled();
    },
  );

  it('explains a failed export and keeps unsafe supplier links inert', async () => {
    vi.mocked(download).mockRejectedValueOnce(new Error('Сайт не отвечает'));
    publicRow.offers[0].url = 'javascript:alert(1)';
    try {
      open();
      const row = details();
      expect(row.queryByRole('link', { name: 'Открыть источник' })).not.toBeInTheDocument();
      fireEvent.click(row.getByRole('button', { name: 'Закрыть' }));
      fireEvent.click(screen.getByRole('button', { name: 'Excel для клиента' }));
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Сайт не отвечает'));
    } finally {
      publicRow.offers[0].url = 'https://supplier.test/stock';
    }
  });

  it('previews individual choices from different pages and applies the same verified scope', async () => {
    signIn(['catalog.read', 'catalog.write', 'clients.read']);
    vi.mocked(api)
      .mockResolvedValueOnce({
        selected: 2,
        eligible: 1,
        skipped: 1,
        created: 1,
        existing: 0,
        queued: 0,
        issues: [{ id: 'product:other', reason: 'Не подтверждён артикул' }],
        preview_token: 'verified-scope',
      })
      .mockResolvedValueOnce({
        selected: 2,
        eligible: 1,
        skipped: 1,
        created: 1,
        existing: 0,
        queued: 1,
        issues: [],
      });
    open();
    fireEvent.click(screen.getByRole('checkbox', { name: /Вымышленный реактив/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Далее' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Следующая позиция/ }));
    expect(screen.getByText('Выбрано: 2')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Добавить в каталог сайта' }));
    expect(await screen.findByText('Не подтверждён артикул')).toBeVisible();
    const scope = {
      mode: 'catalog',
      q: '',
      source: '',
      brand: '',
      as_of: AT,
      selection: 'selected',
      ids: ['product:5g', 'product:other'],
      excluded_ids: [],
    };
    expect(api).toHaveBeenNthCalledWith(1, '/stock-catalog/import/preview', {
      method: 'POST',
      body: scope,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить добавление' }));
    expect(await screen.findByRole('heading', { name: 'Результат добавления' })).toBeVisible();
    expect(screen.getByText('В очереди отправки на сайт')).toBeVisible();
    expect(api).toHaveBeenNthCalledWith(2, '/stock-catalog/import', {
      method: 'POST',
      key: expect.any(String),
      body: { ...scope, preview_token: 'verified-scope' },
    });
  });

  it('explains how to recheck a supplier offer that is blocked from publishing', async () => {
    signIn(['catalog.read', 'catalog.write', 'clients.read']);
    vi.mocked(api).mockResolvedValueOnce({
      selected: 1,
      eligible: 0,
      skipped: 1,
      created: 0,
      existing: 0,
      queued: 0,
      issues: [
        {
          id: 'product:5g',
          article: '000123',
          reason: 'Нужно обновить данные позиции у поставщика перед публикацией',
        },
      ],
    });
    open();
    fireEvent.click(screen.getByRole('button', { name: 'На проверке менеджера' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Вымышленный реактив/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Добавить в каталог сайта' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Добавить в каталог сайта' }));
    expect(await dialog.findByRole('link', { name: 'Открыть источник' })).toHaveAttribute(
      'href',
      'https://supplier.test/stock',
    );
    expect(dialog.getByText(/«Проверить сейчас»/)).toBeVisible();
    expect(
      dialog.queryByRole('button', { name: 'Подтвердить добавление' }),
    ).not.toBeInTheDocument();
  });

  it('selects all matching pages, allows exclusions and clears selection when filters change', async () => {
    signIn(['catalog.read', 'catalog.write', 'clients.read']);
    vi.mocked(api).mockResolvedValueOnce({
      selected: 71,
      eligible: 55,
      skipped: 16,
      created: 50,
      existing: 5,
      queued: 0,
      issues: [],
      preview_token: 'filter-scope',
    });
    open();
    fireEvent.change(screen.getByRole('textbox', { name: 'Производитель' }), {
      target: { value: 'Demo Brand' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Выбрать все' }));
    expect(screen.getByText('Все по фильтрам')).toBeVisible();
    const checkbox = screen.getByRole('checkbox', { name: /Вымышленный реактив/ });
    expect(checkbox).toBeChecked();
    fireEvent.click(checkbox);
    expect(checkbox).not.toBeChecked();
    expect(screen.getByText('Все по фильтрам · исключено 1')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Далее' }));
    expect(screen.getByRole('checkbox', { name: /Следующая позиция/ })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Добавить в каталог сайта' }));
    expect(await screen.findByText('71')).toBeVisible();
    expect(api).toHaveBeenCalledWith('/stock-catalog/import/preview', {
      method: 'POST',
      body: {
        mode: 'catalog',
        q: '',
        source: '',
        brand: 'Demo Brand',
        as_of: AT,
        selection: 'all',
        ids: [],
        excluded_ids: ['product:5g'],
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Поиск по наличию' }), {
      target: { value: 'Новое значение' },
    });
    expect(screen.getByText('Выбрано: 0')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Добавить в каталог сайта' })).toBeDisabled();
  });

  it('shows published and failed results separately once site delivery has a batch', async () => {
    signIn(['catalog.read', 'catalog.write', 'clients.read']);
    const listMock = vi.mocked(useApi).getMockImplementation()!;
    vi.mocked(useApi).mockImplementation((path) =>
      path === '/stock-catalog/import/job-id'
        ? {
            loading: false,
            error: undefined,
            data: { pending: 0, published: 1, failed: 1 },
            refresh,
          }
        : listMock(path),
    );
    const result = {
      selected: 2,
      eligible: 2,
      skipped: 0,
      created: 2,
      existing: 0,
      queued: 2,
      issues: [],
    };
    vi.mocked(api)
      .mockResolvedValueOnce({ ...result, preview_token: 'batch-scope' })
      .mockResolvedValueOnce({ ...result, batch_id: 'job-id' });
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Выбрать все' }));
    fireEvent.click(screen.getByRole('button', { name: 'Добавить в каталог сайта' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить добавление' }));
    const report = within(await screen.findByRole('dialog', { name: 'Результат добавления' }));
    expect(report.getByText('Опубликовано на сайте').nextElementSibling).toHaveTextContent('1');
    expect(report.getByText('Ошибок отправки').nextElementSibling).toHaveTextContent('1');
    expect(report.queryByText('В очереди отправки на сайт')).not.toBeInTheDocument();
  });
});
