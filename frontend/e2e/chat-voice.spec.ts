import { expect, test, type Page } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

// A short silent AAC sample lets the browser use its real audio player with a synthetic recorder.
const audioSample =
  'AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAAhmcmVlAAAAH21kYXTcAExhdmM2My4xLjEwMgACMEAOARggBwAAAw5tb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAB9AAAAIAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAACOXRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAIAAAAAAAAAAAAAAAAAQEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAACAAAAAAAAAEAAAAAAbFtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAB9AAAAIAFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAAFcbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAEgc3RibAAAAH5zdHNkAAAAAAAAAAEAAABubXA0YQAAAAAAAAABAAAAAAAAAAAAAQAQAAAAAB9AAAAAAAA2ZXNkcwAAAAADgICAJQABAASAgIAXQBUAAAAAALuAAAACzgWAgIAFFYhW5QAGgICAAQIAAAAUYnRydAAAAAAAALuAAAACzgAAABhzdHRzAAAAAAAAAAEAAAACAAAEAAAAABxzdHNjAAAAAAAAAAEAAAABAAAAAgAAAAEAAAAcc3RzegAAAAAAAAAAAAAAAgAAABMAAAAEAAAAFHN0Y28AAAAAAAAAAQAAACwAAAAac2dwZAEAAAByb2xsAAAAAgAAAAH//wAAABxzYmdwAAAAAHJvbGwAAAABAAAAAgAAAAEAAABhdWR0YQAAAFltZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAACxpbHN0AAAAJKl0b28AAAAcZGF0YQAAAAEAAAAATGF2ZjYzLjEuMTAy';

const members = [
  { id: 'staff', name: 'Тестовый сотрудник' },
  { id: 'maria', name: 'Мария' },
];
const chat = { id: 'team', title: 'Команда', description: 'Общий чат', members };
const file = {
  id: 'voice-file',
  name: 'Голосовое сообщение.m4a',
  media_type: 'audio/mp4',
  size: Buffer.from(audioSample, 'base64').length,
  classification: 'general',
  chat_id: chat.id,
  status: 'quarantined',
  voice_duration_seconds: 1,
};

async function mockMicrophone(page: Page) {
  await page.addInitScript((encoded) => {
    const samples = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
    const capture = { requests: 0, released: 0, uploaded: [] as number[][] };
    Object.defineProperty(window, 'voiceTestCapture', { value: capture });
    const fetch = window.fetch;
    window.fetch = async (input, init) => {
      const form = init?.body;
      if (input === '/api/v1/files' && form instanceof FormData) {
        const file = form.get('file');
        if (file instanceof File) {
          capture.uploaded.push(Array.from(new Uint8Array(await file.arrayBuffer())));
        }
      }
      return fetch(input, init);
    };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        async getUserMedia() {
          capture.requests++;
          return { getTracks: () => [{ stop: () => capture.released++ }] };
        },
      },
    });
    class FakeMediaRecorder {
      static isTypeSupported(mime: string) {
        return mime === 'audio/mp4';
      }

      readonly mimeType = 'audio/mp4';
      state: RecordingState = 'inactive';
      ondataavailable?: (event: { data: Blob }) => void;
      onstop?: () => void;

      start() {
        this.state = 'recording';
      }

      stop() {
        this.state = 'inactive';
        queueMicrotask(() => {
          this.ondataavailable?.({ data: new Blob([samples], { type: this.mimeType }) });
          this.onstop?.();
        });
      }
    }
    Object.defineProperty(window, 'MediaRecorder', {
      configurable: true,
      value: FakeMediaRecorder,
    });
  }, audioSample);
}

type PostedMessage = { content: string; file_ids: string[]; mention_ids: string[] };

async function mockChat(page: Page, legacy = false) {
  const voice = {
    uploads: [] as FormData[],
    posted: [] as PostedMessage[],
    scanReads: 0,
    clean: false,
  };
  const audio = Buffer.from(audioSample, 'base64');
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/v1/auth/me') {
      return route.fulfill({
        json: {
          csrf_token: 'test',
          permissions: { 'chats.use': 'all', 'files.upload': 'all' },
          user: members[0],
        },
      });
    }
    if (path === '/api/v1/events') {
      return route.fulfill({ contentType: 'text/event-stream', body: ': test\n\n' });
    }
    if (path === '/api/v1/chats') {
      return route.fulfill({ json: { items: [chat], page: 1, total: 1 } });
    }
    if (path === '/api/v1/chats/team') {
      return route.fulfill({ json: chat });
    }
    if (path === '/api/v1/chats/team/messages') {
      if (request.method() === 'POST') {
        const body = request.postDataJSON() as PostedMessage;
        voice.posted.push(body);
        return route.fulfill({
          status: 201,
          json: {
            id: 'voice-message',
            sequence: 1,
            author_id: 'staff',
            author_name: members[0].name,
            content: body.content,
            files: [{ ...file, status: 'clean' }],
            created_at: '2026-11-29T12:11:00Z',
          },
        });
      }
      const after = new URL(request.url()).searchParams.get('after');
      const items =
        legacy && after === '0'
          ? [
              {
                id: 'legacy',
                sequence: 1,
                author_id: 'maria',
                author_name: 'Мария',
                files: [{ ...file, voice_duration_seconds: null, status: 'clean' }],
              },
            ]
          : [];
      return route.fulfill({ json: { items, next_cursor: legacy ? 1 : 0, has_more: false } });
    }
    if (path === '/api/v1/files') {
      if (request.method() === 'POST') {
        const bytes = request.postDataBuffer();
        const form = new Response(bytes ? Uint8Array.from(bytes) : undefined, {
          headers: { 'content-type': request.headers()['content-type'] },
        });
        voice.uploads.push(await form.formData());
        return route.fulfill({ status: 201, json: file });
      }
      return route.fulfill({
        json: {
          items: [],
          total: 0,
          upload: { max_size: 8 * 1024 * 1024, classifications: ['general'] },
        },
      });
    }
    if (path === '/api/v1/files/voice-file') {
      voice.scanReads++;
      return route.fulfill({ json: { ...file, status: voice.clean ? 'clean' : 'quarantined' } });
    }
    if (path === '/api/v1/files/voice-file/audio') {
      return route.fulfill({ contentType: file.media_type, body: audio });
    }
    if (path === '/api/v1/chats/unread-count') {
      return route.fulfill({ json: { unread: 0 } });
    }
    return route.fulfill({ json: { items: [], total: 0 } });
  });
  return voice;
}

test('mobile chat records, previews and sends a voice message after the file is clean', async ({
  page,
  browserName,
}, info) => {
  test.skip(!info.project.name.startsWith('mobile-'));
  await mockMicrophone(page);
  const voice = await mockChat(page);
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/chats?chat=team');

  const room = page.locator('.chat-room');
  const compose = room.getByRole('textbox', { name: 'Сообщение' });
  const tools = room.getByLabel('Вложения и упоминания');
  const record = room.getByRole('button', { name: 'Записать голосовое' });
  const sendText = room.getByRole('button', { name: 'Отправить', exact: true });
  const sendVoice = room.getByRole('button', { name: 'Отправить голосовое' });
  const stop = room.getByRole('button', { name: 'Остановить запись' });
  const preview = room.locator('audio[aria-label="Прослушать запись"]');

  await expect(record).toBeVisible();
  await expect(sendText).toHaveCount(0);
  await tools.click();
  await expect(room.getByRole('button', { name: 'Прикрепить файл' })).toBeVisible();
  await expect(room.getByRole('combobox', { name: 'Упомянуть участника' })).toBeVisible();
  await tools.click();

  await compose.fill('Текст');
  await expect(sendText).toBeVisible();
  await expect(record).toHaveCount(0);
  await compose.fill('');

  for (const control of [tools, compose, record]) {
    const box = await control.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
  }
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(1);

  await record.click();
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(preview).toHaveAttribute('src', /^blob:/);
  await expect(preview).toHaveAttribute('controls', '');
  await expect(room.locator('.message-voice-preview').getByText('0:01')).toBeVisible();
  await expect(sendVoice).toBeEnabled();
  await room.getByRole('button', { name: 'Удалить запись' }).click();
  await expect(preview).toHaveCount(0);
  await expect(record).toBeVisible();
  expect(voice.uploads).toEqual([]);
  expect(voice.posted).toEqual([]);

  await record.click();
  await stop.click();
  await sendVoice.click();
  await expect.poll(() => voice.scanReads).toBeGreaterThan(0);
  expect(voice.posted).toEqual([]);
  expect(voice.uploads).toHaveLength(1);
  const [upload] = voice.uploads;
  expect(upload.get('entity_type')).toBe('chat');
  expect(upload.get('entity_id')).toBe(chat.id);
  expect(upload.get('classification')).toBe('general');
  expect(upload.get('voice_duration_seconds')).toBe('1');
  const sound = upload.get('file');
  expect(sound).toMatchObject({ name: file.name, type: file.media_type });
  // WebKit interception preserves the form fields and file headers. Check its Blob bytes in the page.
  if (browserName === 'chromium') {
    expect(Buffer.from(await (sound as File).arrayBuffer())).toEqual(
      Buffer.from(audioSample, 'base64'),
    );
  }

  voice.clean = true;
  await expect
    .poll(() => voice.posted)
    .toEqual([{ content: '', file_ids: [file.id], mention_ids: [] }]);
  const player = room.locator('.message-list audio');
  await expect(player).toHaveAttribute('src', '/api/v1/files/voice-file/audio');
  await expect(player).toHaveAttribute('controls', '');
  await expect(player).toHaveAttribute('preload', 'none');
  await expect(room.locator('.message-list').getByText('0:01')).toBeVisible();
  await expect(preview).toHaveCount(0);
  await expect(record).toBeVisible();
  const capture = await page.evaluate(
    () => (window as Window & { voiceTestCapture?: unknown }).voiceTestCapture,
  );
  expect(capture).toEqual({
    requests: 2,
    released: 2,
    uploaded: [Array.from(Buffer.from(audioSample, 'base64'))],
  });
});

test('mobile chat displays duration from metadata for old voice messages before playback', async ({
  page,
}, info) => {
  test.skip(!info.project.name.startsWith('mobile-'));
  await mockChat(page, true);
  await page.goto('/chats?chat=team');
  const player = page.locator('.message-list audio');
  await expect(player).toHaveAttribute('preload', 'metadata');
  await expect(page.locator('.message-list .voice-duration')).toHaveText('0:01');
  await expect(player).toHaveJSProperty('paused', true);
});
