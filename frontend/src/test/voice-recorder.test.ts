import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useVoiceRecorder, VOICE_MAX_SECONDS } from '../lib/useVoiceRecorder';

const createObjectURL = vi.fn(() => 'blob:test-recording');
const revokeObjectURL = vi.fn();
const stopTrack = vi.fn();
const stream = {
  getTracks: () => [{ stop: stopTrack }],
} as unknown as MediaStream;
const getUserMedia = vi.fn<() => Promise<MediaStream>>();

class TestRecorder {
  static isTypeSupported = vi.fn<(type: string) => boolean>();
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  state: RecordingState = 'inactive';

  constructor(_stream: MediaStream, opts?: MediaRecorderOptions) {
    this.mimeType = opts?.mimeType ?? 'audio/webm';
  }

  start() {
    this.state = 'recording';
  }

  stop() {
    this.state = 'inactive';
    queueMicrotask(() => {
      const type = this.mimeType.includes(';') ? this.mimeType : `${this.mimeType};codecs=opus`;
      this.ondataavailable?.({ data: new Blob(['voice'], { type }) });
      this.onstop?.();
    });
  }
}

function renderRecorder(maxBytes?: number) {
  return renderHook(() => useVoiceRecorder(maxBytes));
}

describe('voice recording', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUserMedia.mockResolvedValue(stream);
    TestRecorder.isTypeSupported.mockImplementation(
      (type) => type === 'audio/mp4;codecs=mp4a.40.2',
    );
    vi.stubGlobal('MediaRecorder', TestRecorder);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('records only audio, normalizes the browser MIME, and revokes the preview on clear', async () => {
    const { result } = renderRecorder();
    expect(result.current.supported).toBe(true);
    await act(() => result.current.start());
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(TestRecorder.isTypeSupported).toHaveBeenCalledExactlyOnceWith(
      'audio/mp4;codecs=mp4a.40.2',
    );
    expect(result.current.status).toBe('recording');
    await act(async () => result.current.stop());
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(result.current.status).toBe('idle');
    expect(result.current.recording).toMatchObject({
      file: { type: 'audio/mp4', name: 'Голосовое сообщение.m4a' },
      url: 'blob:test-recording',
    });

    act(() => result.current.clear());
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-recording');
    expect(result.current.recording).toBeUndefined();
  });

  it('falls back to WebM when the browser cannot record MP4', async () => {
    TestRecorder.isTypeSupported.mockImplementation((type) => type === 'audio/webm');
    const { result } = renderRecorder();
    await act(() => result.current.start());
    await act(async () => result.current.stop());
    expect(result.current.recording?.file).toMatchObject({
      type: 'audio/webm',
      name: 'Голосовое сообщение.webm',
    });
  });

  it('explains denied permission and returns to idle', async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException('Access denied', 'NotAllowedError'));
    const { result } = renderRecorder();
    await act(() => result.current.start());
    expect(result.current.status).toBe('idle');
    expect(result.current.error?.message).toMatch(/Разрешите доступ к микрофону/);
    expect(result.current.recording).toBeUndefined();
  });

  it('releases a microphone granted after the user canceled the prompt', async () => {
    let allow!: (stream: MediaStream) => void;
    getUserMedia.mockReturnValueOnce(
      new Promise((resolve) => {
        allow = resolve;
      }),
    );
    const { result } = renderRecorder();
    let requested!: Promise<void>;
    act(() => {
      requested = result.current.start();
    });
    expect(result.current.status).toBe('requesting');

    act(() => result.current.cancel());
    await act(async () => {
      allow(stream);
      await requested;
    });
    expect(result.current.status).toBe('idle');
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(result.current.recording).toBeUndefined();
  });

  it('stops capture and keeps the recorded audio in the draft when hidden', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const { result } = renderRecorder();
    await act(() => result.current.start());

    visibility.mockReturnValue('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(result.current.status).toBe('idle');
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(result.current.recording?.file).toBeDefined();
  });

  it('ignores permission granted after the app is hidden', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    let allow!: (stream: MediaStream) => void;
    getUserMedia.mockReturnValueOnce(
      new Promise((resolve) => {
        allow = resolve;
      }),
    );
    const { result } = renderRecorder();
    let requested!: Promise<void>;
    act(() => {
      requested = result.current.start();
    });

    visibility.mockReturnValue('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      allow(stream);
      await requested;
    });
    expect(result.current.status).toBe('idle');
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(result.current.recording).toBeUndefined();
  });

  it('releases the active microphone without publishing a recording on unmount', async () => {
    const { result, unmount } = renderRecorder();
    await act(() => result.current.start());
    unmount();
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('rejects a recording larger than the server limit', async () => {
    const { result } = renderRecorder(4);
    await act(() => result.current.start());
    await act(async () => result.current.stop());
    expect(result.current.status).toBe('idle');
    expect(result.current.error?.message).toMatch(/превышает допустимый размер/);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(stopTrack).toHaveBeenCalledOnce();
  });

  it('stops and releases the microphone at the duration limit', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const { result } = renderRecorder();
    await act(() => result.current.start());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOICE_MAX_SECONDS * 1000);
    });
    expect(result.current.status).toBe('idle');
    expect(result.current.recording?.durationSeconds).toBe(VOICE_MAX_SECONDS);
    expect(stopTrack).toHaveBeenCalledOnce();
  });
});
