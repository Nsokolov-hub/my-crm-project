import { expect, test, type Page } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

const batch = {
  id: 'customs-test',
  title: 'Поставка лабораторных стандартов',
  version: 1,
  created_at: '2026-12-28T06:00:00Z',
  status: 'review_required',
  stage: 'draft',
  import_status: 'completed',
  source_filename: 'Перечень товаров.xlsx',
  origin: { kind: 'file' },
  total: 95,
  reviewed: 72,
  conflicts: 8,
  checked: 80,
  queued: 10,
  processing: 5,
  failed: 0,
  columns: ['row_number', 'name_ru', 'article', 'cas'],
};
const detail = {
  ...batch,
  field_labels: {
    row_number: '№',
    name_ru: 'Название',
    name_en: 'Название EN',
    manufacturer: 'Производитель',
    article: 'Артикул',
    cas: 'CAS',
    packaging: 'Фасовка',
    quantity: 'Количество',
    description: 'Описание',
    formula: 'Формула',
    image: 'Фото',
  },
  rows: Array.from({ length: 95 }, (_, index) => ({
    id: `row-${index}`,
    version: 1,
    position: index + 1,
    fields: {
      row_number: String(index + 1),
      name_ru: index === 0 ? 'Л-Аргинин, стандарт' : `Стандарт химического вещества ${index + 1}`,
      name_en: 'Reference standard',
      manufacturer: 'USP',
      article: `REF-${index + 100}`,
      cas: '74-79-3',
      packaging: '100 мг',
      quantity: '1',
    },
    original: { label: 'Лист 1', row: index + 1, fields: {} },
    sources: [],
    issues:
      index < 8
        ? [
            {
              code: 'cas',
              field: 'cas',
              message: 'Необходимо проверить идентификатор',
              severity: 'conflict',
            },
          ]
        : [],
    suggestions: [],
    history: [],
    review_status: index >= 23 ? 'reviewed' : 'draft',
    check_status: 'completed',
  })),
};

async function mockCustoms(page: Page, empty: boolean) {
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/api/v1/auth/me':
        return route.fulfill({
          json: {
            session: 'customs-layout',
            csrf_token: 'test',
            user: { id: 'qa', name: 'QA Проверка' },
            permissions: {
              'ai.use': 'own',
              'catalog.read': 'all',
              'catalog.write': 'all',
              'files.upload': 'all',
              'exports.download': 'all',
            },
          },
        });
      case '/api/v1/events':
        return route.fulfill({ contentType: 'text/event-stream', body: ': test\n\n' });
      case '/api/v1/ai/customs':
        return route.fulfill({ json: { items: empty ? [] : [batch], has_more: false } });
      case '/api/v1/ai/customs/customs-test':
        return route.fulfill({ json: detail });
      case '/api/v1/ai/customs/sources':
        return route.fulfill({ json: { items: [{ id: 'req-1', name: 'Заявка №1' }] } });
      default:
        return route.fulfill({ json: { items: [], total: 0, unread: 0 } });
    }
  });
}

test('empty customs workspace has one clear library and working creation shortcuts', async ({
  page,
}, testInfo) => {
  await mockCustoms(page, true);
  await page.goto('/customs-descriptions');
  await expect(page.getByRole('heading', { name: 'Подготовьте первую подборку' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Подборки товаров' })).toHaveCount(1);
  await expect(page.locator('.customs-main')).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
    .toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('customs-empty.png'), fullPage: true });
  await page.getByRole('button', { name: /Импортировать файл/ }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Источник', exact: true })).toHaveValue('file');
  await expect(page.getByLabel(/Исходный файл/)).toBeVisible();
  await page.getByRole('button', { name: 'Отмена' }).click();
  await page.getByRole('button', { name: /Из CRM/ }).click();
  await expect(page.getByRole('combobox', { name: 'Источник', exact: true })).toHaveValue(
    'request',
  );
  await expect(page.getByText('Заявка №1')).toBeVisible();
});

test('existing selection opens a full-width workspace and permits filtering and return', async ({
  page,
}, testInfo) => {
  await mockCustoms(page, false);
  await page.goto('/customs-descriptions');
  await expect(page.getByText(batch.title)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('customs-list.png'), fullPage: true });
  await page.getByRole('button', { name: new RegExp(batch.title) }).click();
  await expect(page.getByRole('heading', { name: batch.title })).toBeVisible();
  await expect(page.getByRole('table')).toBeVisible();
  await expect(page.getByRole('row')).toHaveCount(96);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
    .toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('customs-detail.png') });
  await page.getByRole('combobox', { name: 'Фильтр', exact: true }).selectOption('conflicts');
  await expect(page.getByRole('row')).toHaveCount(9);
  await page.getByRole('button', { name: 'Открыть', exact: true }).first().click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByText('Необходимо проверить идентификатор')).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть', exact: true }).last().click();
  await page.getByRole('button', { name: 'Все подборки' }).click();
  await expect(page.getByText(batch.title)).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);
});
