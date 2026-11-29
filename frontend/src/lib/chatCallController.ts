import { ApiError, errorMessage } from './api';
import { createChatCallApi, type CallInfo, type EndReason } from './chatCallApi';
import { createAudioPeer } from './chatCallPeer';
import { createRequestKey } from './requestKey';
import { setWork } from '../pwa/work';

type View = {
  enabled: boolean;
  phase: 'idle' | 'microphone' | 'incoming' | 'outgoing' | 'connecting' | 'connected' | 'other';
  call?: CallInfo;
  muted: boolean;
  remote?: MediaStream;
  notice?: string;
};

type LocalCall = {
  stream?: MediaStream;
  call?: CallInfo;
  peer?: ReturnType<typeof createAudioPeer>;
  after: number;
  proceeding: boolean;
  disconnectTimer?: number;
};

const terminalMessages = {
  ended: 'Звонок завершён.',
  declined: 'Вызов отклонён.',
  cancelled: 'Вызов отменён.',
  missed: 'Вызов остался без ответа.',
  failed: 'Не удалось установить аудиосоединение.',
};

export function canUseMicrophone() {
  return (
    typeof RTCPeerConnection !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function'
  );
}

function stopTracks(stream?: MediaStream) {
  stream?.getTracks().forEach((track) => track.stop());
}

function microphoneMessage(error: unknown) {
  if (error instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(error.name))
    return 'Разрешите доступ к микрофону и повторите попытку.';
  if (error instanceof DOMException && error.name === 'NotFoundError')
    return 'Подключите микрофон и повторите попытку.';
  return 'Не удалось включить микрофон.';
}

export function createChatCallController(userId: string) {
  const network = createChatCallApi(createRequestKey());
  const listeners = new Set<() => void>();
  const workId = Symbol('audio call');
  let view: View = { enabled: false, phase: 'idle', muted: false };
  let local: LocalCall | undefined;
  let ready = false;
  let generation = 0;
  let ignored: string | undefined;
  let polling = false;
  let pollAgain = false;
  let polledAt = 0;

  function publish(patch: Partial<View>) {
    view = { ...view, ...patch };
    listeners.forEach((listener) => listener());
  }

  function canPoll() {
    return ready && !document.hidden && navigator.onLine !== false;
  }

  function releaseLocal() {
    if (!local) return;
    const old = local;
    local = undefined;
    window.clearTimeout(old.disconnectTimer);
    old.peer?.close();
    stopTracks(old.stream);
    setWork(workId);
  }

  function finish(reason: EndReason, notice?: string) {
    const call = local?.call ?? view.call;
    generation++;
    releaseLocal();
    ignored = call?.id;
    publish({ phase: 'idle', call: undefined, remote: undefined, muted: false, notice });
    if (call?.can_control) {
      void network.end(call.id, reason).catch(() => {
        // The server lease expires when this device stops checking the call.
      });
    }
  }

  function failed(current: LocalCall, error?: unknown) {
    if (local !== current) return;
    finish(
      'failed',
      error instanceof ApiError && error.status === 409
        ? error.message
        : 'Не удалось установить аудиосоединение. Попробуйте позвонить снова.',
    );
  }

  function attachPeer(current: LocalCall, call: CallInfo, iceServers: RTCIceServer[]) {
    if (!current.stream || current.peer) return;
    window.clearTimeout(current.disconnectTimer);
    current.disconnectTimer = window.setTimeout(() => failed(current), 20_000);
    current.peer = createAudioPeer({
      microphone: current.stream,
      iceServers,
      send: (signal) => network.signal(call.id, signal),
      onAudio: (remote) => {
        if (local === current) publish({ remote });
      },
      onState: (state) => {
        if (local !== current) return;
        if (state === 'connected') {
          window.clearTimeout(current.disconnectTimer);
          current.disconnectTimer = undefined;
          publish({ phase: 'connected', notice: undefined });
        }
        if (state === 'failed' || state === 'closed') failed(current);
        if (state === 'disconnected') {
          window.clearTimeout(current.disconnectTimer);
          publish({ phase: 'connecting', notice: 'Восстанавливаем аудиосоединение…' });
          current.disconnectTimer = window.setTimeout(() => failed(current), 8000);
        }
      },
      onFailure: (error) => failed(current, error),
    });
    if (call.caller_id === userId)
      void current.peer.offer().catch((error) => failed(current, error));
  }

  function showCall(call: CallInfo) {
    if (call.id === ignored) return;
    if (call.status !== 'accepted' && call.status !== 'ringing') {
      const notify = local?.call?.id === call.id || view.call?.id === call.id;
      releaseLocal();
      ignored = call.id;
      publish({
        call: undefined,
        phase: 'idle',
        remote: undefined,
        muted: false,
        notice: notify ? terminalMessages[call.status] : undefined,
      });
      return;
    }
    if (!call.can_control) {
      releaseLocal();
      publish({ call, phase: 'other', remote: undefined, muted: false });
      return;
    }
    if (local?.call?.id === call.id) local.call = call;
    const phase =
      call.status === 'accepted'
        ? view.phase === 'connected'
          ? 'connected'
          : 'connecting'
        : call.caller_id === userId
          ? 'outgoing'
          : 'incoming';
    publish({ call, phase: local?.proceeding && call.status === 'ringing' ? 'microphone' : phase });
  }

  async function poll() {
    if (!canPoll() || !userId) return;
    if (polling) {
      pollAgain = true;
      return;
    }
    polling = true;
    try {
      do {
        pollAgain = false;
        polledAt = Date.now();
        const version = generation;
        const call = view.call;
        if (call && call.id !== ignored) {
          const current = local;
          const entry = current?.call?.id === call.id ? current : undefined;
          const data = await network.detail(call.id, entry?.after ?? 0);
          if (!canPoll() || generation !== version) continue;
          showCall(data.call);
          if (
            local &&
            local === entry &&
            data.call.can_control &&
            data.call.status === 'accepted'
          ) {
            const owner = local;
            try {
              attachPeer(owner, data.call, data.ice_servers);
              for (const signal of data.signals) {
                if (local !== owner) break;
                await owner.peer?.receive(signal);
                owner.after = signal.seq;
              }
            } catch (error) {
              failed(owner, error);
            }
          }
        } else {
          const active = await network.active();
          if (!canPoll() || generation !== version) continue;
          publish({ enabled: active.enabled === true });
          const next = active.call;
          if (next && next.id !== ignored && !local) {
            if (next.can_control && (next.status === 'accepted' || next.caller_id === userId)) {
              // Starting or accepting may have committed while its response was lost.
              // An abandoned call might no longer have a microphone on this device.
              ignored = next.id;
              void network
                .end(next.id, next.status === 'accepted' ? 'ended' : 'cancelled')
                .catch(() => {});
            } else showCall(next);
          }
          if (!active.call) ignored = undefined;
        }
      } while (pollAgain && canPoll());
    } catch (error) {
      if (error instanceof ApiError && [403, 404, 410].includes(error.status) && view.call) {
        generation++;
        releaseLocal();
        publish({ phase: 'idle', call: undefined, remote: undefined, muted: false });
      }
    } finally {
      polling = false;
    }
  }

  async function engage(command: () => Promise<CallInfo>, incoming?: CallInfo) {
    if (!canPoll() || !canUseMicrophone() || local || !view.enabled) return;
    generation++;
    const current: LocalCall = { call: incoming, after: 0, proceeding: true };
    local = current;
    setWork(workId, 'call');
    publish({ phase: 'microphone', notice: undefined });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
      if (local !== current || !canPoll()) {
        stopTracks(stream);
        if (local === current) {
          releaseLocal();
          publish({ phase: incoming ? 'incoming' : 'idle' });
        }
        return;
      }
      if (!stream.getAudioTracks().length) {
        stopTracks(stream);
        throw new Error('No audio track');
      }
      current.stream = stream;
      current.disconnectTimer = window.setTimeout(() => failed(current), 45_000);
    } catch (error) {
      if (local === current) {
        releaseLocal();
        publish({ phase: incoming ? 'incoming' : 'idle', notice: microphoneMessage(error) });
      }
      return;
    }

    try {
      const call = await command();
      if (local !== current) {
        if (call.can_control && (call.status === 'ringing' || call.status === 'accepted'))
          void network
            .end(call.id, call.status === 'ringing' ? 'cancelled' : 'ended')
            .catch(() => {});
        return;
      }
      generation++;
      current.call = call;
      current.proceeding = false;
      showCall(call);
      void poll();
    } catch (error) {
      if (local !== current) return;
      generation++;
      releaseLocal();
      publish({ phase: incoming ? 'incoming' : 'idle', notice: errorMessage(error) });
      void poll();
    }
  }

  return {
    getView: () => view,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setReady(value: boolean) {
      ready = value;
      if (ready) void poll();
    },
    poll,
    tick() {
      const period = ['other', 'connected', 'idle'].includes(view.phase) ? 4000 : 800;
      if (view.enabled && Date.now() - polledAt >= period) void poll();
    },
    suspend() {
      if (local) {
        const call = local.call;
        finish(
          call?.status === 'ringing'
            ? call.caller_id === userId
              ? 'cancelled'
              : 'declined'
            : 'ended',
          'Звонок остановлен.',
        );
      } else {
        generation++;
        publish({ phase: 'idle', call: undefined, remote: undefined, muted: false });
      }
    },
    start(chatId: string) {
      if (!view.call) void engage(() => network.start(chatId));
    },
    accept() {
      const { call, phase } = view;
      if (call?.can_control && phase === 'incoming')
        void engage(() => network.accept(call.id), call);
    },
    decline() {
      if (view.phase === 'incoming') finish('declined', 'Вызов отклонён.');
    },
    hangUp() {
      const call = local?.call;
      if (local)
        finish(
          call?.status === 'ringing'
            ? call.caller_id === userId
              ? 'cancelled'
              : 'declined'
            : 'ended',
          call ? 'Звонок завершён.' : undefined,
        );
    },
    toggleMute() {
      const stream = local?.stream;
      if (stream) {
        const muted = !view.muted;
        stream.getAudioTracks().forEach((track) => {
          track.enabled = !muted;
        });
        publish({ muted });
      }
    },
    dismiss() {
      publish({ notice: undefined });
    },
  };
}
