import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { Mic, MicOff, Phone, PhoneOff, Volume2, X } from 'lucide-react';
import { Button } from '../components/ui';
import { canUseMicrophone, createChatCallController } from '../lib/chatCallController';
import { useLiveEvents } from '../lib/liveEvents';
import { useAuth } from './Auth';
import '../styles/chat-call.scss';

const Context = createContext<{
  enabled: boolean;
  canDial: boolean;
  start: (chatId: string) => void;
}>({
  enabled: false,
  canDial: false,
  start: () => {},
});

export const useChatCalls = () => useContext(Context);

function CallAudio({ stream }: { stream: MediaStream }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [needPlay, setNeedPlay] = useState(false);
  useEffect(() => {
    const element = audio.current;
    if (!element) return;
    let current = true;
    element.srcObject = stream;
    void element.play().then(
      () => {
        if (current) setNeedPlay(false);
      },
      () => {
        if (current) setNeedPlay(true);
      },
    );
    return () => {
      current = false;
      element.pause();
      element.srcObject = null;
    };
  }, [stream]);
  return (
    <>
      <audio ref={audio} className="chat-call-audio" autoPlay aria-label="Звук разговора" />
      {needPlay && (
        <Button
          variant="secondary"
          onClick={() => {
            void audio.current?.play().then(
              () => setNeedPlay(false),
              () => setNeedPlay(true),
            );
          }}
        >
          <Volume2 size={17} aria-hidden="true" /> Включить звук
        </Button>
      )}
    </>
  );
}

type Controller = ReturnType<typeof createChatCallController>;

const titles = {
  idle: 'Аудиозвонок',
  microphone: 'Подключаем микрофон…',
  incoming: 'Входящий аудиозвонок',
  outgoing: 'Вызов…',
  connecting: 'Соединяем…',
  connected: 'Разговор',
  other: 'Звонок в другом окне',
};

function CallPanel({
  controller,
  view,
  ready,
}: {
  controller: Controller;
  view: ReturnType<Controller['getView']>;
  ready: boolean;
}) {
  const { call, phase, notice, remote, muted } = view;
  if (phase === 'idle' && !notice) return null;

  return (
    <section className="chat-call" aria-label="Аудиозвонок">
      <header className="chat-call-heading">
        <span role="status">{titles[phase]}</span>
        {phase === 'idle' && (
          <button
            type="button"
            className="icon-button"
            onClick={controller.dismiss}
            aria-label="Закрыть сообщение об аудиозвонке"
          >
            <X size={17} aria-hidden="true" />
          </button>
        )}
      </header>
      {call && <strong className="chat-call-peer">{call.peer_name}</strong>}
      {notice && (
        <p className="chat-call-notice" role="status">
          {notice}
        </p>
      )}
      {phase === 'incoming' && !canUseMicrophone() && (
        <p className="chat-call-notice">Микрофон недоступен в этом браузере.</p>
      )}
      <div className="chat-call-controls">
        {phase === 'incoming' && (
          <>
            <Button onClick={controller.accept} disabled={!ready || !canUseMicrophone()}>
              <Phone size={17} aria-hidden="true" /> Принять вызов
            </Button>
            <Button variant="secondary" onClick={controller.decline} disabled={!ready}>
              <PhoneOff size={17} aria-hidden="true" /> Отклонить вызов
            </Button>
          </>
        )}
        {(phase === 'microphone' || phase === 'outgoing') && (
          <Button variant="secondary" onClick={controller.hangUp}>
            <PhoneOff size={17} aria-hidden="true" /> Отменить звонок
          </Button>
        )}
        {(phase === 'connected' || phase === 'connecting') && (
          <>
            <Button variant="secondary" onClick={controller.toggleMute} aria-pressed={muted}>
              {muted ? (
                <MicOff size={17} aria-hidden="true" />
              ) : (
                <Mic size={17} aria-hidden="true" />
              )}
              {muted ? 'Включить микрофон' : 'Выключить микрофон'}
            </Button>
            <Button variant="danger" onClick={controller.hangUp}>
              <PhoneOff size={17} aria-hidden="true" /> Завершить звонок
            </Button>
          </>
        )}
        {remote && <CallAudio stream={remote} />}
      </div>
    </section>
  );
}

export function ChatCallProvider({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const userId = auth.session?.user.id ?? '';
  const permitted = Boolean(userId && auth.can('chats.use'));
  const ready = permitted && auth.phase === 'ready';
  const controller = useMemo(() => createChatCallController(userId), [userId]);
  const view = useSyncExternalStore(controller.subscribe, controller.getView);

  useEffect(() => {
    if (!permitted) return;
    const visibility = () => {
      if (document.hidden) controller.suspend();
      else void controller.poll();
    };
    const suspend = () => controller.suspend();
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('offline', suspend);
    window.addEventListener('crm:before-logout', suspend);
    const timer = window.setInterval(controller.tick, 400);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('offline', suspend);
      window.removeEventListener('crm:before-logout', suspend);
      controller.setReady(false);
      controller.suspend();
    };
  }, [controller, permitted]);
  useEffect(() => {
    if (auth.phase === 'offline' || auth.phase === 'error' || auth.phase === 'logout')
      controller.suspend();
    controller.setReady(ready);
  }, [auth.phase, controller, ready]);
  useLiveEvents((event) => {
    if (event.kind === 'call' || event.kind === 'resync') void controller.poll();
  });

  const enabled = permitted && view.enabled;
  const canDial = enabled && ready && canUseMicrophone() && !view.call && view.phase === 'idle';
  const access = useMemo(
    () => ({ enabled, canDial, start: controller.start }),
    [canDial, controller, enabled],
  );

  return (
    <Context.Provider value={access}>
      {children}
      {permitted && <CallPanel controller={controller} view={view} ready={ready} />}
    </Context.Provider>
  );
}
