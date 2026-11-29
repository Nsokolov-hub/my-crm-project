import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { fixtureSession } from './pwa-fixtures';

const email = process.env.CRM_E2E_EMAIL;
const password = process.env.CRM_E2E_PASSWORD;

test.beforeEach(() => {
  test.skip(!email || !password, 'Requires a synthetic CRM account');
});

async function openApprovals(page: Page) {
  await page.goto('/approvals');
  await page.getByLabel('Рабочая почта').fill(email!);
  await page.getByLabel('Пароль', { exact: true }).fill(password!);
  await page.getByRole('button', { name: 'Войти в CRM' }).click();
  await expect(
    page.getByRole('heading', { name: 'Согласования', exact: true, level: 1 }),
  ).toBeVisible();
}

function pastDate() {
  return new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
}

test('makes a workflow decision with its required reason and calendar date', async ({
  page,
  request,
  baseURL,
}, info) => {
  const create = await fixtureSession(request, baseURL!);
  const purpose = `Синтетический приход ${randomUUID()}`;
  const actualDate = pastDate();
  const entry = await create<{ id: string; version: number }>(
    '/payment-calendar',
    {
      direction: 'income',
      planned_date: actualDate,
      amount: '123.45',
      currency: 'RUB',
      purpose,
    },
    true,
  );
  const { review_id: reviewId } = await create<{ review_id: string }>(
    `/payment-calendar/${entry.id}/submit`,
    { version: entry.version },
    true,
  );

  await openApprovals(page);
  await page.getByRole('button', { name: `Платёж: ${purpose}`, exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('123,45 RUB')).toBeVisible();
  await dialog.getByRole('button', { name: 'Принять решение' }).click();
  await dialog.getByLabel('Решение', { exact: false }).selectOption('approved');
  await dialog.getByLabel('Дата оплаты').fill(actualDate);
  await dialog.getByRole('button', { name: 'Сохранить' }).click();
  await expect(dialog.getByLabel(/Комментарий/)).toBeFocused();
  await dialog.getByLabel(/Комментарий/).fill('Подтверждено локальным тестом PWA');
  await page.screenshot({ path: info.outputPath('workflow-decision.png') });

  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/v1/workflow-approvals/${reviewId}/decision`) &&
      response.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: 'Сохранить' }).click();
  const response = await saved;
  expect(response.ok()).toBeTruthy();
  expect(await response.json()).toMatchObject({ id: reviewId, status: 'approved' });
  await expect(dialog).toHaveCount(0);

  const calendar = await request.get('/api/v1/payment-calendar', {
    params: { from_date: actualDate, to_date: actualDate },
  });
  expect((await calendar.json()).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: entry.id, status: 'confirmed', actual_date: actualDate }),
    ]),
  );
});

test('confirms a declared receipt through its separate approval action', async ({
  page,
  request,
  baseURL,
}, info) => {
  const create = await fixtureSession(request, baseURL!);
  const tag = randomUUID();
  const seller = await create<{ id: string }>('/sellers', {
    name: `Тестовый продавец ${tag}`,
    currency: 'RUB',
  });
  const client = await create<{ id: string }>('/counterparties', {
    name: `Тестовый клиент ${tag}`,
  });
  const order = await create<{ id: string; number: string }>('/requests', {
    title: `Заявка для оплаты ${tag}`,
    client_id: client.id,
    seller_id: seller.id,
    is_test: true,
  });
  const number = `PWA-${tag}`;
  const payment = await create<{ id: string; version: number }>(
    `/requests/${order.id}/payments`,
    {
      number,
      payment_date: pastDate(),
      amount: '423.19',
      currency: 'RUB',
    },
    true,
  );

  await openApprovals(page);
  await page.getByRole('button', { name: `№${order.number}`, exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('423,19 RUB')).toBeVisible();
  await page.screenshot({ path: info.outputPath('payment-confirmation.png') });
  const confirmed = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/v1/payments/${payment.id}/confirm`) &&
      response.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: 'Подтвердить поступление' }).click();
  const response = await confirmed;
  expect(response.ok()).toBeTruthy();
  expect(response.request().postDataJSON()).toMatchObject({ version: payment.version });
  expect(await response.json()).toMatchObject({ id: payment.id, status: 'confirmed' });
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(number, { exact: true })).toHaveCount(0);
});
