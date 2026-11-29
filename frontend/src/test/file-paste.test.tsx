import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError, api } from '../lib/api';
import { FilesPanel } from '../pages/Communication';

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  api: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api).mockImplementation(async (_path, options) =>
    options?.method === 'POST' ? { id: 'file-1' } : { items: [], total: 0 },
  );
});

it('uploads a screenshot pasted into the request', async () => {
  render(<FilesPanel entityType="request" entityId="request-1" />);
  const screenshot = new File(['png content'], 'clipboard.png', { type: 'image/png' });
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { items: [{ type: 'image/png', getAsFile: () => screenshot }] },
  });
  fireEvent(document, event);

  await waitFor(() =>
    expect(api).toHaveBeenCalledWith('/files', expect.objectContaining({ method: 'POST' })),
  );
  const upload = vi
    .mocked(api)
    .mock.calls.find(([path, options]) => path === '/files' && options?.method === 'POST');
  const body = upload?.[1]?.body as FormData;
  expect(body.get('entity_type')).toBe('request');
  expect(body.get('entity_id')).toBe('request-1');
  expect((body.get('file') as File).name).toMatch(/^Снимок-\d+\.png$/);
});

it('opens the file picker and uploads a selected PNG', async () => {
  const view = render(<FilesPanel entityType="request" entityId="request-1" />);
  const input = view.container.querySelector('input[type="file"]') as HTMLInputElement;
  const click = vi.spyOn(input, 'click');
  fireEvent.click(screen.getByRole('button', { name: 'Прикрепить файлы' }));
  expect(click).toHaveBeenCalledOnce();

  const screenshot = new File(['png content'], 'screenshot.png', { type: 'image/png' });
  fireEvent.change(input, { target: { files: [screenshot] } });
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith('/files', expect.objectContaining({ method: 'POST' })),
  );
  const upload = vi
    .mocked(api)
    .mock.calls.find(([path, options]) => path === '/files' && options?.method === 'POST');
  expect(((upload?.[1]?.body as FormData).get('file') as File).name).toBe('screenshot.png');
});

it('uploads several chosen files one after another and names those that failed', async () => {
  vi.mocked(api).mockImplementation(async (_path, options) => {
    if (options?.method !== 'POST') return { items: [], total: 0 };
    const file = (options.body as FormData).get('file') as File;
    if (file.name === 'broken.pdf') throw new Error('Файл не прошёл проверку');
    return { id: file.name };
  });
  const view = render(<FilesPanel entityType="request" entityId="request-1" />);
  const input = view.container.querySelector('input[type="file"]') as HTMLInputElement;
  expect(input.multiple).toBe(true);
  const files = ['invoice.pdf', 'broken.pdf', 'photo.png'].map(
    (name) => new File(['content'], name, { type: 'application/octet-stream' }),
  );
  fireEvent.change(input, { target: { files } });

  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('broken.pdf'));
  const sent = vi
    .mocked(api)
    .mock.calls.filter(([path, options]) => path === '/files' && options?.method === 'POST')
    .map(([, options]) => ((options?.body as FormData).get('file') as File).name);
  expect(sent).toEqual(['invoice.pdf', 'broken.pdf', 'photo.png']);
  expect(screen.getByRole('alert')).not.toHaveTextContent('invoice.pdf');
});

it('keeps the same upload key and file after the server response is lost', async () => {
  let responses = 0;
  vi.mocked(api).mockImplementation(async (_path, options) => {
    if (options?.method !== 'POST') return { items: [], total: 0 };
    if (++responses === 1) throw new ApiError(0, 'result_unknown', 'Ответ не получен.');
    return { id: 'accepted-file' };
  });
  const view = render(<FilesPanel entityType="request" entityId="request-1" />);
  const input = view.container.querySelector('input[type="file"]') as HTMLInputElement;
  const screenshot = new File(['synthetic png content'], 'screenshot.png', { type: 'image/png' });
  fireEvent.change(input, { target: { files: [screenshot] } });
  const retry = await screen.findByRole('button', { name: 'Повторить загрузку' });
  expect(screen.getByText(/screenshot\.png.*Результат не подтверждён/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Прикрепить файлы' })).toBeDisabled();
  fireEvent.click(retry);

  await waitFor(() => expect(responses).toBe(2));
  const sends = vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST');
  expect(sends[0][1]?.key).toEqual(sends[1][1]?.key);
  expect((sends[0][1]?.body as FormData).get('file')).toBe(
    (sends[1][1]?.body as FormData).get('file'),
  );
});

it('explains the HEIC camera format without sending it to the server', async () => {
  const view = render(<FilesPanel entityType="request" entityId="request-1" />);
  const input = view.container.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, {
    target: { files: [new File(['test'], 'camera.heic', { type: 'image/heic' })] },
  });
  expect(await screen.findByRole('alert')).toHaveTextContent('Выберите снимок в JPEG или PNG');
  expect(api).not.toHaveBeenCalledWith('/files', expect.objectContaining({ method: 'POST' }));
});
