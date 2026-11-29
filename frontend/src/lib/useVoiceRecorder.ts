import { useEffect, useRef, useState } from 'react';

export const VOICE_MAX_SECONDS = 120;
export const VOICE_MAX_BYTES = 8 * 1024 * 1024;

const formats = [
  { type: 'audio/mp4', extension: 'm4a' },
  { type: 'audio/webm', extension: 'webm' },
  { type: 'audio/ogg', extension: 'ogg' },
] as const;

const preferredTypes = [
  'audio/mp4;codecs=mp4a.40.2',
  'audio/webm;codecs=opus',
  'audio/ogg;codecs=opus',
  ...formats.map(({ type }) => type),
];

type Status = 'idle' | 'requesting' | 'recording';

export type VoiceRecording = {
  file: File;
  url: string;
  durationSeconds: number;
};

type Capture = {
  stream?: MediaStream;
  recorder?: MediaRecorder;
  startedAt: number;
  stoppedAt?: number;
  timer?: number;
  onVisibilityChange?: () => void;
};

function releaseStream(capture: Capture) {
  for (const track of capture.stream?.getTracks() || []) track.stop();
  capture.stream = undefined;
}

function disposeCapture(capture: Capture) {
  window.clearInterval(capture.timer);
  if (capture.onVisibilityChange) {
    document.removeEventListener('visibilitychange', capture.onVisibilityChange);
  }
  const recorder = capture.recorder;
  if (recorder) {
    recorder.ondataavailable = recorder.onerror = recorder.onstop = null;
    try {
      if (recorder.state !== 'inactive') recorder.stop();
    } catch {
      // The recorder may become inactive before the browser dispatches its last events.
    }
  }
  releaseStream(capture);
}

function microphoneError(cause: unknown) {
  if (cause instanceof Error || cause instanceof DOMException) {
    if (cause.name === 'NotAllowedError' || cause.name === 'SecurityError') {
      return new Error('Разрешите доступ к микрофону в браузере и попробуйте снова.', { cause });
    }
    if (cause.name === 'NotFoundError') return new Error('Микрофон не найден.', { cause });
  }
  return new Error('Не удалось включить микрофон. Проверьте, доступен ли он.', { cause });
}

export function useVoiceRecorder(maxBytes = VOICE_MAX_BYTES) {
  const supported =
    typeof MediaRecorder !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof URL.createObjectURL === 'function';
  const active = useRef<Capture | null>(null);
  const previewUrl = useRef<string | undefined>(undefined);
  const [status, setStatus] = useState<Status>('idle');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [recording, setRecording] = useState<VoiceRecording>();
  const [error, setError] = useState<Error>();
  const sizeLimit = Number.isFinite(maxBytes)
    ? Math.min(maxBytes, VOICE_MAX_BYTES)
    : VOICE_MAX_BYTES;

  useEffect(
    () => () => {
      const capture = active.current;
      active.current = null;
      if (capture) disposeCapture(capture);
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
      previewUrl.current = undefined;
    },
    [],
  );

  function discardPreview() {
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    previewUrl.current = undefined;
    setRecording(undefined);
  }

  function complete(capture: Capture, failure?: Error) {
    if (active.current !== capture) return;
    active.current = null;
    disposeCapture(capture);
    setStatus('idle');
    setError(failure);
  }

  function stop() {
    const capture = active.current;
    const recorder = capture?.recorder;
    if (!capture || !recorder || capture.stoppedAt !== undefined || recorder.state === 'inactive')
      return;
    capture.stoppedAt = performance.now();
    window.clearInterval(capture.timer);
    try {
      recorder.stop();
      releaseStream(capture);
    } catch (cause) {
      complete(capture, new Error('Не удалось закончить запись.', { cause }));
    }
  }

  function cancel() {
    const capture = active.current;
    if (capture) complete(capture);
    discardPreview();
    setElapsedSeconds(0);
    setError(undefined);
  }

  async function start() {
    if (!supported || active.current || document.visibilityState === 'hidden') return;
    const capture: Capture = { startedAt: 0 };
    active.current = capture;
    capture.onVisibilityChange = () => {
      if (active.current !== capture || document.visibilityState !== 'hidden') return;
      if (capture.recorder) stop();
      else complete(capture);
    };
    document.addEventListener('visibilitychange', capture.onVisibilityChange);
    setStatus('requesting');
    setError(undefined);
    setElapsedSeconds(0);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (cause) {
      complete(capture, microphoneError(cause));
      return;
    }
    capture.stream = stream;
    if (active.current !== capture) {
      releaseStream(capture);
      return;
    }

    try {
      const mimeType = preferredTypes.find((type) => MediaRecorder.isTypeSupported?.(type));
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      capture.recorder = recorder;
      const chunks: Blob[] = [];
      let bytes = 0;
      recorder.ondataavailable = ({ data }) => {
        if (active.current !== capture || !data.size) return;
        bytes += data.size;
        if (bytes > sizeLimit) {
          complete(capture, new Error('Голосовое сообщение превышает допустимый размер файла.'));
          return;
        }
        chunks.push(data);
      };
      recorder.onerror = () =>
        complete(capture, new Error('Не удалось записать голосовое сообщение.'));
      recorder.onstop = () => {
        if (active.current !== capture) return;
        const availableType = chunks.find((chunk) => chunk.type)?.type || recorder.mimeType;
        const mime = availableType.split(';')[0].trim().toLowerCase();
        const format = formats.find(({ type }) => type === mime);
        if (!format || !bytes) {
          complete(
            capture,
            new Error(
              bytes
                ? 'Браузер записал звук в неподдерживаемом формате.'
                : 'Запись не содержит звука.',
            ),
          );
          return;
        }
        const stoppedAt = capture.stoppedAt ?? performance.now();
        const durationSeconds = Math.min(
          VOICE_MAX_SECONDS,
          Math.max(1, Math.round((stoppedAt - capture.startedAt) / 1000)),
        );
        complete(capture);
        try {
          const file = new File(chunks, `Голосовое сообщение.${format.extension}`, {
            type: format.type,
          });
          const url = URL.createObjectURL(file);
          previewUrl.current = url;
          setRecording({ file, url, durationSeconds });
          setElapsedSeconds(durationSeconds);
        } catch (cause) {
          setError(new Error('Не удалось подготовить голосовое сообщение.', { cause }));
        }
      };
      recorder.start(1000);
      capture.startedAt = performance.now();
      discardPreview();
      setStatus('recording');
      capture.timer = window.setInterval(() => {
        const seconds = Math.floor((performance.now() - capture.startedAt) / 1000);
        setElapsedSeconds(Math.min(seconds, VOICE_MAX_SECONDS));
        if (seconds >= VOICE_MAX_SECONDS) stop();
      }, 250);
    } catch (cause) {
      complete(capture, new Error('Не удалось начать запись голосового сообщения.', { cause }));
    }
  }

  return {
    supported,
    status,
    elapsedSeconds,
    recording,
    error,
    start,
    stop,
    cancel,
    clear: cancel,
  };
}
