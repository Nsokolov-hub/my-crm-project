import { expect, test, type Page } from '@playwright/test';
import { seedRequest } from './pwa-fixtures';

const email = process.env.CRM_E2E_EMAIL;
const password = process.env.CRM_E2E_PASSWORD;

async function login(page: Page, user = email) {
  await page.getByLabel('Рабочая почта').fill(user!);
  await page.getByLabel('Пароль', { exact: true }).fill(password!);
  await page.getByRole('button', { name: 'Войти в CRM' }).click();
}

test('keeps the deep link and distinguishes a rejected login', async ({ page }) => {
  await page.goto('/requests/record-for-deep-link?tab=documents');
  await expect(page.getByLabel('Рабочая почта')).toBeVisible();
  await expect(page.getByLabel('Пароль', { exact: true })).toHaveAttribute('type', 'password');
  await expect(page).toHaveURL(/\/requests\/record-for-deep-link\?tab=documents$/);
  await page.getByLabel('Рабочая почта').fill('invalid@pwa.example.com');
  await page.getByLabel('Пароль', { exact: true }).fill('incorrect-password');
  await page.getByRole('button', { name: 'Войти в CRM' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page).toHaveURL(/\/requests\/record-for-deep-link\?tab=documents$/);
});

test('keeps an existing request and its tab through login and a reopen', async ({
  page,
  request,
  baseURL,
}) => {
  test.skip(!email || !password, 'Requires a synthetic CRM account');
  const { id, title } = await seedRequest(request, baseURL!);
  const route = `/requests/${id}?tab=documents`;
  await page.goto(route);
  await expect(page.getByLabel('Рабочая почта')).toBeVisible();
  await login(page);
  await expect(page).toHaveURL(route);
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(route);
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
});

test('surfaces unavailable session verification separately from login', async ({ page }) => {
  await page.route('**/api/v1/auth/me', (route) => route.fulfill({ status: 503, json: {} }));
  await page.goto('/');
  await expect(page.getByText('Не удалось проверить сессию', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Повторить проверку' })).toBeVisible();
  await expect(page.getByLabel('Рабочая почта')).toHaveCount(0);
});

test('hides a forbidden section from a limited account', async ({ page, request }) => {
  const limited = process.env.CRM_E2E_LIMITED_EMAIL;
  test.skip(!limited || !password, 'Requires a separate synthetic limited account');
  await page.goto('/');
  await login(page, limited);
  await expect(page.getByLabel('Рабочая почта')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Заявки', exact: true })).toHaveCount(0);
  const restricted = await page.evaluate(() =>
    fetch('/api/v1/requests', { cache: 'no-store' }).then((response) => response.status),
  );
  expect(restricted).toBe(403);
  expect((await request.get('/release.json')).ok()).toBeTruthy();
});

test('runs the authenticated web app without PWA browser APIs', async ({ page }) => {
  test.skip(!email || !password, 'Requires a synthetic CRM account');
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serviceWorker', { value: undefined });
    Object.defineProperty(window, 'BroadcastChannel', { value: undefined });
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/tasks');
  await login(page);
  await expect(page.getByRole('button', { name: 'Создать задачу' })).toBeVisible();
  expect(errors).toEqual([]);
});
