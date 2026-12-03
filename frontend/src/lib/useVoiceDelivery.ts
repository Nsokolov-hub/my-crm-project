import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { useCommand } from './hooks';
import type { Entity } from './types';
import { setWork } from '../pwa/work';

const scanWaitMs = 10_000;

export function isVoiceAudio(mediaType: unknown) {
  return mediaType === 'audio/mp4' || mediaType === 'audio/webm' || mediaType === 'audio/ogg';
}

export function useVoiceDelivery(chatId: string) {
  const upload = useCommand();
  const [stage, setStage] = useState<'uploading' | 'scanning'>();
  const work = useRef(Symbol('voice-delivery'));
  const active = useRef<AbortController>(undefined);
  const uploaded = useRef<{ clip: File; file: Entity }>(undefined);

  useEffect(() => {
    const stopWhenHidden = () => {
      if (document.hidden) active.current?.abort();
    };
    document.addEventListener('visibilitychange', stopWhenHidden);
    return () => {
      document.removeEventListener('visibilitychange', stopWhenHidden);
      active.current?.abort();
    };
  }, []);

  async function prepare(clip: File, durationSeconds: number): Promise<string | undefined> {
    if (active.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setWork(work.current, 'pending');
    let scanTimer: number | undefined;
    try {
      if (uploaded.current?.clip !== clip) {
        setStage('uploading');
        const body = new FormData();
        body.set('file', clip);
        body.set('entity_type', 'chat');
        body.set('entity_id', chatId);
        body.set('classification', 'general');
        body.set('voice_duration_seconds', String(durationSeconds));
        const file = await upload.run<Entity>('/files', body);
        if (!file) return;
        uploaded.current = { clip, file };
      }

      let { file } = uploaded.current;
      signal.throwIfAborted();
      if (file.status === 'clean') return file.id;
      setStage('scanning');
      scanTimer = window.setTimeout(() => controller.abort('scan-timeout'), scanWaitMs);
      while (file.status === 'quarantined') {
        signal.throwIfAborted();
        file = await api<Entity>(`/files/${encodeURIComponent(file.id)}`, { signal });
        uploaded.current = { clip, file };
        if (file.status === 'quarantined') {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 750));
        }
      }
      signal.throwIfAborted();
      if (file.status === 'clean') return file.id;
      throw new Error('Проверка записи не пройдена. Запишите сообщение заново.');
    } catch (error) {
      if (signal.reason === 'scan-timeout') {
        throw new Error(
          'Запись ещё проверяется. Нажмите «Отправить голосовое» через несколько секунд.',
        );
      }
      throw error;
    } finally {
      window.clearTimeout(scanTimer);
      setWork(work.current);
      setStage(undefined);
      active.current = undefined;
    }
  }

  function clear() {
    uploaded.current = undefined;
  }

  return { prepare, clear, stage, uncertain: upload.uncertain };
}
