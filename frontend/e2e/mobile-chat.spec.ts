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

async function mockChats(page: Page, listChats = () => chats) {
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
      const items = listChats();
      return route.fulfill({ json: { items, page: 1, total: items.length } });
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

test('installed iOS chat keeps the input above the keyboard when the viewport reports a false offset', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'mobile-webkit');
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: true });
  });
  const sent = await mockChats(page);
  await page.setViewportSize({ width: 390, height: 750 });
  await page.goto('/chats?chat=team');
  const room = page.locator('.chat-room');
  const compose = room.getByRole('textbox', { name: 'Сообщение' });
  const send = room.getByRole('button', { name: 'Отправить' });
  await expect(compose).toBeInViewport({ ratio: 1 });
  const fullRoom = (await room.boundingBox())!;
  await compose.focus();

  const visibleHeight = 380;
  await page.evaluate((height) => {
    const viewport = window.visualViewport!;
    Object.defineProperties(viewport, {
      height: { configurable: true, value: height + 45 },
      offsetTop: { configurable: true, value: 320 },
    });
    viewport.dispatchEvent(new Event('resize'));
    // The final keyboard height can settle without another resize notification.
    window.setTimeout(
      () => Object.defineProperty(viewport, 'height', { configurable: true, value: height }),
      120,
    );
  }, visibleHeight);

  await expect.poll(async () => (await room.boundingBox())!.y).toBeLessThanOrEqual(fullRoom.y + 1);
  for (const control of [compose, send]) {
    await expect
      .poll(async () => {
        const box = (await control.boundingBox())!;
        return box.y + box.height;
      })
      .toBeLessThanOrEqual(visibleHeight);
  }
  await expect(compose).toBeFocused();
  await compose.fill('Вижу сообщение\nпри наборе');
  await expect(compose).toHaveValue('Вижу сообщение\nпри наборе');
  await send.click();
  await expect.poll(() => sent).toEqual(['Вижу сообщение\nпри наборе']);

  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Reflect.deleteProperty(viewport, 'height');
    viewport.dispatchEvent(new Event('resize'));
  });
  await expect
    .poll(async () => (await room.boundingBox())!.height)
    .toBeGreaterThanOrEqual(fullRoom.height - 1);
  await expect.poll(async () => (await room.boundingBox())!.y).toBeLessThanOrEqual(fullRoom.y + 1);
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

test('new chat activity reorders the list without losing the open chat draft', async ({
  page,
}, info) => {
  await page.addInitScript(() => {
    class TestEventSource extends EventTarget {
      onopen?: () => void;
      forward = (event: Event) => {
        this.dispatchEvent(
          new MessageEvent('chat', { data: (event as CustomEvent<string>).detail }),
        );
      };

      constructor() {
        super();
        window.addEventListener('test:chat-activity', this.forward);
        queueMicrotask(() => this.onopen?.());
      }

      close() {
        window.removeEventListener('test:chat-activity', this.forward);
      }
    }

    Object.defineProperty(window, 'EventSource', { value: TestEventSource });
  });

  let orderedChats = chats;
  await mockChats(page, () => orderedChats);
  let releaseDetails!: () => void;
  const pendingDetails = new Promise<void>((resolve) => {
    releaseDetails = resolve;
  });
  await page.route('**/api/v1/chats/team', async (route) => {
    await pendingDetails;
    await route.fulfill({ json: chats[0] });
  });

  async function receiveChatActivity(items: typeof chats) {
    orderedChats = items;
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('test:chat-activity', {
          detail: JSON.stringify({ kind: 'chat', chat: 'warehouse' }),
        }),
      );
    });
  }

  try {
    await page.goto('/chats');
    const list = page.locator('.chat-list-item');
    await expect(list.first()).toContainText('Команда');
    await list.first().click();
    const room = page.locator('.chat-room');
    const compose = room.getByRole('textbox', { name: 'Сообщение' });
    await compose.fill('Сохраняю черновик');

    await receiveChatActivity([chats[1], chats[0]]);
    await expect(list.first()).toContainText('Склад');
    await expect(compose).toHaveValue('Сохраняю черновик');

    const detailRequest = page.waitForRequest('**/api/v1/chats/team');
    await receiveChatActivity([chats[1]]);
    await detailRequest;
    await expect(list).toHaveCount(1);
    await expect(room.getByRole('heading', { name: 'Команда' })).toBeVisible();
    await expect(compose).toHaveValue('Сохраняю черновик');
    await expect(page).toHaveURL(/\/chats\?chat=team$/);
    if (info.project.name.startsWith('mobile-')) {
      const dialog = page.waitForEvent('dialog');
      const back = room.getByRole('button', { name: 'Назад к обсуждениям' }).click();
      const confirmation = await dialog;
      expect(confirmation.message()).toContain('несохранённые изменения');
      await confirmation.dismiss();
      await back;
      await expect(compose).toHaveValue('Сохраняю черновик');
      await expect(page).toHaveURL(/\/chats\?chat=team$/);
    }
  } finally {
    releaseDetails();
  }
});

test('mobile chat shows read receipts and keeps deleted messages in the administrator history', async ({
  page,
}, info) => {
  test.skip(!info.project.name.startsWith('mobile-'));
  let through = 0;
  let deletedAt: string | null = null;
  let otherRead = false;
  let canAudit = false;
  const ownChat = chats[0];
  const otherChat = { ...chats[1], members: [members[1], { id: 'mike', name: 'Михаил' }] };
  const ownMessage = {
    id: 'own',
    sequence: 1,
    author_id: 'staff',
    author_name: members[0].name,
    content: 'Моё сообщение',
    created_at: '2026-11-29T12:10:00Z',
  };
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.endsWith('/auth/me'))
      return route.fulfill({
        json: {
          csrf_token: 'test',
          permissions: canAudit
            ? { 'chats.use': 'all' }
            : { 'chats.use': 'all', 'admin.users': 'all' },
          can_audit_chats: canAudit,
          user: members[0],
        },
      });
    if (path.endsWith('/events'))
      return route.fulfill({ contentType: 'text/event-stream', body: ': test\n\n' });
    if (path.endsWith('/chats'))
      return route.fulfill({
        json: {
          items: [url.searchParams.get('scope') === 'other' ? otherChat : ownChat],
          total: 1,
        },
      });
    if (path.endsWith('/messages/own') && route.request().method() === 'DELETE') {
      deletedAt = '2026-11-29T12:18:00Z';
      return route.fulfill({ json: { id: ownMessage.id, deleted_at: deletedAt } });
    }
    if (path.endsWith('/warehouse/read')) otherRead = true;
    if (path.endsWith('/messages')) {
      const other = url.searchParams.get('scope') === 'other';
      const item = other
        ? {
            ...ownMessage,
            id: 'other',
            author_id: 'maria',
            author_name: 'Мария',
            content: 'Архив склада',
            deleted_at: '2026-11-29T12:20:00Z',
          }
        : { ...ownMessage, deleted_at: deletedAt };
      return route.fulfill({
        json: {
          items: url.searchParams.get('after') === '0' ? [item] : [],
          next_cursor: 1,
          has_more: false,
          read_sequence: 1,
          read_receipts: { staff: 1, maria: through },
          last_deletion: deletedAt ? 1 : 0,
        },
      });
    }
    return route.fulfill({ json: { items: [], total: 0 } });
  });

  await page.goto('/chats');
  await expect(page.getByRole('button', { name: /Команда/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Чужие чаты' })).toHaveCount(0);
  await page.getByRole('button', { name: /Команда/ }).click();
  const room = page.locator('.chat-room');
  await expect(room.getByText('Отправлено')).toBeVisible();
  through = 1;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(room.getByText('Прочитано')).toBeVisible();
  await room.getByRole('button', { name: 'Удалить сообщение' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(room.getByText('Удалено')).toBeVisible();
  await expect(room.getByText('Моё сообщение')).toBeVisible();
  await room.getByRole('button', { name: 'Назад к обсуждениям' }).click();
  canAudit = true;
  await page.reload();
  await page.getByRole('button', { name: 'Чужие чаты' }).click();
  await page.getByRole('button', { name: /Склад/ }).click();
  await expect(room.getByText('Архив склада')).toBeVisible();
  await expect(room.getByText('Удалено')).toBeVisible();
  await expect(room.getByRole('textbox', { name: 'Сообщение' })).toBeHidden();
  expect(otherRead).toBe(false);
});
