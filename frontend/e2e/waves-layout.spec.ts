import { expect, test, type Page } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

function makeWave(
  id: string,
  number: string,
  kind: 'plan' | 'work',
  close: string,
  departure: string,
  arrival: string,
) {
  return {
    id,
    number,
    kind,
    version: 1,
    status: kind === 'plan' ? 'planned' : 'assembling',
    supplier_name: 'Тестовый поставщик с длинным названием для мобильной проверки',
    route: 'Тестовый маршрут',
    requests: 0,
    hidden_requests: 0,
    requests_without_proposal: 0,
    plan_number: null,
    planned_quantity: '5',
    close_date: close,
    close_week: 49,
    departure_date: departure,
    departure_week: 50,
    arrival_date: arrival,
    arrival_week: 51,
    archived: false,
    forecasts: [],
    working_waves: [],
    allocations: [],
  };
}

const late = makeWave(
  'late',
  'Тестовая плановая 2',
  'plan',
  '2026-11-26',
  '2026-12-08',
  '2027-01-19',
);
const early = makeWave(
  'early',
  'Тестовая плановая 1',
  'plan',
  '2026-11-30',
  '2026-12-07',
  '2026-12-14',
);
const working = makeWave(
  'working',
  'Тестовая рабочая',
  'work',
  '2026-12-01',
  '2026-12-27',
  '2027-02-09',
);
const archived = { ...early, id: 'archived', number: 'Тестовая архивная', archived: true };
const waves = [late, working, early];

async function mockWaves(page: Page, canCreate = true) {
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/api/v1/auth/me':
        return route.fulfill({
          json: {
            session: 'waves-test',
            csrf_token: 'test',
            user: { id: 'waves-test', name: 'Тестовый сотрудник' },
            permissions: { 'requests.read': 'all', ...(canCreate ? { 'waves.write': 'all' } : {}) },
          },
        });
      case '/api/v1/events':
        return route.fulfill({ contentType: 'text/event-stream', body: ': test\n\n' });
      case '/api/v1/waves/board':
        return route.fulfill({
          json: { items: waves, basis: 'Сводка по волнам', amounts: false, profitability: false },
        });
      case '/api/v1/waves':
        return route.fulfill({
          json: { items: url.searchParams.has('archived') ? [archived] : waves },
        });
      case '/api/v1/waves/positions':
        return route.fulfill({ json: { items: [], waves: [], total: 0, statuses: {} } });
      default: {
        const wave = waves.find((item) => url.pathname === `/api/v1/waves/${item.id}`);
        return route.fulfill({ json: wave ?? { items: [], total: 0, unread: 0, value: null } });
      }
    }
  });
}

test('opens a vertical list on phones and keeps filtering, sorting and wave actions', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile);
  await mockWaves(page);
  await page.addInitScript(() => localStorage.setItem('waves:view', 'table'));
  await page.goto('/waves');

  const views = page.getByRole('group', { name: 'Представление волн' });
  await expect(views.getByRole('button', { name: 'Список' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(views.getByRole('button', { name: 'Таблица' })).toHaveCount(0);
  const list = page.getByRole('region', { name: 'Список волн' });
  const entries = list.getByRole('listitem');
  const supplierFilter = page.getByRole('combobox', { name: 'Фильтр доски: поставщик' });
  await expect(supplierFilter).toHaveCSS('font-size', '16px');
  await expect(supplierFilter).toHaveCSS('min-height', '44px');
  await expect(entries).toHaveCount(3);
  await expect(entries.first()).toContainText(early.number);
  await expect(entries.first()).toContainText('Прибытие: 14 декабря 2026');
  await expect(entries.first()).toContainText('Плановая');
  await expect(page.getByRole('region', { name: 'Доска волн' })).toHaveCount(0);

  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 740 });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
      .toBeLessThanOrEqual(1);
    await expect(entries.first().getByRole('button')).toBeInViewport();
  }

  await list.getByRole('button', { name: 'Рабочие', exact: true }).click();
  await expect(entries).toHaveCount(1);
  await expect(entries.first()).toContainText(working.number);
  await list.getByRole('button', { name: 'Плановые', exact: true }).click();
  await list.getByLabel('Сортировать по').selectOption('close');
  await expect(entries.first()).toContainText(late.number);
  await entries.first().getByRole('button').click();
  const dialog = page.getByRole('dialog', { name: `Волна ${late.number}` });
  await expect(dialog.getByRole('button', { name: 'В архив' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Закрыть' }).click();

  await views.getByRole('button', { name: 'Архив' }).click();
  await expect(page.getByRole('button', { name: archived.number })).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);
  await views.getByRole('button', { name: 'Позиции' }).click();
  await expect(page.getByLabel('Поиск по позициям волн')).toBeVisible();
  await views.getByRole('button', { name: 'Список' }).click();
  await expect(list).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('waves:view'))).toBe('table');
});

test('keeps the month board and the table on desktop', async ({ page, isMobile }) => {
  test.skip(isMobile);
  await mockWaves(page, false);
  await page.goto('/waves');

  const views = page.getByRole('group', { name: 'Представление волн' });
  await expect(views.getByRole('button', { name: 'Доска' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  const board = page.getByRole('region', { name: 'Доска волн' });
  await expect(board.getByText('Декабрь 2026', { exact: true })).toBeVisible();
  await expect(board.getByText('Февраль 2027', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Новая волна' })).toHaveCount(0);

  await views.getByRole('button', { name: 'Таблица' }).click();
  await expect(page.getByRole('table')).toBeVisible();
  await expect(page.getByRole('row', { name: new RegExp(early.number) })).toBeVisible();
});
