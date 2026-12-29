import { expect, test, type Page } from '@playwright/test';

// These scenarios use API route mocks; the worker itself has a separate production suite.
test.use({ serviceWorkers: 'block' });

const permissions = {
  'requests.read': 'all',
  'requests.write': 'all',
  'tasks.read': 'all',
  'chats.use': 'all',
  'site_requests.read': 'all',
};
const taskPage = { items: [], total: 0, page: 1 };
const requests = Array.from({ length: 35 }, (_, index) => ({
  id: `request-${index + 1}`,
  number: `PWA-${index + 1}`,
  title: `Синтетический раствор ${index + 1}`,
  client_name: 'Тестовая организация',
  owner_name: 'Тестовый сотрудник',
  commercial_stage: 'new',
  due_at: '2026-12-01T09:00:00Z',
  version: 1,
}));

async function mockWorkspace(page: Page, theme?: 'basic' | 'custom') {
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/auth/me')) {
      return route.fulfill({
        json: {
          session: 'test',
          csrf_token: 'test',
          permissions,
          appearance_theme: theme,
          user: { id: 'mobile-test', name: 'Тестовый сотрудник' },
        },
      });
    }
    if (url.pathname.endsWith('/events')) {
      return route.fulfill({ contentType: 'text/event-stream', body: ': test\n\n' });
    }
    if (url.pathname.endsWith('/chats/unread-count')) return route.fulfill({ json: { unread: 4 } });
    if (url.pathname.endsWith('/requests')) {
      const page = Number(url.searchParams.get('page') || 1);
      const size = Number(url.searchParams.get('page_size') || 25);
      return route.fulfill({
        json: {
          items: requests.slice((page - 1) * size, page * size),
          total: requests.length,
          page,
        },
      });
    }
    const record = requests.find((item) => url.pathname.endsWith(`/requests/${item.id}`));
    if (record) return route.fulfill({ json: record });
    if (url.pathname.includes('/me/preferences/')) return route.fulfill({ json: { value: null } });
    if (url.pathname.endsWith('/notifications'))
      return route.fulfill({ json: { ...taskPage, unread: 3 } });
    if (url.pathname.endsWith('/workflow-approvals'))
      return route.fulfill({ json: { ...taskPage, decidable: 0 } });
    return route.fulfill({ json: taskPage });
  });
}

async function expectNoPageOverflow(page: Page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
    .toBeLessThanOrEqual(1);
}

test('search inputs show a single visible focus outline in both themes', async ({ page }) => {
  for (const theme of ['basic', 'custom'] as const) {
    await mockWorkspace(page, theme);
    for (const { route, label } of [
      { route: '/contacts', label: 'Поиск: Контактные лица' },
      { route: '/requests', label: 'Поиск по заявкам' },
    ]) {
      await page.goto(route);
      const input = page.getByRole('textbox', { name: label });
      const search = input.locator('..');
      const focusColor = theme === 'custom' ? 'rgb(62, 224, 160)' : 'rgb(8, 116, 77)';
      await expect(input).toBeVisible();
      await expect(search).toHaveCSS('outline-style', 'none');

      await input.focus();
      await expect(input).toBeFocused();
      expect(await input.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
      await expect(input).toHaveCSS('outline-style', 'none');
      await expect(search).toHaveCSS('outline-style', 'solid');
      await expect(search).toHaveCSS('outline-width', '2px');
      await expect(search).toHaveCSS('outline-offset', '-2px');
      await expect(search).toHaveCSS('outline-color', focusColor);

      await input.pressSequentially('test');
      await expect(input).toHaveValue('test');
      await input.blur();
      await expect(search).toHaveCSS('outline-style', 'none');
    }
    await page.unroute('**/api/v1/**');
  }
});

test('mobile requests and the edit form fit supported phone widths', async ({ page }, info) => {
  test.skip(!info.project.name.startsWith('mobile-'));
  await mockWorkspace(page);
  await page.goto('/requests');
  const nav = page.getByRole('navigation', { name: 'Мобильная навигация' });
  const firstRequest = page.getByRole('button', { name: /^PWA-1\b/ });
  const chats = nav.getByRole('link', { name: 'Чаты' });
  const siteRequests = nav.getByRole('link', { name: 'Заявки с сайта' });
  await expect(chats).toBeVisible();
  await expect(chats.getByText('4', { exact: true })).toBeVisible();
  await expect(siteRequests).toBeVisible();
  await expect(nav.getByRole('link')).toHaveCount(2);
  await siteRequests.click();
  await expect(page).toHaveURL('/site-requests');
  await expect(siteRequests).toHaveAttribute('aria-current', 'page');
  await chats.click();
  await expect(page).toHaveURL('/chats');
  await expect(chats).toHaveAttribute('aria-current', 'page');
  await nav.getByRole('button', { name: 'Ещё' }).click();
  const more = page.getByRole('dialog', { name: 'Ещё' });
  await expect(more.getByRole('link', { name: 'Сегодня' })).toBeVisible();
  await expect(more.getByRole('link', { name: 'Заявки с сайта' })).toHaveCount(0);
  await more.getByRole('link', { name: 'Заявки', exact: true }).click();
  await expect(page).toHaveURL('/requests');
  await expect(more).toBeHidden();
  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 700 });
    await expect(firstRequest).toBeVisible();
    await expect(firstRequest.getByText('Тестовая организация')).toBeVisible();
    await expectNoPageOverflow(page);
    const header = await page.getByRole('banner').boundingBox();
    const bottomNav = await nav.boundingBox();
    expect(header?.height).toBeLessThanOrEqual(52);
    expect(bottomNav?.height).toBeLessThanOrEqual(60);
    expect((await chats.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await expect(
      page.getByRole('main').getByText('Рабочее пространство', { exact: true }),
    ).toBeHidden();
  }
  await page.setViewportSize({ width: 640, height: 320 });
  await expect(nav).toBeVisible();
  await expectNoPageOverflow(page);
  await page.setViewportSize({ width: 768, height: 600 });
  await expect(page.getByRole('navigation', { name: 'Основная навигация' })).toBeVisible();
  await expectNoPageOverflow(page);
  await page.setViewportSize({ width: 320, height: 600 });
  await firstRequest.click();
  await expect(page.getByLabel('Раздел заявки')).toBeVisible();
  await expect(page.getByRole('main').getByText('PWA-1', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Изменить', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Изменить заявку' });
  await dialog.getByRole('button', { name: 'Сохранить' }).click();
  const reason = dialog.getByLabel('Причина изменения');
  await expect(reason).toBeFocused();
  await expect(reason).toHaveAttribute('aria-describedby', 'error-reason');
  const error = dialog.getByText('Заполните это поле');
  await expect(error).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Сохранить' })).toBeInViewport({ ratio: 1 });
  await expect
    .poll(async () => {
      const message = await error.boundingBox();
      const footer = await dialog.locator('.modal-footer').boundingBox();
      return Boolean(message && footer && message.y + message.height <= footer.y);
    })
    .toBe(true);
  await expectNoPageOverflow(page);
  await page.screenshot({ path: info.outputPath('request-edit-320.png') });
  await reason.fill('Уточнён желаемый срок');
  await page.context().setOffline(true);
  await expect(
    dialog.getByText('Нет связи. Введённые данные останутся в открытой форме.'),
  ).toBeVisible();
  await expect(reason).toHaveValue('Уточнён желаемый срок');
  await expect(dialog.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
  await page.context().setOffline(false);
  await expect(dialog.getByRole('button', { name: 'Сохранить' })).toBeEnabled();
  await expect(reason).toHaveValue('Уточнён желаемый срок');
});

test('returning from a request restores search, stage, page and scroll', async ({ page }, info) => {
  test.skip(!info.project.name.startsWith('mobile-'));
  await mockWorkspace(page);
  await page.goto('/requests');
  await page.getByLabel('Поиск по заявкам').fill('раствор');
  await page.getByRole('button', { name: 'Фильтры', exact: true }).click();
  await page.getByLabel('Коммерческий этап').selectOption('new');
  await page.getByRole('button', { name: 'Показать заявки' }).click();
  const filteredPage = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return (
      url.pathname.endsWith('/api/v1/requests') &&
      url.searchParams.get('page') === '2' &&
      url.searchParams.get('q') === 'раствор' &&
      url.searchParams.get('stage') === 'new'
    );
  });
  await page.getByRole('button', { name: 'Следующая страница' }).click();
  await filteredPage;
  const record = page.getByRole('button', { name: /^PWA-30\b/ });
  await record.scrollIntoViewIfNeeded();
  const listScroll = await page.evaluate(() => window.scrollY);
  expect(listScroll).toBeGreaterThan(100);
  await record.click();
  await page.getByLabel('Раздел заявки').selectOption('items');
  await expect(page).toHaveURL(/\/requests\/request-30\?tab=items$/);
  await page.getByRole('link', { name: 'Все заявки' }).click();
  await expect(page.getByLabel('Поиск по заявкам')).toHaveValue('раствор');
  await expect(page.getByText('Страница 2')).toBeVisible();
  await expect(record).toBeVisible();
  await expect
    .poll(() => page.evaluate((y) => Math.abs(window.scrollY - y), listScroll))
    .toBeLessThan(90);
  await page.getByRole('button', { name: 'Фильтры', exact: true }).click();
  await expect(page.getByLabel('Коммерческий этап')).toHaveValue('new');
  await page.screenshot({ path: info.outputPath('request-restored-filter.png') });
});
