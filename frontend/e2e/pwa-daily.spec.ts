import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page, type Response } from '@playwright/test';
import { seedRequest } from './pwa-fixtures';

const email = process.env.CRM_E2E_EMAIL;
const password = process.env.CRM_E2E_PASSWORD;

test.beforeEach(({ browserName }) => {
  test.skip(
    browserName !== 'chromium' || !email || !password,
    'Requires Chromium and the synthetic CRM account',
  );
});

async function login(page: Page, path: string) {
  await page.goto(path);
  await page.getByLabel('Рабочая почта').fill(email!);
  await page.getByLabel('Пароль', { exact: true }).fill(password!);
  await page.getByRole('button', { name: 'Войти в CRM' }).click();
  await expect(page.getByLabel('Рабочая почта')).toHaveCount(0);
}

function apiResponse(page: Page, method: string, path: string) {
  return page.waitForResponse((response) => {
    const request = response.request();
    return new URL(request.url()).pathname === `/api/v1${path}` && request.method() === method;
  });
}

async function saved(page: Page, form: Locator, method: string, path: string): Promise<Response> {
  const response = apiResponse(page, method, path);
  await form.getByRole('button', { name: 'Сохранить', exact: true }).click();
  const result = await response;
  expect(result.ok(), `Server rejected ${method} ${path} with ${result.status()}`).toBeTruthy();
  return result;
}

test('creates and edits a request and completes or cancels its linked tasks with required input', async ({
  page,
  request,
  baseURL,
}) => {
  const { clientId } = await seedRequest(request, baseURL!);
  const label = randomUUID().slice(0, 10);
  const title = `Запрос PWA ${label}`;
  await login(page, `/requests?new=1&client_id=${clientId}`);
  const create = page.getByRole('dialog', { name: 'Новая заявка' });
  await create.getByLabel('Тема заявки').fill(title);
  await create.getByLabel('Тестовая заявка').check();
  const requestRow = await (await saved(page, create, 'POST', '/requests')).json();
  expect(requestRow).toMatchObject({ title, client_id: clientId, is_test: true });
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Изменить', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Изменить заявку' });
  const updatedTitle = `${title} уточнён`;
  await edit.getByLabel('Тема заявки').fill(updatedTitle);
  await edit.getByLabel('Причина изменения').fill('Согласовано уточнение заявки');
  const changed = await saved(page, edit, 'PATCH', `/requests/${requestRow.id}`);
  expect(changed.request().postDataJSON()).toMatchObject({
    reason: 'Согласовано уточнение заявки',
    version: requestRow.version,
  });
  expect(await changed.json()).toMatchObject({
    title: updatedTitle,
    version: requestRow.version + 1,
  });
  await expect(page.getByRole('heading', { name: updatedTitle, exact: true })).toBeVisible();

  for (const [status, message, explanation] of [
    ['completed', 'Укажите результат выполнения', 'Клиент подтвердил срок'],
    ['cancelled', 'Укажите причину отмены', 'Повторное действие не требуется'],
  ]) {
    await page.getByRole('button', { name: 'Задача', exact: true }).click();
    const taskForm = page.getByRole('dialog', { name: 'Следующее действие' });
    const taskTitle = `${updatedTitle} ${status}`;
    await taskForm.getByLabel('Название задачи').fill(taskTitle);
    await taskForm.getByLabel('Срок').fill('2030-03-11T16:30');
    const task = await (await saved(page, taskForm, 'POST', '/tasks')).json();
    expect(task).toMatchObject({
      title: taskTitle,
      entity_type: 'request',
      entity_id: requestRow.id,
    });
    await expect(taskForm).toHaveCount(0);
    await page.goto(`/tasks?mine=true&task_id=${task.id}`);
    const update = page.getByRole('dialog', { name: 'Изменить задачу' });
    await update.getByLabel('Статус').selectOption(status);
    const attempts: string[] = [];
    const observe = (response: Response) => {
      if (response.url().endsWith(`/tasks/${task.id}`) && response.request().method() === 'PATCH')
        attempts.push(response.url());
    };
    page.on('response', observe);
    await update.getByRole('button', { name: 'Сохранить' }).click();
    await expect(update.getByText(message)).toBeVisible();
    const result = update.getByLabel('Результат / причина отмены');
    await expect(result).toBeFocused();
    expect(attempts).toHaveLength(0);
    page.off('response', observe);
    await result.fill(explanation);
    const completed = await (await saved(page, update, 'PATCH', `/tasks/${task.id}`)).json();
    expect(completed).toMatchObject({ status, result: explanation, version: task.version + 1 });
    await page.goto(`/requests/${requestRow.id}`);
  }
});

test('creates and edits a client and contact, then opens the contact by its URL', async ({
  page,
}) => {
  const title = `Клиент PWA ${randomUUID().slice(0, 10)}`;
  await login(page, '/clients');
  await page.getByRole('button', { name: 'Добавить контрагента' }).click();
  const create = page.getByRole('dialog', { name: 'Добавить контрагента' });
  await create.getByLabel('Название организации').fill(title);
  const client = await (await saved(page, create, 'POST', '/counterparties')).json();
  expect(client).toMatchObject({ name: title, kind: 'client' });
  await page.getByLabel('Поиск: База контрагентов').fill(title);
  const desktopRow = page.getByRole('row').filter({ hasText: title });
  const mobileCard = page.getByRole('button', { name: title, exact: true });
  await desktopRow.getByRole('button').or(mobileCard).click();
  const card = page.getByRole('dialog', { name: title });
  await card.getByRole('button', { name: 'Редактировать', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Редактировать контрагента' });
  await edit.getByLabel('Страна', { exact: true }).fill('Россия');
  const updated = await (await saved(page, edit, 'PATCH', `/counterparties/${client.id}`)).json();
  expect(updated).toMatchObject({ country: 'Россия', version: client.version + 1 });
  await expect(card.getByText('Россия', { exact: true })).toBeVisible();
  const contactName = `Контакт ${title}`;
  await card.getByRole('button', { name: 'Добавить контакт' }).click();
  const contactForm = page.getByRole('dialog', { name: 'Добавить контакт' });
  await contactForm.getByLabel('Имя контакта').fill(contactName);
  await contactForm.getByLabel('Телефон').fill('+7 495 555-12-34 доб. 22');
  const contact = await (
    await saved(page, contactForm, 'POST', `/counterparties/${client.id}/contacts`)
  ).json();
  expect(contact).toMatchObject({ name: contactName, client_id: client.id });
  await expect(contactForm).toHaveCount(0);
  await page.goto(`/contacts?contact_id=${contact.id}`);
  const contactCard = page.getByRole('dialog', { name: contactName });
  await expect(contactCard.getByRole('link', { name: '+7 495 555-12-34 доб. 22' })).toHaveAttribute(
    'href',
    'tel:+74955551234;ext=22',
  );
  await contactCard.getByRole('button', { name: 'Редактировать контакт' }).click();
  const contactEdit = page.getByRole('dialog', { name: 'Редактировать контакт' });
  await contactEdit.getByLabel('Должность').fill('Инженер');
  const editedContact = await (
    await saved(page, contactEdit, 'PATCH', `/contacts/${contact.id}`)
  ).json();
  expect(editedContact).toMatchObject({ position: 'Инженер', version: contact.version + 1 });
  await expect(contactCard.getByText('Инженер', { exact: true })).toBeVisible();
});
