import { expect, test, type Page } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

const updated = '2026-12-04T10:00:00+00:00';

async function mockStock(page: Page) {
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/api/v1/auth/me':
        return route.fulfill({
          json: {
            session: 'stock-layout',
            csrf_token: 'test',
            user: { id: 'manager', name: 'Тестовый сотрудник' },
            permissions: {
              'catalog.read': 'all',
              'catalog.write': 'all',
              'clients.read': 'all',
              'exports.download': 'all',
            },
          },
        });
      case '/api/v1/events':
        return route.fulfill({ contentType: 'text/event-stream', body: ': test\n\n' });
      case '/api/v1/stock-catalog': {
        const start = Number(url.searchParams.get('cursor') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 8);
        const review = url.searchParams.get('mode') === 'review';
        const items = Array.from({ length: Math.min(limit, 100 - start) }, (_, index) => ({
          id: String(start + index),
          name: `Тестовый стандарт ${start + index}: длинное наименование с номером примеси и дополнительной маркировкой`,
          article: `X${String(start + index).padStart(6, '0')}-1AMP`,
          cas: '103-90-2',
          manufacturer: index % 2 ? 'USP' : 'Sigma-Aldrich',
          purity: '99%',
          packaging: '1 ампула',
          availability: review ? 'unknown' : 'in_stock',
          checked_at: updated,
          offers: [],
        }));
        return route.fulfill({
          json: {
            items,
            as_of: updated,
            has_more: start + limit < 100,
            next_cursor: String(start + limit),
            can_review: true,
            sources: [
              {
                id: 'source',
                name: 'Тестовый поставщик',
                status: 'catalog_only',
                reason: 'Только ассортимент',
              },
            ],
          },
        });
      }
      default:
        return route.fulfill({ json: { items: [], total: 0, unread: 0 } });
    }
  });
}

test('fits the stock table, actions and pagination in desktop viewports', async ({
  page,
  isMobile,
}, testInfo) => {
  test.skip(isMobile);
  await mockStock(page);
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/stock-catalog');
  await page.getByRole('button', { name: 'На проверке менеджера' }).click();
  await expect(page.getByRole('table')).toBeVisible();
  for (const [width, height] of [
    [1024, 600],
    [1280, 720],
    [1366, 768],
    [1920, 1080],
  ]) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const pageSurface = document.scrollingElement;
          const results = document.querySelector<HTMLElement>('.stock-results');
          return [
            (pageSurface?.scrollWidth ?? 0) - innerWidth,
            (pageSurface?.scrollHeight ?? 0) - innerHeight,
            (results?.scrollHeight ?? 0) - (results?.clientHeight ?? 0),
          ].every((overflow) => overflow <= 1);
        }),
      )
      .toBe(true);
    await expect(page.getByRole('button', { name: 'Добавить в каталог сайта' })).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Далее' })).toBeInViewport();
    await expect.poll(() => page.getByRole('row').count()).toBeGreaterThan(height >= 720 ? 7 : 4);
    await expect(page.getByRole('table').getByRole('row').last()).toBeInViewport();
  }
  await page.setViewportSize({ width: 1366, height: 768 });
  await expect.poll(() => page.getByRole('row').count()).toBeGreaterThan(9);
  await page.screenshot({ path: testInfo.outputPath('catalogue-1366.png') });
  await page.getByRole('button', { name: 'Состояние источников' }).click();
  const sources = page.getByRole('dialog', { name: 'Состояние источников' });
  await expect(sources.getByText('Тестовый поставщик')).toBeVisible();
  await sources.getByRole('button', { name: 'Закрыть' }).click();
  await page.getByRole('button', { name: /^Тестовый стандарт 0:/ }).click();
  await expect(
    page.getByRole('dialog', { name: /^Тестовый стандарт 0:/ }).getByText('99%'),
  ).toBeVisible();
});

test('shows vertically stacked cards without lateral scrolling on phones', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile);
  await mockStock(page);
  await page.goto('/stock-catalog');
  for (const label of ['Поиск по наличию', 'Производитель', 'Источник наличия']) {
    const field = page.getByLabel(label, { exact: true });
    await expect(field).toHaveCSS('font-size', '16px');
    await expect
      .poll(async () => (await field.boundingBox())?.height ?? 0)
      .toBeGreaterThanOrEqual(44);
  }
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 740 });
    await expect(page.getByRole('button', { name: /^Тестовый стандарт 0:/ })).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
      .toBeLessThanOrEqual(1);
  }
});
