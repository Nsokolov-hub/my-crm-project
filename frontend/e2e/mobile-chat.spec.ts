import { expect, test, type Page } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

const members = [
  { id: 'staff', name: 'Тестовый сотрудник' },
  { id: 'maria', name: 'Мария' },
];
const chats = [
  { id: 'team', title: 'Команда', description: 'Общий чат', members },
  { id: 'warehouse', title: 'Склад', description: 'Операции', members },
];

async function mockChats(page: Page) {
  const sent: string[] = [];
  const messages = Array.from({ length: 30 }, (_, index) => ({
    id: `message-${index}`,
    sequence: index + 1,
    author_id: 'maria',
    author_name: 'Мария',
    content: `Сообщение ${index + 1}`,
    created_at: '2026-11-29T12:10:00Z',
  }));
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/auth/me')) {
      return route.fulfill({
        json: { csrf_token: 'test', permissions: { 'chats.use': 'all' }, user: members[0] },
      });
    }
    if (path.endsWith('/events')) {
      return route.fulfill({ contentType: 'text/event-stream', body: ': test\n\n' });
    }
    if (path.endsWith('/chats')) {
      return route.fulfill({ json: { items: chats, page: 1, total: chats.length } });
    }
    if (path.endsWith('/messages')) {
      if (route.request().method() === 'POST') {
        const { content } = route.request().postDataJSON() as { content: string };
        sent.push(content);
        return route.fulfill({
          status: 201,
          json: {
            id: 'sent-message',
            sequence: 31,
            author_id: 'staff',
            author_name: members[0].name,
            content,
            created_at: '2026-11-29T12:11:00Z',
          },
        });
      }
      const after = Number(new URL(route.request().url()).searchParams.get('after'));
      return route.fulfill({
        json: { items: after ? [] : messages, next_cursor: 30, has_more: false },
      });
    }
    const chat = chats.find((row) => path.endsWith(`/chats/${row.id}`));
    if (chat) return route.fulfill({ json: chat });
    if (path.endsWith('/unread-count')) return route.fulfill({ json: { unread: 0 } });
    return route.fulfill({ json: { items: [], total: 0 } });
  });
  return sent;
}

test('mobile chat keeps the conversation and composer in view and preserves the draft on Back', async ({
  page,
}, info) => {
  test.skip(!info.project.name.startsWith('mobile-'));
  const sent = await mockChats(page);
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/chats');
  const team = page.getByRole('button', { name: /Команда/ });
  await team.click();
  await expect(page).toHaveURL(/\/chats\?chat=team$/);
  const room = page.locator('.chat-room');
  await expect(room.getByRole('heading', { name: 'Команда', level: 1 })).toBeFocused();
  await expect(page.getByRole('navigation', { name: 'Мобильная навигация' })).toBeHidden();
  const messages = room.locator('.message-list');
  await expect(messages.getByText('Сообщение 30', { exact: true })).toBeInViewport();
  await expect(messages.getByText('Сообщение 30', { exact: true })).toHaveCSS('font-size', '16px');
  const compose = room.getByRole('textbox', { name: 'Сообщение' });
  const send = room.getByRole('button', { name: 'Отправить' });
  const back = room.getByRole('button', { name: 'Назад к обсуждениям' });
  const attachment = room.getByLabel('Вложения и упоминания');
  await expect(room.getByRole('button', { name: 'Прикрепить файл' })).toBeHidden();
  await expect(room.getByRole('button', { name: 'Записать голосовое' })).toHaveCount(0);
  for (const control of [
    compose,
    send,
    back,
    attachment,
    room.getByRole('button', { name: 'Участники' }),
  ]) {
    const box = await control.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
  }
  const left = (await attachment.boundingBox())!.x;
  const center = (await compose.boundingBox())!.x;
  const right = (await send.boundingBox())!.x;
  expect(left).toBeLessThan(center);
  expect(center).toBeLessThan(right);
  await expect.poll(async () => (await messages.boundingBox())?.height).toBeGreaterThan(490);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
    .toBeLessThanOrEqual(1);

  await compose.fill('Первая строка');
  await compose.press('Enter');
  await compose.pressSequentially('123');
  await expect(compose).toHaveValue('Первая строка\n123');
  expect(sent).toEqual([]);

  const visualHeight = 380;
  const visualTop = 120;
  await page.evaluate(
    ({ height, top }) => {
      const viewport = window.visualViewport!;
      Object.defineProperties(viewport, {
        height: { configurable: true, value: height },
        offsetTop: { configurable: true, value: top },
      });
      viewport.dispatchEvent(new Event('resize'));
    },
    { height: visualHeight, top: visualTop },
  );
  await expect.poll(async () => (await room.boundingBox())?.y).toBeGreaterThanOrEqual(visualTop);
  await expect
    .poll(async () => {
      const button = await send.boundingBox();
      return button ? button.y + button.height : 1000;
    })
    .toBeLessThanOrEqual(visualTop + visualHeight);
  await expect.poll(async () => (await messages.boundingBox())?.height).toBeGreaterThan(225);

  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Reflect.deleteProperty(viewport, 'height');
    Reflect.deleteProperty(viewport, 'offsetTop');
    viewport.dispatchEvent(new Event('resize'));
  });
  const shouldKeep = page.waitForEvent('dialog');
  const clickBack = back.click();
  const confirmation = await shouldKeep;
  expect(confirmation.message()).toContain('несохранённые изменения');
  await confirmation.dismiss();
  await clickBack;
  await expect(compose).toHaveValue('Первая строка\n123');
  await send.click();
  await expect(messages.getByText('Первая строка 123')).toBeInViewport({ ratio: 1 });
  expect(sent).toEqual(['Первая строка\n123']);
  await expect(compose).toHaveValue('');
  await page.screenshot({ path: info.outputPath('compact-chat-320.png') });

  await back.click();
  await expect(page).toHaveURL(/\/chats$/);
  await expect(team).toBeFocused();
  await expect(page.getByRole('navigation', { name: 'Мобильная навигация' })).toBeVisible();
  await page.getByRole('button', { name: /Склад/ }).click();
  await expect(room.getByRole('heading', { name: 'Склад', level: 1 })).toBeVisible();
  await page.goBack();
  await expect(team).toBeVisible();
});

test('desktop chat keeps the list and the keyboard shortcut with a compact composer', async ({
  page,
}, info) => {
  test.skip(!info.project.name.startsWith('desktop-'));
  const sent = await mockChats(page);
  await page.goto('/chats?chat=team');
  const team = page.getByRole('button', { name: /Команда/ });
  await expect(team).toBeVisible();
  const room = page.locator('.chat-room');
  await expect(room.getByRole('heading', { name: 'Команда', level: 2 })).toBeVisible();
  await expect(room.getByText('Общий чат')).toBeVisible();
  await expect(room.getByText(/Shift \+ Enter/)).toHaveCount(0);
  const compose = room.getByRole('textbox', { name: 'Сообщение' });
  await compose.fill('Проверка с компьютера');
  await compose.press('Enter');
  await expect(room.getByText('Проверка с компьютера')).toBeVisible();
  expect(sent).toEqual(['Проверка с компьютера']);
});
