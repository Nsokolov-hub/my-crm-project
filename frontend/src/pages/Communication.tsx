import {
  ArrowLeft,
  Bell,
  Check,
  CheckCheck,
  Download,
  MessageSquare,
  Mic,
  Paperclip,
  Phone,
  Plus,
  RotateCw,
  Send,
  Square,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../app/Auth';
import { useChatCalls } from '../app/ChatCalls';
import { RecordForm } from '../components/Form';
import {
  Badge,
  Button,
  DataTable,
  Empty,
  ErrorBox,
  Loading,
  Modal,
  PageHeading,
  Pagination,
  Section,
} from '../components/ui';
import { ApiError, api, download } from '../lib/api';
import { date } from '../lib/format';
import { useApi, useCommand, useDirtyProtection, usePolling } from '../lib/hooks';
import { useMobileViewport } from '../lib/useMobileViewport';
import { isVoiceAudio, useVoiceDelivery } from '../lib/useVoiceDelivery';
import { useVoiceRecorder } from '../lib/useVoiceRecorder';
import { useLive, useLiveEvents } from '../lib/liveEvents';
import type { Entity, Field, Page } from '../lib/types';
import { isAppleStandalone } from '../pwa/install';
import { confirmNavigation } from '../pwa/work';
const FILE_CLASSIFICATIONS = [
  { value: 'general', label: 'Общий для объекта' },
  { value: 'purchase', label: 'Закупочные данные' },
  { value: 'calculation', label: 'Расчёт' },
  { value: 'reward', label: 'Вознаграждение' },
  { value: 'profit', label: 'Прибыль' },
];

type FilePage = Page & { upload?: { max_size: number; classifications: string[] } | null };
type UploadItem = {
  name: string;
  size: number;
  id?: string;
  status:
    'Ожидает отправки' | 'Отправляется…' | 'На проверке' | 'Ошибка' | 'Результат не подтверждён';
};

type UploadRetry = { files: File[]; first: number; classification: string; unknown: boolean };

export function FilesPanel({
  entityType,
  entityId,
  onAttach,
  initialFile,
  archiveName = 'Вложения',
}: {
  entityType: string;
  entityId: string;
  onAttach?: (file: Entity) => void;
  initialFile?: File;
  /** The name of the zip archive the chosen files are downloaded in. */
  archiveName?: string;
}) {
  const [error, setError] = useState<unknown>();
  // Business remark of 22 October 2026: certificates go to the client as one archive.
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [uploadItems, setUploadItems] = useState<UploadItem[]>([]);
  const [retryBatch, setRetryBatch] = useState<UploadRetry>();
  const [autoAttachId, setAutoAttachId] = useState<string>();
  const files = useApi<FilePage>(
    `/files?entity_type=${entityType}&entity_id=${entityId}&page_size=100`,
  );
  const refreshFiles = files.refresh;
  const [selectedClassification, setClassification] = useState('general');
  const classifications = FILE_CLASSIFICATIONS.filter(
    (option) => !files.data?.upload || files.data.upload.classifications.includes(option.value),
  );
  const classification = classifications.some((option) => option.value === selectedClassification)
    ? selectedClassification
    : classifications[0]?.value;
  const canUpload = Boolean(classification) && files.data?.upload !== null;
  const maximum = files.data?.upload?.max_size;
  const receivedFile = useRef<File | undefined>(undefined);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploading = useRef(false);
  const operation = useCommand();
  const run = operation.run;
  const retryAvailable =
    retryBatch && (!retryBatch.unknown || operation.uncertain) ? retryBatch : undefined;
  const scanning = Boolean(
    files.data?.items.some((f) => f.status === 'quarantined' || f.status === 'pending'),
  );
  usePolling(refreshFiles, scanning ? 5000 : null);
  useLiveEvents((event) => {
    if (event.kind === 'file' || event.kind === 'resync') refreshFiles();
  });

  const upload = useCallback(
    async (batch: File[], retry?: UploadRetry) => {
      const fileClassification = retry?.classification || classification;
      if (!canUpload || !fileClassification || uploading.current) return;
      uploading.current = true;
      setBusy(true);
      setError(undefined);
      if (!retry)
        setUploadItems(
          batch.map((file) => ({ name: file.name, size: file.size, status: 'Ожидает отправки' })),
        );
      setRetryBatch(undefined);
      const failed: string[] = [];
      let lastError: unknown;
      const status = (index: number, next: UploadItem['status'], id?: string) =>
        setUploadItems((items) =>
          items.map((item, i) =>
            i === index + (retry?.first || 0) ? { ...item, status: next, id } : item,
          ),
        );
      try {
        for (const [index, file] of batch.entries()) {
          status(index, 'Отправляется…');
          try {
            if (/\.hei[cf]$/i.test(file.name) || /^image\/hei[cf](?:-sequence)?$/i.test(file.type))
              throw new Error(
                'Формат HEIC/HEIF не поддерживается. Выберите снимок в JPEG или PNG.',
              );
            if (maximum !== undefined && file.size > maximum)
              throw new Error(`Максимальный размер файла — ${fileSize(maximum)}.`);
            const form = new FormData();
            form.set('file', file);
            form.set('entity_type', entityType);
            form.set('entity_id', entityId);
            form.set('classification', fileClassification);
            const result = await run<Entity>('/files', form);
            if (!result) break;
            status(index, 'На проверке', result.id);
            if (onAttach && file === initialFile) setAutoAttachId(result.id);
          } catch (e) {
            failed.push(file.name);
            lastError = e;
            if (
              e instanceof ApiError &&
              ['result_unknown', 'offline', 'session_unverified'].includes(e.code)
            ) {
              const unknown = retry?.unknown === true || e.code === 'result_unknown';
              status(index, unknown ? 'Результат не подтверждён' : 'Ожидает отправки');
              setRetryBatch({
                files: batch.slice(index),
                first: (retry?.first || 0) + index,
                classification: fileClassification,
                unknown,
              });
              break;
            }
            status(index, 'Ошибка');
          }
        }
      } finally {
        uploading.current = false;
        setBusy(false);
        refreshFiles();
      }
      if (failed.length) {
        const message =
          `${failed.join(', ')}. ${lastError instanceof Error ? lastError.message : ''}`.trim();
        setError(
          lastError instanceof ApiError
            ? new ApiError(
                lastError.status,
                lastError.code,
                message,
                lastError.field,
                lastError.requestId,
                lastError.fields,
              )
            : new Error(message, { cause: lastError }),
        );
      }
    },
    [
      canUpload,
      classification,
      entityType,
      entityId,
      initialFile,
      maximum,
      onAttach,
      refreshFiles,
      run,
    ],
  );
  useEffect(() => {
    const ready = files.data?.items.find(
      (row) => row.id === autoAttachId && row.status === 'clean',
    );
    if (!ready || !onAttach) return;
    setAutoAttachId(undefined);
    onAttach(ready);
  }, [autoAttachId, files.data, onAttach]);
  useEffect(() => {
    if (!initialFile || !canUpload || receivedFile.current === initialFile) return;
    receivedFile.current = initialFile;
    void upload([initialFile]);
  }, [canUpload, initialFile, upload]);
  useEffect(() => {
    const paste = (event: ClipboardEvent) => {
      const item = Array.from(event.clipboardData?.items || []).find((entry) =>
        entry.type.startsWith('image/'),
      );
      const source = item?.getAsFile();
      if (!source || !canUpload || busy || retryAvailable) return;
      event.preventDefault();
      const extension =
        source.type === 'image/jpeg' ? 'jpg' : source.type === 'image/gif' ? 'gif' : 'png';
      void upload([new File([source], `Снимок-${Date.now()}.${extension}`, { type: source.type })]);
    };
    document.addEventListener('paste', paste);
    return () => document.removeEventListener('paste', paste);
  }, [canUpload, upload, busy, retryAvailable]);
  return (
    <Section
      title={entityType === 'calendar_entry' ? 'Счёт и документы платежа' : 'Вложения'}
      description={
        entityType === 'calendar_entry'
          ? 'Загрузите счёт в PDF, Excel или изображение. Файл станет доступен после проверки.'
          : 'Прикрепите один или несколько файлов, архив ZIP (например, сертификаты) или вставьте снимок через Ctrl+V / ⌘V. Файлы станут доступны после проверки. Отметьте файлы, чтобы скачать их одним архивом.'
      }
    >
      <ErrorBox error={error || files.error} />
      {autoAttachId && <p>Снимок проверяется и будет приложен к сообщению автоматически.</p>}
      <div className="inline-actions">
        {canUpload && (
          <>
            <Button
              type="button"
              variant="secondary"
              busy={busy}
              disabled={Boolean(retryAvailable)}
              onClick={() => fileInput.current?.click()}
            >
              <Paperclip size={16} />
              {busy ? 'Загрузка файлов…' : 'Прикрепить файлы'}
            </Button>
            <input
              ref={fileInput}
              hidden
              type="file"
              multiple
              aria-label="Файлы для загрузки"
              accept={
                '.pdf,.png,.jpg,.jpeg,.gif,.txt,.csv,.xlsx,.docx,.zip' +
                (entityType === 'chat' ? ',audio/mp4,audio/webm,audio/ogg,.m4a,.webm,.ogg' : '')
              }
              disabled={busy || Boolean(retryAvailable)}
              onChange={(event) => {
                const batch = Array.from(event.target.files || []);
                event.currentTarget.value = '';
                if (batch.length) void upload(batch);
              }}
            />
            <select
              aria-label="Класс доступа к файлу"
              value={classification}
              disabled={busy || Boolean(retryAvailable)}
              onChange={(event) => setClassification(event.target.value)}
            >
              {classifications.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </>
        )}
        {retryAvailable && (
          <Button
            variant="secondary"
            busy={busy}
            onClick={() => void upload(retryAvailable.files, retryAvailable)}
          >
            Повторить загрузку
          </Button>
        )}
        {chosen.length > 0 && (
          <Button
            type="button"
            variant="secondary"
            onClick={() =>
              void download(
                `/files/archive?ids=${chosen.join(',')}&name=${encodeURIComponent(archiveName)}`,
                `${archiveName}.zip`,
              ).catch(setError)
            }
          >
            <Download size={16} />
            Скачать архивом ({chosen.length})
          </Button>
        )}
      </div>
      {canUpload && maximum !== undefined && (
        <p className="muted">До {fileSize(maximum)} на файл.</p>
      )}
      {uploadItems.length > 0 && (
        <ul aria-label="Состояние загрузки" aria-live="polite">
          {uploadItems.map(
            ({ name, size, status, id }, index) =>
              (!id || !files.data?.items.some((row) => row.id === id)) && (
                <li key={index}>
                  {name} · {fileSize(size)} · {status}
                </li>
              ),
          )}
        </ul>
      )}
      {files.loading ? (
        <Loading />
      ) : (
        <DataTable
          cardsOnMobile
          rows={files.data?.items || []}
          columns={[
            {
              key: 'chosen',
              label: 'В архив',
              sortable: false,
              render: (r) => (
                <input
                  type="checkbox"
                  aria-label={`Добавить в архив ${String(r.original_name || r.name)}`}
                  disabled={r.status !== 'clean'}
                  checked={chosen.includes(String(r.id))}
                  onChange={(event) =>
                    setChosen((current) =>
                      event.target.checked
                        ? [...current, String(r.id)]
                        : current.filter((id) => id !== String(r.id)),
                    )
                  }
                />
              ),
            },
            { key: 'name', label: 'Файл', render: (r) => String(r.original_name || r.name) },
            {
              key: 'size',
              label: 'Размер',
              render: (r) => fileSize(Number(r.size)),
            },
            {
              key: 'status',
              label: 'Проверка',
              render: (r) =>
                r.status === 'quarantined' || r.status === 'pending' ? (
                  'Проверяется…'
                ) : r.status === 'scan_failed' ? (
                  'Не удалось проверить файл'
                ) : (
                  <Badge value={r.status} />
                ),
            },
            {
              key: 'actions',
              label: 'Действия',
              render: (r) => (
                <div className="inline-actions compact">
                  <Button
                    variant="ghost"
                    disabled={r.status !== 'clean'}
                    onClick={() =>
                      void download(
                        `/files/${r.id}/download`,
                        String(r.original_name || r.name),
                      ).catch(setError)
                    }
                  >
                    <Download size={15} />
                    Скачать
                  </Button>
                  {onAttach && (
                    <Button
                      variant="ghost"
                      disabled={r.status !== 'clean'}
                      onClick={() => onAttach(r)}
                    >
                      В сообщение
                    </Button>
                  )}
                  <button
                    className="icon-button"
                    title="Скопировать идентификатор файла"
                    aria-label="Скопировать идентификатор файла"
                    onClick={() => void navigator.clipboard.writeText(r.id).catch(setError)}
                  >
                    ID
                  </button>
                </div>
              ),
            },
          ]}
        />
      )}
    </Section>
  );
}
function fileSize(bytes: number) {
  if (bytes >= 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toLocaleString('ru', { maximumFractionDigits: 2 })} МиБ`;
  if (bytes >= 1024) return `${Math.ceil(bytes / 1024)} КиБ`;
  return `${bytes} Б`;
}

type MessagePage = Page & {
  next_cursor: number;
  has_more: boolean;
  read_sequence: number;
  read_receipts: Record<string, number>;
  last_deletion: number;
  deleted_messages: { id: string; deleted_at: string | null }[];
};

function VoiceDuration({ seconds }: { seconds: number }) {
  return (
    <time
      className="voice-duration"
      dateTime={`PT${seconds}S`}
      aria-label={`Длительность ${seconds} сек.`}
    >
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
    </time>
  );
}

function VoiceMessage({
  src,
  duration,
  onError,
}: {
  src: string;
  duration: unknown;
  onError: () => void;
}) {
  const [discovered, setDiscovered] = useState<number>();
  const probing = useRef(false);
  const saved = typeof duration === 'number' && duration > 0 ? duration : undefined;
  const seconds = saved ?? discovered;

  function updateDuration(audio: HTMLAudioElement) {
    if (!saved && Number.isFinite(audio.duration) && audio.duration > 0) {
      setDiscovered(Math.max(1, Math.round(audio.duration)));
    }
  }

  return (
    <div className="message-voice-player">
      <audio
        className="message-voice"
        aria-label="Голосовое сообщение"
        controls
        preload={saved ? 'none' : 'metadata'}
        src={src}
        onError={onError}
        onLoadedMetadata={({ currentTarget: audio }) => {
          updateDuration(audio);
          // Chromium reports an infinite duration for older streaming WebM recordings
          // until a seek lets it find the end of the last cluster.
          if (!saved && audio.duration === Infinity && audio.paused && !audio.currentTime) {
            try {
              audio.currentTime = 1e10;
              probing.current = true;
            } catch {
              // Duration may become available when playback starts.
            }
          }
        }}
        onDurationChange={({ currentTarget }) => updateDuration(currentTarget)}
        onSeeked={({ currentTarget: audio }) => {
          if (!probing.current) return;
          probing.current = false;
          updateDuration(audio);
          if (audio.paused && audio.currentTime) audio.currentTime = 0;
        }}
      />
      {seconds !== undefined && <VoiceDuration seconds={seconds} />}
    </div>
  );
}

function MessageReceipt({
  authorId,
  sequence,
  receipts,
}: {
  authorId: string;
  sequence: number;
  receipts: Record<string, number>;
}) {
  const others = Object.entries(receipts).filter(([id]) => id !== authorId);
  if (!others.length) return null;
  const read = others.filter(([, through]) => through >= sequence).length;
  const Icon = read ? CheckCheck : Check;
  const label =
    read === 0
      ? 'Отправлено'
      : read === others.length
        ? 'Прочитано'
        : `Прочитано ${read} из ${others.length}`;
  return (
    <span className="message-receipt">
      <Icon size={14} aria-hidden="true" />
      {label}
    </span>
  );
}

function useChatHeight(active: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const room = ref.current;
    if (!active || !room) return;
    const viewport = window.visualViewport;
    const appleStandalone = isAppleStandalone();
    let frame = 0;
    let keyboardTimer = 0;
    let shift = 0;
    const measure = () => {
      // iOS standalone can report a keyboard offset even when the visible origin has not moved.
      // The room rectangle still accounts for actual document scrolling.
      const viewportTop = appleStandalone && viewport?.scale === 1 ? 0 : (viewport?.offsetTop ?? 0);
      const bottom = viewportTop + (viewport?.height ?? window.innerHeight);
      const roomTop = room.getBoundingClientRect().top - shift;
      shift = Math.max(0, Math.round(viewportTop - roomTop));
      const height = Math.max(0, Math.floor(bottom - roomTop - shift));
      room.style.setProperty('--chat-viewport-shift', `${shift}px`);
      room.style.setProperty('--chat-available-height', `${height}px`);
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const onFieldFocus = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLTextAreaElement)) return;
      schedule();
      // WebKit can settle the viewport after the keyboard animation and its resize event.
      window.clearTimeout(keyboardTimer);
      keyboardTimer = window.setTimeout(schedule, 450);
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    observer?.observe(document.body);
    window.scrollTo(0, 0);
    measure();
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, { passive: true });
    viewport?.addEventListener('resize', schedule);
    viewport?.addEventListener('scroll', schedule);
    room.addEventListener('focusin', onFieldFocus);
    room.addEventListener('focusout', onFieldFocus);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(keyboardTimer);
      observer?.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule);
      viewport?.removeEventListener('resize', schedule);
      viewport?.removeEventListener('scroll', schedule);
      room.removeEventListener('focusin', onFieldFocus);
      room.removeEventListener('focusout', onFieldFocus);
      room.style.removeProperty('--chat-viewport-shift');
      room.style.removeProperty('--chat-available-height');
    };
  }, [active]);
  return ref;
}

export function ChatRoom({
  chat,
  onBack,
  compact = false,
  auditView = false,
}: {
  chat: Entity;
  onBack?: () => void;
  compact?: boolean;
  auditView?: boolean;
}) {
  const auth = useAuth();
  const calls = useChatCalls();
  const [messages, setMessages] = useState<Entity[]>([]);
  const [receipts, setReceipts] = useState<Record<string, number>>({});
  const [deleteTarget, setDeleteTarget] = useState<Entity>();
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<unknown>();
  const [text, setText] = useState('');
  const [error, setError] = useState<unknown>();
  const [loadError, setLoadError] = useState<unknown>();
  const [filesOpen, setFilesOpen] = useState(false);
  const [pastedFile, setPastedFile] = useState<File>();
  const [membersOpen, setMembersOpen] = useState(false);
  const [attached, setAttached] = useState<Entity[]>([]);
  const [mentionIds, setMentionIds] = useState<string[]>([]);
  const voice = useVoiceRecorder();
  const delivery = useVoiceDelivery(chat.id);
  const [composeError, setComposeError] = useState<unknown>();
  const sending = useRef(false);
  const compose = useRef<HTMLTextAreaElement>(null);
  const tools = useRef<HTMLDetailsElement>(null);
  const clearDraft = useDirtyProtection(
    Boolean(
      voice.recording || voice.status !== 'idle' || (compact && (text.trim() || attached.length)),
    ),
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const members = (chat.members || []) as Entity[];
  const memberNames = members.map((member) => String(member.name)).join(', ');
  const Heading = compact ? 'h1' : 'h2';
  const listRef = useRef<HTMLDivElement>(null);
  const operation = useCommand();
  const reload = useRef<() => void>(() => {});
  const canSend = !auth.session || auth.phase === 'ready';
  const ready = useRef(canSend);
  useEffect(() => {
    ready.current = canSend;
    if (canSend) reload.current();
  }, [canSend]);
  useEffect(() => {
    let stopped = false;
    let loading = false;
    let pending = false;
    let cursor = 0;
    let markedRead = 0;
    let deletionCursor: number | undefined;
    setMessages([]);
    setReceipts({});
    setLoadError(undefined);
    async function load() {
      if (stopped || document.visibilityState === 'hidden') return;
      if (loading) {
        pending = true;
        return;
      }
      loading = true;
      try {
        let more = true;
        while (more && !stopped) {
          const query = new URLSearchParams({ after: String(cursor), limit: '100' });
          if (deletionCursor !== undefined) query.set('deleted_after', String(deletionCursor));
          if (auditView) query.set('scope', 'other');
          const page = await api<MessagePage>(`/chats/${chat.id}/messages?${query}`);
          if (stopped) break;
          cursor = page.next_cursor;
          deletionCursor = page.last_deletion;
          markedRead = Math.max(markedRead, page.read_sequence ?? 0);
          const deleted = new Map(
            (page.deleted_messages ?? []).map((row) => [row.id, row.deleted_at]),
          );
          setReceipts(page.read_receipts ?? {});
          setMessages((current) => {
            const byId = new Map(current.map((m) => [m.id, m]));
            for (const m of page.items) byId.set(m.id, m);
            for (const [id, deletedAt] of deleted) {
              const previous = byId.get(id);
              if (!deletedAt) byId.delete(id);
              else if (previous) byId.set(id, { ...previous, deleted_at: deletedAt });
            }
            return [...byId.values()].sort((a, b) => Number(a.sequence) - Number(b.sequence));
          });
          more = page.has_more;
        }
        if (!stopped && !auditView && ready.current && !document.hidden && cursor > markedRead) {
          await api(`/chats/${chat.id}/read`, {
            method: 'POST',
            body: { through: cursor },
          });
          markedRead = cursor;
          window.dispatchEvent(new Event('crm:chats-read'));
        }
        if (!stopped) setLoadError(undefined);
      } catch (e) {
        if (!stopped) {
          if (e instanceof ApiError && [403, 404].includes(e.status)) setMessages([]);
          setLoadError(e);
        }
      } finally {
        loading = false;
        if (pending) {
          pending = false;
          void load();
        }
      }
    }
    void load();
    reload.current = () => void load();
    const online = () => void load();
    window.addEventListener('online', online);
    document.addEventListener('visibilitychange', online);
    return () => {
      stopped = true;
      reload.current = () => {};
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', online);
    };
  }, [chat.id, auditView]);
  usePolling(() => reload.current(), 4000);
  useLiveEvents((event) => {
    if (event.kind === 'resync' || (event.kind === 'chat' && event.chat === chat.id))
      reload.current();
  });
  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages.length]);
  useEffect(() => {
    if (compact) heading.current?.focus({ preventScroll: true });
  }, [compact, chat.id]);
  const hasContent = Boolean(text.trim() || attached.length || voice.recording);
  const busy = Boolean(operation.busy || delivery.stage);
  const canRecord = voice.supported && auth.can('files.upload');
  const clip = voice.recording;
  const capturing = voice.status !== 'idle';
  const uncertain = operation.uncertain || delivery.uncertain;
  const sendLabel = uncertain ? 'Повторить отправку' : clip ? 'Отправить голосовое' : 'Отправить';

  function discardVoice() {
    voice.clear();
    delivery.clear();
    setComposeError(undefined);
  }

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (auditView || sending.current || capturing || !hasContent || !canSend) return;
    sending.current = true;
    setComposeError(undefined);
    try {
      const voiceId = clip ? await delivery.prepare(clip.file, clip.durationSeconds) : undefined;
      if (clip && !voiceId) return;
      const result = await operation.run<Entity>(`/chats/${chat.id}/messages`, {
        content: text,
        file_ids: [...attached.map((file) => file.id), ...(voiceId ? [voiceId] : [])],
        mention_ids: mentionIds,
      });
      if (!result) return;
      setMessages((current) =>
        current.some((message) => message.id === result.id) ? current : [...current, result],
      );
      clearDraft();
      setText('');
      setAttached([]);
      setMentionIds([]);
      discardVoice();
    } catch (issue) {
      if (!(issue instanceof DOMException && issue.name === 'AbortError')) setComposeError(issue);
    } finally {
      sending.current = false;
    }
  }

  async function deleteMessage() {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(undefined);
    try {
      const result = await api<{ id: string; deleted_at: string }>(
        `/chats/${chat.id}/messages/${deleteTarget.id}`,
        { method: 'DELETE' },
      );
      setMessages((current) =>
        auth.can('admin.users')
          ? current.map((row) =>
              row.id === result.id ? { ...row, deleted_at: result.deleted_at } : row,
            )
          : current.filter((row) => row.id !== result.id),
      );
      setDeleteTarget(undefined);
      reload.current();
    } catch (issue) {
      setDeleteError(issue);
    } finally {
      setDeleteBusy(false);
    }
  }

  function mention(id: string) {
    const member = members.find((row) => row.id === id);
    if (!member) return;
    setMentionIds((value) => [...new Set([...value, member.id])]);
    setText((value) => `${value}@${member.name} `);
    if (tools.current) tools.current.open = false;
    compose.current?.focus();
  }
  return (
    <div className="chat-room">
      <header>
        {compact && onBack && (
          <button
            type="button"
            className="icon-button chat-back"
            aria-label="Назад к обсуждениям"
            onClick={onBack}
          >
            <ArrowLeft size={21} aria-hidden="true" />
          </button>
        )}
        <div className="chat-room-heading">
          <Heading ref={heading} tabIndex={compact ? -1 : undefined} className="chat-room-title">
            {String(chat.title)}
          </Heading>
          {Boolean(chat.description) && <small>{String(chat.description)}</small>}
          <small>{memberNames}</small>
        </div>
        <div className="inline-actions compact chat-room-actions">
          {!auditView && chat.kind === 'direct' && calls.enabled && (
            <button
              type="button"
              className="icon-button"
              aria-label="Позвонить"
              disabled={!calls.canDial || capturing || busy}
              onClick={() => calls.start(chat.id)}
            >
              <Phone size={18} aria-hidden="true" />
            </button>
          )}
          {!auditView && (
            <button
              type="button"
              className="icon-button"
              aria-label="Участники"
              onClick={() => setMembersOpen(true)}
            >
              <Users size={18} aria-hidden="true" />
            </button>
          )}
          {!compact && onBack && (
            <button
              type="button"
              className="icon-button"
              aria-label="Назад к обсуждениям"
              onClick={onBack}
            >
              <X size={19} aria-hidden="true" />
            </button>
          )}
        </div>
      </header>
      <ErrorBox error={composeError || voice.error || operation.error || loadError || error} />
      <div className="message-list" ref={listRef}>
        {messages.length ? (
          messages.map((message) => {
            const own = message.author_id === auth.session?.user.id;
            const deleted = Boolean(message.deleted_at);
            const auditQuery =
              auditView || deleted ? `?audit_chat_id=${encodeURIComponent(chat.id)}` : '';
            return (
              <article key={message.id} className={`message${own ? ' own' : ''}`}>
                <div className="message-meta">
                  <strong>{String(message.author_name)}</strong>
                  <time>{date(message.created_at, true)}</time>
                  {deleted && (
                    <span className="message-deleted" title={date(message.deleted_at, true)}>
                      Удалено
                    </span>
                  )}
                  {own && !auditView && !deleted && (
                    <button
                      type="button"
                      className="icon-button message-delete"
                      aria-label="Удалить сообщение"
                      disabled={!canSend}
                      onClick={() => {
                        setDeleteError(undefined);
                        setDeleteTarget(message);
                      }}
                    >
                      <Trash2 size={16} aria-hidden="true" />
                    </button>
                  )}
                </div>
                {Boolean(message.content) && <p>{String(message.content)}</p>}
                {((message.files || []) as Entity[]).map((file) =>
                  isVoiceAudio(file.media_type) ? (
                    <VoiceMessage
                      key={file.id}
                      src={`/api/v1/files/${encodeURIComponent(file.id)}/audio${auditQuery}`}
                      duration={file.voice_duration_seconds}
                      onError={() =>
                        setError(new Error('Не удалось загрузить голосовое сообщение.'))
                      }
                    />
                  ) : (
                    <button
                      key={file.id}
                      className="attachment-link"
                      onClick={() =>
                        void download(
                          `/files/${encodeURIComponent(file.id)}/download${auditQuery}`,
                          String(file.original_name || file.name),
                        ).catch(setError)
                      }
                    >
                      <Paperclip size={15} />
                      {String(file.original_name || file.name)}
                    </button>
                  ),
                )}
                {own && !auditView && !deleted && (
                  <MessageReceipt
                    authorId={String(message.author_id)}
                    sequence={Number(message.sequence)}
                    receipts={receipts}
                  />
                )}
              </article>
            );
          })
        ) : (
          <Empty
            title={auditView ? 'Нет сообщений' : 'Начните обсуждение'}
            description={auditView ? undefined : 'Сообщения и решения останутся в истории команды.'}
          />
        )}
      </div>
      <form
        hidden={auditView}
        onSubmit={send}
        className="message-compose"
        aria-busy={busy || undefined}
      >
        {attached.length > 0 && (
          <div className="attached-files">
            {attached.map((file) => (
              <button
                key={file.id}
                type="button"
                disabled={busy || uncertain}
                onClick={() => setAttached((list) => list.filter((row) => row.id !== file.id))}
                aria-label={`Убрать ${String(file.original_name || file.name)}`}
              >
                {String(file.original_name || file.name)} <X size={12} aria-hidden="true" />
              </button>
            ))}
          </div>
        )}
        {capturing ? (
          <>
            <button
              type="button"
              className="icon-button message-compose-side"
              aria-label="Отменить запись"
              onClick={voice.cancel}
            >
              <X size={20} aria-hidden="true" />
            </button>
            <div className="message-capture" role="status">
              {voice.status === 'requesting' ? (
                'Запрашиваем микрофон…'
              ) : (
                <>
                  <span className="voice-indicator" aria-hidden="true" />
                  Запись
                  <time dateTime={`PT${voice.elapsedSeconds}S`} aria-hidden="true">
                    {Math.floor(voice.elapsedSeconds / 60)}:
                    {String(voice.elapsedSeconds % 60).padStart(2, '0')}
                  </time>
                </>
              )}
            </div>
            {voice.status === 'recording' && (
              <Button
                type="button"
                className="message-compose-side"
                aria-label="Остановить запись"
                onClick={voice.stop}
              >
                <Square size={17} aria-hidden="true" />
              </Button>
            )}
          </>
        ) : clip ? (
          <>
            <button
              type="button"
              className="icon-button message-compose-side"
              aria-label="Удалить запись"
              disabled={busy || uncertain}
              onClick={discardVoice}
            >
              <Trash2 size={18} aria-hidden="true" />
            </button>
            <div className="message-voice-preview">
              <audio aria-label="Прослушать запись" src={clip.url} controls />
              <VoiceDuration seconds={clip.durationSeconds} />
              {delivery.stage && (
                <span role="status">
                  {delivery.stage === 'uploading' ? 'Загружаем запись…' : 'Проверяем запись…'}
                </span>
              )}
            </div>
          </>
        ) : (
          <>
            <details
              ref={tools}
              className="message-tools"
              onKeyDown={(event) => {
                if (event.key === 'Escape' && tools.current?.open) {
                  event.preventDefault();
                  tools.current.open = false;
                  tools.current.querySelector('summary')?.focus();
                }
              }}
            >
              <summary
                className="icon-button message-compose-side"
                aria-label="Вложения и упоминания"
                title="Вложения и упоминания"
              >
                <Paperclip size={20} aria-hidden="true" />
              </summary>
              <div className="message-tools-menu">
                <button
                  type="button"
                  className="button ghost"
                  disabled={busy || uncertain}
                  onClick={() => {
                    if (tools.current) tools.current.open = false;
                    setFilesOpen(true);
                  }}
                >
                  Прикрепить файл
                </button>
                {members.length > 0 && (
                  <select
                    aria-label="Упомянуть участника"
                    value=""
                    disabled={busy || uncertain}
                    onChange={(event) => mention(event.target.value)}
                  >
                    <option value="">Упомянуть участника</option>
                    {members.map((member) => (
                      <option key={member.id} value={member.id}>
                        {String(member.name)}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </details>
            <textarea
              ref={compose}
              aria-label="Сообщение"
              placeholder="Сообщение…"
              rows={1}
              value={text}
              maxLength={20000}
              readOnly={busy || uncertain}
              onFocus={() => {
                if (tools.current) tools.current.open = false;
              }}
              onChange={(event) => setText(event.target.value)}
              onPaste={(event) => {
                const item = Array.from(event.clipboardData.items).find((entry) =>
                  entry.type.startsWith('image/'),
                );
                const source = item?.getAsFile();
                if (!source || busy || uncertain) return;
                event.preventDefault();
                const extension =
                  source.type === 'image/jpeg'
                    ? 'jpg'
                    : source.type === 'image/gif'
                      ? 'gif'
                      : 'png';
                setPastedFile(
                  new File([source], `Снимок-${Date.now()}.${extension}`, { type: source.type }),
                );
                setFilesOpen(true);
              }}
              onKeyDown={(event) => {
                if (
                  !compact &&
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  if (hasContent && !busy && canSend) event.currentTarget.form?.requestSubmit();
                }
              }}
            />
          </>
        )}
        {!capturing &&
          (hasContent || !canRecord ? (
            <Button
              type="submit"
              className="message-compose-side"
              aria-label={sendLabel}
              disabled={!hasContent || !canSend}
              busy={busy}
            >
              {uncertain ? (
                <RotateCw size={18} aria-hidden="true" />
              ) : (
                <Send size={18} aria-hidden="true" />
              )}
            </Button>
          ) : (
            <Button
              type="button"
              className="message-compose-side"
              aria-label="Записать голосовое"
              onClick={() => {
                setComposeError(undefined);
                void voice.start();
              }}
            >
              <Mic size={19} aria-hidden="true" />
            </Button>
          ))}
      </form>
      {deleteTarget && (
        <Modal title="Удалить сообщение?" onClose={() => !deleteBusy && setDeleteTarget(undefined)}>
          <div className="form-body">
            <p>Сообщение останется доступно администраторам.</p>
            <ErrorBox error={deleteError} />
            <div className="inline-actions">
              <Button
                variant="secondary"
                disabled={deleteBusy}
                onClick={() => setDeleteTarget(undefined)}
              >
                Отмена
              </Button>
              <Button variant="danger" busy={deleteBusy} onClick={() => void deleteMessage()}>
                Удалить
              </Button>
            </div>
          </div>
        </Modal>
      )}
      {filesOpen && (
        <Modal
          title="Вложения обсуждения"
          wide
          onClose={() => {
            setFilesOpen(false);
            setPastedFile(undefined);
          }}
        >
          <div className="form-body">
            <FilesPanel
              entityType="chat"
              entityId={chat.id}
              initialFile={pastedFile}
              onAttach={(file) => {
                setAttached((v) => (v.some((f) => f.id === file.id) ? v : [...v, file]));
                setFilesOpen(false);
                setPastedFile(undefined);
              }}
            />
          </div>
        </Modal>
      )}
      {membersOpen && (
        <RecordForm
          title="Добавить участника"
          endpoint={`/chats/${chat.id}/members`}
          extra={{ version: chat.version }}
          fields={[
            {
              name: 'user_id',
              label: 'Сотрудник',
              required: true,
              type: 'select',
              source: '/users',
            },
            {
              name: 'history_acknowledged',
              label: 'Новый участник получит историю группы',
              type: 'checkbox',
              required: true,
            },
          ]}
          note="Участник получает доступ к истории группы. Доступ к связанным документам проверяется отдельно."
          before={
            compact && (
              <div className="chat-member-detail">
                {Boolean(chat.description) && <p>{String(chat.description)}</p>}
                {memberNames && (
                  <p>
                    <strong>Участники</strong> {memberNames}
                  </p>
                )}
              </div>
            )
          }
          onClose={() => setMembersOpen(false)}
          onSuccess={() => setMembersOpen(false)}
        />
      )}
    </div>
  );
}
export function Chats({
  entityId,
  entityType = 'request',
}: {
  entityId?: string;
  entityType?: string;
}) {
  const [params, setParams] = useSearchParams();
  const canAudit = useAuth().can('admin.users') && !entityId;
  const auditView = canAudit && params.get('scope') === 'other';
  const rawPage = Number(params.get('chat_page'));
  const otherPage = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const scopeQuery = auditView ? `?scope=other&page=${otherPage}` : '';
  const chats = useApi<Page>(
    `/chats${entityId ? `?entity_id=${encodeURIComponent(entityId)}` : scopeQuery}`,
  );
  const [embeddedSelection, setEmbeddedSelection] = useState<Entity>();
  const [openedChat, setOpenedChat] = useState<{ chat: Entity; auditView: boolean }>();
  const [creating, setCreating] = useState(false);
  const mobile = useMobileViewport();
  const chatId = params.get('chat');
  const listed = chats.data?.items.find((chat) => chat.id === chatId);
  const linked = useApi<Entity>(
    !entityId && chatId && !listed
      ? `/chats/${encodeURIComponent(chatId)}${auditView ? '?scope=other' : ''}`
      : null,
  );
  const accessDenied =
    linked.error instanceof ApiError && [401, 403, 404].includes(linked.error.status);
  const currentChat = listed || (accessDenied ? undefined : linked.data);
  // Keep the composer mounted while a chat that left the first page loads by ID.
  const rememberedChat =
    !accessDenied && openedChat?.chat.id === chatId && openedChat.auditView === auditView
      ? openedChat.chat
      : undefined;
  const selected = entityId ? embeddedSelection : currentChat || rememberedChat;
  const compact = Boolean(mobile && !entityId && selected);
  const room = useChatHeight(compact);
  const live = useLive();
  const sidebar = useRef<HTMLElement>(null);
  const lastChatId = useRef<string | undefined>(undefined);
  const openedEmbeddedLink = useRef<string | undefined>(undefined);
  function select(chat?: Entity) {
    if (entityId) {
      if (embeddedSelection && chat?.id !== embeddedSelection.id && !confirmNavigation()) return;
      setEmbeddedSelection(chat);
      return;
    }
    const next = new URLSearchParams(params);
    if (chat) next.set('chat', chat.id);
    else next.delete('chat');
    setParams(next);
  }

  function changeScope(other: boolean) {
    if (other === auditView || !confirmNavigation()) return;
    const next = new URLSearchParams(params);
    next.delete('chat');
    next.delete('chat_page');
    if (other) next.set('scope', 'other');
    else next.delete('scope');
    setParams(next);
  }

  function changeOtherPage(page: number) {
    const next = new URLSearchParams(params);
    next.delete('chat');
    if (page > 1) next.set('chat_page', String(page));
    else next.delete('chat_page');
    setParams(next);
  }

  const fields: Field[] = [
    { name: 'title', label: 'Название обсуждения', required: true },
    { name: 'description', label: 'Описание', type: 'textarea', wide: true },
    {
      name: 'kind',
      label: 'Тип',
      required: true,
      type: 'select',
      value: entityId ? entityType : 'group',
      options: entityId
        ? [{ value: entityType, label: 'Обсуждение объекта' }]
        : [
            { value: 'group', label: 'Групповой' },
            { value: 'direct', label: 'Личный' },
          ],
    },
    { name: 'member_ids', label: 'Участники', type: 'multiselect', source: '/users' },
  ];
  useEffect(() => {
    if (entityId) return;
    if (currentChat) setOpenedChat({ chat: currentChat, auditView });
    else if (accessDenied) setOpenedChat(undefined);
  }, [entityId, currentChat, auditView, accessDenied]);
  useEffect(() => {
    if (!chatId) openedEmbeddedLink.current = undefined;
    else if (entityId && listed && openedEmbeddedLink.current !== chatId) {
      openedEmbeddedLink.current = chatId;
      setEmbeddedSelection(listed);
    }
  }, [entityId, chatId, listed]);
  useEffect(() => {
    if (compact) lastChatId.current = chatId || undefined;
    else if (!chatId && lastChatId.current) {
      const button = document.getElementById(`chat-list-${lastChatId.current}`);
      (button || sidebar.current?.querySelector('button'))?.focus();
      lastChatId.current = undefined;
    }
  }, [chatId, compact]);
  useEffect(() => {
    window.addEventListener('crm:chats-read', chats.refresh);
    return () => window.removeEventListener('crm:chats-read', chats.refresh);
  }, [chats.refresh]);
  useLiveEvents((event) => {
    if (event.kind === 'resync' || (!auditView && event.kind === 'chat')) chats.refresh();
  });
  usePolling(chats.refresh, auditView || live ? null : 10000);
  const content = (
    <>
      {!entityId && !compact && (
        <PageHeading
          title="Обсуждения"
          description="Решения, контекст и файлы команды рядом с работой."
        />
      )}
      {canAudit && !compact && (
        <nav className="tabs" aria-label="Разделы обсуждений">
          <button
            type="button"
            className={auditView ? '' : 'active'}
            aria-current={!auditView ? 'page' : undefined}
            onClick={() => changeScope(false)}
          >
            Мои чаты
          </button>
          <button
            type="button"
            className={auditView ? 'active' : ''}
            aria-current={auditView ? 'page' : undefined}
            onClick={() => changeScope(true)}
          >
            Чужие чаты
          </button>
        </nav>
      )}
      {!entityId && !selected && <ErrorBox error={linked.error} />}
      <div className={`chats-layout ${selected ? 'has-selection' : ''}`}>
        <aside ref={sidebar} className="chat-sidebar">
          <div className="section-heading">
            <h2>Обсуждения</h2>
            {!auditView && (
              <button
                className="icon-button"
                aria-label="Новое обсуждение"
                onClick={() => setCreating(true)}
              >
                <Plus size={19} />
              </button>
            )}
          </div>
          <ErrorBox error={chats.error} />
          {chats.loading ? (
            <Loading />
          ) : chats.data?.items.length ? (
            chats.data.items.map((chat) => (
              <button
                key={chat.id}
                id={entityId ? undefined : `chat-list-${chat.id}`}
                className={`chat-list-item ${selected?.id === chat.id ? 'active' : ''}`}
                onClick={() => select(chat)}
              >
                <span className="chat-icon">
                  <MessageSquare size={20} />
                </span>
                <span className="chat-card-content">
                  <strong>{String(chat.title)}</strong>
                  <small className="chat-card-description">
                    {String(
                      chat.description ||
                        (chat.kind === 'direct' ? 'Личный диалог' : 'Обсуждение команды'),
                    )}
                  </small>
                  <small className="chat-card-members">
                    {((chat.members || []) as Entity[])
                      .map((member) => String(member.name))
                      .join(', ')}
                  </small>
                </span>
                {Boolean(chat.unread) && <b className="chat-unread">{String(chat.unread)}</b>}
              </button>
            ))
          ) : (
            <Empty
              compact
              title="Нет обсуждений"
              description={auditView ? undefined : 'Создайте диалог с коллегами.'}
            />
          )}
          {auditView && Number(chats.data?.total) > 25 && (
            <Pagination
              page={otherPage}
              total={Number(chats.data?.total)}
              onChange={changeOtherPage}
            />
          )}
        </aside>
        {selected ? (
          <ChatRoom
            key={`${auditView ? 'other' : 'mine'}-${selected.id}`}
            chat={selected}
            compact={compact}
            auditView={auditView}
            onBack={() => select()}
          />
        ) : (
          <div className="chat-placeholder">
            <MessageSquare size={40} />
            {auditView ? (
              <h2>Выберите обсуждение</h2>
            ) : (
              <>
                <h2>Держите команду в контексте</h2>
                <p>Выберите обсуждение или создайте новое.</p>
                <Button onClick={() => setCreating(true)}>
                  <Plus size={16} />
                  Новое обсуждение
                </Button>
              </>
            )}
          </div>
        )}
      </div>
      {creating && !auditView && (
        <RecordForm
          title="Новое обсуждение"
          endpoint="/chats"
          fields={fields}
          extra={entityId ? { entity_id: entityId } : undefined}
          note="Участники группового обсуждения получают доступ к его истории. Файлы сохраняют права исходного объекта."
          onClose={() => setCreating(false)}
          onSuccess={(row) => {
            if (!entityId) setOpenedChat({ chat: row, auditView: false });
            select(row);
            setCreating(false);
            chats.refresh();
          }}
        />
      )}
    </>
  );
  return entityId ? (
    content
  ) : (
    <div ref={room} className={`chats-page${compact ? ' has-open-chat' : ''}`}>
      {content}
    </div>
  );
}
const NOTICE_CATEGORIES = [
  {
    key: 'work',
    title: 'Рабочие',
    description: 'Задачи, квоты, решения и оплаты — то, что ждёт вашего действия.',
  },
  {
    key: 'system',
    title: 'Системные',
    description:
      'Отправленные письма, проверенные файлы, сообщения чатов и события волн — для сведения. Колокольчик их не считает.',
  },
] as const;
export function Notifications() {
  const navigate = useNavigate();
  const [unread, setUnread] = useState(true);
  const [category, setCategory] = useState<'work' | 'system'>('work');
  const [page, setPage] = useState(1);
  const [reading, setReading] = useState<string>();
  const [readingAll, setReadingAll] = useState<typeof category>();
  const query = new URLSearchParams({ category });
  if (page > 1) query.set('page', String(page));
  if (unread) query.set('read', 'false');
  const list = useApi<Page & { unread_work?: number; unread_system?: number }>(
    `/notifications?${query}`,
  );
  const command = useCommand();
  const readAll = useCommand();
  useLiveEvents((event) => {
    if (event.kind === 'notification' || event.kind === 'resync') list.refresh();
  });

  async function markRead(id: string) {
    setReading(id);
    const result = await command.run(`/notifications/${id}/read`, {}).catch(() => undefined);
    if (result) changed();
  }

  async function markAll(group: typeof category) {
    setReadingAll(group);
    const result = await readAll
      .run('/notifications/read-all', { category: group })
      .catch(() => undefined);
    if (result) changed();
  }

  function changed() {
    list.refresh();
    window.dispatchEvent(new Event('crm:notifications-read'));
  }
  function target(row: Entity) {
    if (row.entity_type === 'workflow_review' || row.entity_type === 'payment') return '/approvals';
    if (row.entity_type === 'price_reduction')
      return `/requests/${row.entity_id}?tab=price-reductions`;
    if (row.entity_type === 'calendar_entry') return '/payment-calendar';
    if (row.entity_type === 'employee_absence') return '/tasks';
    if (row.entity_type === 'site_request') return `/site-requests?id=${row.entity_id}`;
    return row.entity_type === 'request'
      ? `/requests/${row.entity_id}`
      : row.entity_type === 'counterparty'
        ? `/calls?client_id=${row.entity_id}`
        : row.entity_type === 'chat'
          ? `/chats?chat=${row.entity_id}`
          : row.entity_type === 'wave'
            ? '/waves'
            : '/tasks';
  }
  return (
    <>
      <PageHeading
        title="Уведомления"
        description="Рабочие — то, что требует действия: задачи, квоты, решения, оплаты. Системные — для сведения."
      />
      <div className="tabs">
        {NOTICE_CATEGORIES.map((row) => {
          const count = row.key === 'work' ? list.data?.unread_work : list.data?.unread_system;
          return (
            <button
              key={row.key}
              className={category === row.key ? 'active' : ''}
              onClick={() => {
                setPage(1);
                setCategory(row.key);
              }}
            >
              {row.title}
              {Boolean(count) && <span>{count}</span>}
            </button>
          );
        })}
      </div>
      <div className="tab-actions">
        <label className="calculation-internal-toggle">
          <input
            type="checkbox"
            checked={unread}
            onChange={(event) => {
              setPage(1);
              setUnread(event.target.checked);
            }}
          />{' '}
          Только непрочитанные
        </label>
        <Button
          variant="secondary"
          busy={readAll.busy}
          disabled={
            !(readAll.uncertain && readingAll) &&
            !(category === 'work' ? list.data?.unread_work : list.data?.unread_system)
          }
          onClick={() => void markAll(readAll.uncertain && readingAll ? readingAll : category)}
        >
          <Check size={16} />
          {readAll.uncertain ? 'Повторить отметку всех' : 'Прочитать все'}
        </Button>
        {command.uncertain && reading && (
          <Button variant="secondary" busy={command.busy} onClick={() => void markRead(reading)}>
            Повторить отметку
          </Button>
        )}
      </div>
      <ErrorBox error={command.error || readAll.error || list.error} />
      <Section
        title={
          (unread ? 'Непрочитанные · ' : '') +
          NOTICE_CATEGORIES.find((row) => row.key === category)!.title.toLowerCase()
        }
        description={NOTICE_CATEGORIES.find((row) => row.key === category)!.description}
      >
        {list.loading ? (
          <Loading />
        ) : list.error ? null : list.data?.items.length ? (
          <div className="notification-list">
            {list.data.items.map((row) => (
              <article key={row.id} className={`notification-card ${row.read ? 'read' : 'unread'}`}>
                <span className="notification-icon">
                  <Bell size={20} />
                </span>
                <div>
                  <div className="notification-meta">
                    <span>
                      {row.entity_type === 'request'
                        ? 'Заявка'
                        : row.entity_type === 'site_request'
                          ? 'Заявка с сайта'
                          : row.entity_type === 'chat'
                            ? 'Сообщение'
                            : row.entity_type === 'payment'
                              ? 'Оплата'
                              : row.category === 'system'
                                ? 'Системное событие'
                                : 'Рабочее событие'}
                    </span>
                    {!row.read && <Badge value="Новое" tone="purple" />}
                  </div>
                  <Link to={target(row)}>{String(row.title)}</Link>
                  <small>{date(row.created_at, true)}</small>
                </div>
                {!row.read && (
                  <Button
                    variant="ghost"
                    busy={command.busy && reading === row.id}
                    disabled={command.busy || command.uncertain}
                    onClick={() => void markRead(row.id)}
                  >
                    <Check size={16} />
                    Прочитано
                  </Button>
                )}
                <Button variant="secondary" onClick={() => navigate(target(row))}>
                  Открыть
                </Button>
              </article>
            ))}
          </div>
        ) : (
          <Empty title="Вы в курсе всех событий" description="Новые уведомления появятся здесь." />
        )}
      </Section>
      {(page > 1 || (list.data?.total || 0) > page * 25) && (
        <div className="inline-actions">
          <Button
            variant="secondary"
            disabled={page === 1 || list.loading}
            onClick={() => setPage((value) => value - 1)}
          >
            Назад
          </Button>
          <Button
            variant="secondary"
            disabled={list.loading || (list.data?.total || 0) <= page * 25}
            onClick={() => setPage((value) => value + 1)}
          >
            Дальше
          </Button>
        </div>
      )}
    </>
  );
}
