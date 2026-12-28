import { renderHook, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useApi, useCommand, useDirtyProtection } from '../lib/hooks';
import * as apiModule from '../lib/api';

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  api: vi.fn(),
}));

describe('hooks/useApi', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('handles API errors correctly', async () => {
    const error = new Error('API Error');
    vi.mocked(apiModule.api).mockRejectedValueOnce(error);

    const { result } = renderHook(() => useApi('/test'));

    expect(result.current.loading).toBe(true);

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.error).toBe(error);
    expect(result.current.data).toBeUndefined();
  });
});

describe('hooks/useCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('submits when crypto.randomUUID is unavailable on an HTTP origin', async () => {
    const browserCrypto = globalThis.crypto;
    vi.stubGlobal('crypto', {
      getRandomValues: browserCrypto.getRandomValues.bind(browserCrypto),
    });
    vi.mocked(apiModule.api).mockResolvedValue({ id: 'new-seller' });

    const { result } = renderHook(() => useCommand());
    await act(async () => {
      await result.current.run('/sellers', { name: 'ООО Тест', currency: 'RUB' });
    });

    expect(apiModule.api).toHaveBeenCalledWith(
      '/sellers',
      expect.objectContaining({
        method: 'POST',
        key: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
      }),
    );
    expect(result.current.error).toBeUndefined();
  });

  it('uses same idempotency key for repeated commands if arguments are the same', async () => {
    let callCount = 0;
    let providedKey = '';

    vi.mocked(apiModule.api).mockImplementation(
      async (_path, init: Parameters<typeof apiModule.api>[1]) => {
        callCount++;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        providedKey = (init as any)?.key || '';
        if (callCount === 1) throw new Error('Network error');
        return { success: true };
      },
    );

    const { result } = renderHook(() => useCommand());

    // First run fails
    await act(async () => {
      try {
        await result.current.run('/test', { foo: 'bar' });
      } catch {
        // expected
      }
    });

    const firstKey = providedKey;
    expect(firstKey).toBeTruthy();
    expect(result.current.error).toBeDefined();

    // Second run succeeds with same key
    await act(async () => {
      const res = await result.current.run('/test', { foo: 'bar' });
      expect(res).toEqual({ success: true });
    });

    expect(providedKey).toBe(firstKey);
  });

  it('keeps an uncertain chat message replayable after refreshing data', async () => {
    const path = '/chats/team/messages';
    const body = { content: '', file_ids: ['voice-id'] };
    vi.mocked(apiModule.api)
      .mockRejectedValueOnce(
        Object.assign(new Error('Connection lost'), { code: 'result_unknown' }),
      )
      .mockResolvedValueOnce({ id: 'message-id' });
    const { result } = renderHook(() => useCommand());

    await act(async () => {
      await expect(result.current.run(path, body)).rejects.toThrow('Connection lost');
    });
    expect(result.current.uncertain).toBe(true);
    const firstKey = vi.mocked(apiModule.api).mock.calls[0][1]?.key;

    await act(async () => result.current.reconcile());
    expect(result.current.uncertain).toBe(false);
    await act(async () => {
      await expect(result.current.run(path, body)).resolves.toEqual({ id: 'message-id' });
    });
    expect(apiModule.api).toHaveBeenLastCalledWith(
      path,
      expect.objectContaining({ key: firstKey }),
    );
  });
});

describe('hooks/useDirtyProtection', () => {
  it('adds and removes beforeunload event listener for draft saving', () => {
    const addEventListenerSpy = vi.spyOn(window, 'addEventListener');
    const removeEventListenerSpy = vi.spyOn(window, 'removeEventListener');

    const { rerender, unmount } = renderHook(({ dirty }) => useDirtyProtection(dirty), {
      initialProps: { dirty: false },
    });

    expect(addEventListenerSpy).not.toHaveBeenCalledWith('beforeunload', expect.any(Function));

    rerender({ dirty: true });
    expect(addEventListenerSpy).toHaveBeenCalledWith('beforeunload', expect.any(Function));

    unmount();
    expect(removeEventListenerSpy).toHaveBeenCalledWith('beforeunload', expect.any(Function));
  });
});
