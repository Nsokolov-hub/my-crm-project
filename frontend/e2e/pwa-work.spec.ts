import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { seedRequest } from './pwa-fixtures';

const email = process.env.CRM_E2E_EMAIL;
const password = process.env.CRM_E2E_PASSWORD;

test.beforeEach(() => {
  test.skip(!email || !password, 'Requires a synthetic CRM account');
});

async function login(page: Page, path = '/') {
  await page.goto(path);
  await page.getByLabel('Рабочая почта').fill(email!);
  await page.getByLabel('Пароль', { exact: true }).fill(password!);
  await page.getByRole('button', { name: 'Войти в CRM' }).click();
  await expect(page.getByLabel('Рабочая почта')).toHaveCount(0);
}

async function taskForm(page: Page, title: string) {
  await page.getByRole('button', { name: 'Создать задачу' }).click();
  const form = page.getByRole('dialog');
  await form.getByLabel('Название задачи').fill(title);
  await form.getByLabel('Срок').fill('2030-03-11T16:30');
  return form;
}

test('protects task input when the browser goes back', async ({ page }) => {
  await login(page, '/requests');
  const mobileMenu = page.getByRole('button', { name: 'Ещё', exact: true });
  if (await mobileMenu.isVisible()) await mobileMenu.click();
  await page.getByRole('link', { name: 'Задачи', exact: true }).click();
  await expect(page).toHaveURL('/tasks');
  const form = await taskForm(page, 'Ввод для проверки перехода');
  const decision = page.waitForEvent('dialog');
  const back = page.goBack({ waitUntil: 'commit' });
  const dialog = await decision;
  expect(dialog.message()).toContain('несохранённые изменения');
  await dialog.dismiss();
  await back;
  await expect(form.getByLabel('Название задачи')).toHaveValue('Ввод для проверки перехода');
  await expect(page).toHaveURL('/tasks');
});

for (const committed of [false, true]) {
  test(`reuses the task key after losing a response ${committed ? 'after commit' : 'before send'}`, async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Uses Chromium network controls and a real API');
    await login(page, '/tasks');
    const title = `Синтетическая задача ${randomUUID()}`;
    const form = await taskForm(page, title);
    const keys: string[] = [];
    let createdId: string | undefined;
    await page.route('**/api/v1/tasks', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      keys.push(route.request().headers()['idempotency-key']);
      if (keys.length > 1) return route.continue();
      if (committed) {
        const response = await route.fetch();
        expect(response.ok()).toBeTruthy();
        createdId = (await response.json()).id;
      }
      await route.abort('failed');
    });
    await form.getByRole('button', { name: 'Сохранить' }).click();
    await expect(form.getByText(/Результат операции не подтверждён/)).toBeVisible();
    await expect(form.getByLabel('Название задачи')).toHaveValue(title);
    await expect(page.getByText('Нет связи', { exact: true })).toHaveCount(0);
    const retry = page.waitForResponse(
      (result) => result.url().endsWith('/api/v1/tasks') && result.request().method() === 'POST',
    );
    await form.getByRole('button', { name: 'Повторить отправку' }).click();
    const saved = await retry;
    expect(saved.ok()).toBeTruthy();
    if (createdId) expect((await saved.json()).id).toBe(createdId);
    expect(keys).toEqual([keys[0], keys[0]]);
    expect(keys[0]).toBeTruthy();
    await expect(form).toHaveCount(0);
    const result = await page.evaluate(async (q) => {
      const response = await fetch(`/api/v1/tasks?q=${encodeURIComponent(q)}`, {
        cache: 'no-store',
      });
      return (await response.json()).items;
    }, title);
    expect(result.map((item: { title: string }) => item.title)).toEqual([title]);
  });
}

test('blocks an offline logout across windows and a cold reopen', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Uses Chromium network emulation');
  await login(page);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller));
  const sibling = await context.newPage();
  await sibling.goto('/tasks');
  await expect(sibling.getByRole('button', { name: 'Создать задачу' })).toBeVisible();
  await context.setOffline(true);
  const mobileMenu = page.getByRole('button', { name: 'Ещё', exact: true });
  if (await mobileMenu.isVisible()) await mobileMenu.click();
  await page.getByRole('button', { name: 'Выйти', exact: true }).click();
  await expect(page.getByText('Выход не завершён', { exact: true })).toBeVisible();
  await expect(sibling.getByRole('button', { name: 'Создать задачу' })).toHaveCount(0);
  await expect(sibling.getByText('Выход не завершён', { exact: true })).toBeVisible();
  const reopened = await context.newPage();
  await reopened.goto('/tasks');
  await expect(reopened.getByText('Выход не завершён', { exact: true })).toBeVisible();
  await expect(reopened.getByLabel('Рабочая почта')).toHaveCount(0);
  await context.setOffline(false);
  await reopened.getByRole('button', { name: 'Повторить выход' }).click();
  await expect(reopened.getByLabel('Рабочая почта')).toBeVisible();
  await expect(sibling.getByLabel('Рабочая почта')).toBeVisible();
});

test('uploads a permitted attachment with the real API and keeps quarantined files unavailable', async ({
  page,
  request,
  baseURL,
}) => {
  const { id } = await seedRequest(request, baseURL!);
  await login(page, `/requests/${id}`);
  await page.getByRole('button', { name: /^Вложения/ }).click();
  const files = page.getByLabel('Файлы для загрузки');
  const uploaded = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/v1/files') && response.request().method() === 'POST',
  );
  await files.setInputFiles({
    name: 'synthetic-image.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX2sAAAAASUVORK5CYII=',
      'base64',
    ),
  });
  const response = await uploaded;
  expect(response.ok()).toBeTruthy();
  const file = await response.json();
  await expect(page.getByText('synthetic-image.png', { exact: true }).first()).toBeVisible();
  const quarantined = await page.evaluate(
    (fileId) =>
      fetch(`/api/v1/files/${fileId}/download`, { cache: 'no-store' }).then(
        (value) => value.status,
      ),
    file.id,
  );
  expect(quarantined).toBe(409);
  await files.setInputFiles({
    name: 'synthetic-image.heic',
    mimeType: 'image/heic',
    buffer: Buffer.from('unsupported-image'),
  });
  await expect(page.getByText(/Формат HEIC\/HEIF не поддерживается/)).toBeVisible();
});

test('discards a delayed response and keeps filters separate when the account changes', async ({
  page,
  context,
  browserName,
  isMobile,
}) => {
  const limited = process.env.CRM_E2E_LIMITED_EMAIL;
  test.skip(browserName !== 'chromium' || !limited, 'Requires Chromium and two synthetic accounts');
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('pwa-fixture')) {
      sessionStorage.setItem('pwa-fixture', '1');
      localStorage.setItem('tasks:view', '{"due":"today"}');
    }
  });
  await login(page, '/tasks');
  const due = page.getByRole('combobox', { name: 'Период выполнения' });
  const quickToday = page.getByRole('button', { name: 'Сегодня', exact: true });
  if (isMobile) await expect(quickToday).toHaveAttribute('aria-pressed', 'false');
  else await expect(due).toHaveValue('');
  expect(await page.evaluate(() => localStorage.getItem('tasks:view'))).toBeNull();

  let releaseRead!: () => void;
  let started!: () => void;
  const readStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  await page.route(
    (url) => url.pathname === '/api/v1/tasks' && url.searchParams.get('due') === 'today',
    async (route) => {
      started();
      await gate;
      await route
        .fulfill({
          json: { items: [{ id: 'stale-entry', title: 'Данные предыдущего аккаунта' }], total: 1 },
        })
        .catch(() => {});
    },
  );
  if (isMobile) await quickToday.click();
  else await due.selectOption('today');
  await readStarted;

  try {
    const other = await context.newPage();
    await other.goto('/tasks');
    const menu = other.getByRole('button', { name: 'Ещё', exact: true });
    await expect(other.getByRole('heading', { name: 'Задачи', exact: true })).toBeVisible();
    if (await menu.isVisible()) await menu.click();
    await other.getByRole('button', { name: 'Выйти', exact: true }).click();
    await expect(page.getByLabel('Рабочая почта')).toBeVisible();
    await page.getByLabel('Рабочая почта').fill(limited!);
    await page.getByLabel('Пароль', { exact: true }).fill(password!);
    await page.getByRole('button', { name: 'Войти в CRM' }).click();
    if (isMobile) await expect(quickToday).toHaveAttribute('aria-pressed', 'false');
    else await expect(due).toHaveValue('');
  } finally {
    releaseRead();
  }
  await expect(page.getByText('Данные предыдущего аккаунта')).toHaveCount(0);
  const storage = await page.evaluate(async () => ({
    keys: Object.keys(localStorage),
    cachedURLs: (
      await Promise.all(
        (await caches.keys()).map(async (key) =>
          (await (await caches.open(key)).keys()).map((request) => new URL(request.url).pathname),
        ),
      )
    ).flat(),
  }));
  expect(storage.keys.filter((key) => key.endsWith(':tasks:view'))).toHaveLength(1);
  expect(storage.keys).not.toContain('tasks:view');
  expect(storage.cachedURLs.filter((path) => path.startsWith('/api/'))).toEqual([]);
});

test('reviews a real task version conflict without discarding the draft', async ({
  page,
  request,
  baseURL,
}) => {
  const auth = await request.post('/api/v1/auth/login', {
    headers: { Origin: baseURL! },
    data: { email, password },
  });
  expect(auth.ok()).toBeTruthy();
  const { csrf_token: csrf } = await auth.json();
  const headers = { Origin: baseURL!, 'X-CSRF-Token': csrf };
  const title = `Проверка конфликта ${randomUUID()}`;
  const task = await request.post('/api/v1/tasks', {
    headers: { ...headers, 'Idempotency-Key': randomUUID() },
    data: { title, due_at: '2031-03-11T16:30:00Z' },
  });
  expect(task.ok()).toBeTruthy();
  const { id, version } = await task.json();
  await login(page, `/tasks?mine=true&task_id=${id}`);
  const form = page.getByRole('dialog');
  await form.getByLabel(/Название/).fill(`${title} после правки`);
  const due = form.getByLabel('Срок');
  const originalDue = await due.inputValue();

  const concurrent = await request.patch(`/api/v1/tasks/${id}`, {
    headers: { ...headers, 'Idempotency-Key': randomUUID() },
    data: { version, due_at: '2031-03-12T15:00:00Z' },
  });
  expect(concurrent.ok()).toBeTruthy();
  await form.getByRole('button', { name: 'Сохранить' }).click();
  const review = form.getByRole('button', { name: 'Перечитать актуальную запись' });
  await expect(review).toBeVisible();
  await expect(form.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
  await review.click();
  await expect(form.getByLabel(/Название/)).toHaveValue(`${title} после правки`);
  await expect(due).not.toHaveValue(originalDue);

  const stored = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/v1/tasks/${id}`) && response.request().method() === 'PATCH',
  );
  await form.getByRole('button', { name: 'Сохранить' }).click();
  const confirmed = await stored;
  expect(confirmed.ok()).toBeTruthy();
  expect(await confirmed.json()).toMatchObject({
    title: `${title} после правки`,
    version: version + 2,
  });
});
