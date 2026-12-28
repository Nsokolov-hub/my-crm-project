import {
  Database,
  Globe,
  LoaderCircle,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  X,
  Plus,
  Search,
  Send,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useAuth } from '../app/Auth';
import { MessageBubble } from '../components/assistant/AssistantChat';
import { Button, ErrorBox } from '../components/ui';
import { api, download } from '../lib/api';
import { createRequestKey } from '../lib/requestKey';
import type { components } from '../lib/api-schema';
import { useMobileViewport } from '../lib/useMobileViewport';
import './AiWorkspace.scss';

type ChatInput = components['schemas']['AssistantChatInput'];
type Reply = components['schemas']['AssistantChatReply'];
type Source = components['schemas']['AssistantChatSource'];
type Message = components['schemas']['AssistantChatMessage'] & { sources?: Source[] };
type Thread = { id: string; date: string; messages: Message[] };
type WorkspaceMode = 'general' | 'desk';
type Attachment = {
  id: string;
  name: string;
  size: number;
  status: string;
  error?: string;
  published_at?: string;
  category?: string;
  outdated?: boolean;
};
const categories = {
  other: 'Прочее',
  regulation: 'Регламент',
  catalog: 'Каталог',
  sds: 'SDS',
  coa: 'CoA',
  specification: 'Спецификация',
  template: 'Шаблон',
};
const attachmentStatuses: Record<string, string> = {
  queued: 'В очереди',
  processing: 'Распознаётся',
  ready: 'Готов к анализу',
  failed: 'Ошибка',
  rejected: 'Заблокирован',
};

const QUESTION_LENGTH = 12000;
const ANSWER_HISTORY_LENGTH = 16000;
const HISTORY_LENGTH = 36;
const CHAT_TIMEOUT_MS = 160_000;
const WEB_PREF_KEY = 'ai-workspace:web-search';

const GENERAL_CARDS = [
  {
    title: 'Поиск в интернете',
    prompt: 'Найди в интернете актуальный курс USD, EUR и CNY ЦБ РФ на сегодня',
    web: true,
  },
  {
    title: 'Деловое письмо',
    prompt:
      'Напиши вежливое письмо зарубежному поставщику на английском с просьбой уточнить срок отгрузки и дать скидку при заказе от 5 упаковок',
    web: false,
  },
  {
    title: 'Химия и логистика',
    prompt:
      'Расскажи про свойства, условия хранения, температурный режим и требования к перевозке ацетонитрила (CAS 75-05-8)',
    web: true,
  },
  {
    title: 'Excel и аналитика',
    prompt:
      'Подскажи формулу Excel для расчёта маржи и наценки с учётом НДС 22% и курса валюты, с примером таблицы',
    web: false,
  },
];

const CRM_CARDS = [
  {
    title: 'Открытые заявки',
    prompt: 'Какие заявки сейчас в работе и какие сроки горят?',
    web: false,
  },
  {
    title: 'Статистика продаж',
    prompt: 'Дай статистику по продажам среди менеджеров за этот месяц',
    web: false,
  },
  {
    title: 'Задачи на сегодня',
    prompt: 'Какие задачи требуют моего внимания сегодня?',
    web: false,
  },
  {
    title: 'Поиск по CRM',
    prompt: 'Что известно о последних заявках с сайта?',
    web: false,
  },
];

function savedWebPref(): boolean {
  try {
    const raw = localStorage.getItem(WEB_PREF_KEY);
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

function dayBucket(isoDate: string): string {
  const value = new Date(isoDate);
  if (Number.isNaN(value.getTime())) return 'Ранее';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfItem = new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfItem) / 86_400_000);
  if (diffDays <= 0) return 'Сегодня';
  if (diffDays === 1) return 'Вчера';
  if (diffDays <= 7) return 'Последние 7 дней';
  return 'Ранее';
}

function threadTitle(thread: Thread): string {
  const firstUser = thread.messages.find((m) => m.role === 'user')?.content || 'Новый диалог';
  const singleLine = firstUser.replace(/\s+/g, ' ').trim();
  return singleLine.length > 68 ? singleLine.slice(0, 68) + '…' : singleLine;
}

export function AiWorkspace() {
  const auth = useAuth();
  const mobile = useMobileViewport();
  const fieldId = useId();
  const userId = auth.session?.user.id || '';

  const [mode, setMode] = useState<WorkspaceMode>('general');
  const [sidebarOpen, setSidebarOpen] = useState(!mobile);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [loadingThreads, setLoadingThreads] = useState(false);
  const [search, setSearch] = useState('');
  const [activeThreadId, setActiveThreadId] = useState<string>();
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState('');
  const [webEnabled, setWebEnabled] = useState<boolean>(savedWebPref);
  const [crmWebEnabled, setCrmWebEnabled] = useState<boolean>(false);
  const [pendingQuestion, setPendingQuestion] = useState('');
  const [error, setError] = useState<unknown>();
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [webQuery, setWebQuery] = useState('');
  const [publication, setPublication] = useState<{
    file: Attachment;
    category: string;
    prior: string;
    versions: Attachment[];
  }>();
  const uploadField = useRef<HTMLInputElement>(null);
  const attachmentContext = useRef('');
  attachmentContext.current = `${mode}:${activeThreadId || ''}`;

  const loadAttachments = useCallback(
    async (id: string, target: WorkspaceMode) => {
      try {
        const response = await api<{ items: Attachment[] }>('/ai/chat/documents/list', {
          method: 'POST',
          body: { scope: target, context_id: userId, thread_id: id },
        });
        if (attachmentContext.current === `${target}:${id}`) setAttachments(response.items);
      } catch (reason) {
        if (attachmentContext.current === `${target}:${id}`) setError(reason);
      }
    },
    [userId],
  );

  useEffect(() => {
    setAttachments([]);
    setPublication(undefined);
    if (activeThreadId) void loadAttachments(activeThreadId, mode);
  }, [activeThreadId, mode, loadAttachments]);

  const processingAttachments = attachments.some((file) =>
    ['queued', 'processing'].includes(file.status),
  );
  useEffect(() => {
    if (!activeThreadId || !processingAttachments) return;
    const timer = window.setInterval(() => void loadAttachments(activeThreadId, mode), 2500);
    return () => window.clearInterval(timer);
  }, [activeThreadId, mode, processingAttachments, loadAttachments]);

  async function attach(files: FileList | File[]) {
    if (!files.length || uploading || pendingQuestion) return;
    if (attachments.length + files.length > 10) {
      setError(new Error('В одном диалоге можно прикрепить до 10 файлов.'));
      return;
    }
    const id = activeThreadId || createRequestKey();
    attachmentContext.current = `${mode}:${id}`;
    setActiveThreadId(id);
    setUploading(true);
    setError(undefined);
    try {
      for (const file of Array.from(files)) {
        const body = new FormData();
        body.append('context', JSON.stringify({ scope: mode, context_id: userId, thread_id: id }));
        body.append('file', file);
        await api<Attachment>('/ai/chat/documents/upload', { method: 'POST', body });
      }
    } catch (reason) {
      if (attachmentContext.current === `${mode}:${id}`) setError(reason);
    } finally {
      setUploading(false);
      await loadAttachments(id, mode);
    }
  }

  async function changeAttachment(file: Attachment, retry: boolean) {
    if (!activeThreadId) return;
    try {
      await api(`/ai/chat/documents/${file.id}${retry ? '/retry' : ''}`, {
        method: retry ? 'POST' : 'DELETE',
      });
      await loadAttachments(activeThreadId, mode);
    } catch (reason) {
      setError(reason);
    }
  }

  async function startPublication(file: Attachment) {
    try {
      const data = await api<{ items: Attachment[] }>('/ai/chat/documents/knowledge');
      setPublication({ file, category: 'other', prior: '', versions: data.items });
    } catch (reason) {
      setError(reason);
    }
  }

  async function publishKnowledge() {
    if (
      !publication ||
      !window.confirm(
        'Подтвердите проверку документа и разрешение на использование в корпоративной базе знаний.',
      )
    )
      return;
    try {
      await api(`/ai/chat/documents/${publication.file.id}/publish`, {
        method: 'POST',
        body: { category: publication.category, supersedes_id: publication.prior || null },
      });
      setPublication(undefined);
      if (activeThreadId) await loadAttachments(activeThreadId, mode);
    } catch (reason) {
      setError(reason);
    }
  }

  async function exportMessage(message: Message, format: 'docx' | 'xlsx') {
    try {
      const sources = (message.sources || [])
        .map((source) => `${source.label} ${source.href}`)
        .join('\n');
      await download('/ai/chat/export', `assistant-answer.${format}`, {
        method: 'POST',
        body: {
          scope: mode,
          context_id: userId,
          thread_id: activeThreadId,
          format,
          text: message.content + (sources ? '\n\nИсточники\n' + sources : ''),
        },
      });
    } catch (reason) {
      setError(reason);
    }
  }

  const activeAbort = useRef<AbortController | null>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);

  const loadThreads = useCallback(
    async (targetMode: WorkspaceMode) => {
      if (!userId) return;
      setLoadingThreads(true);
      try {
        const result = await api<{ items: Thread[]; limited: boolean }>('/ai/history', {
          method: 'POST',
          body: { scope: targetMode, context_id: userId },
        });
        setThreads(result.items || []);
      } catch (reason) {
        setError(reason);
      } finally {
        setLoadingThreads(false);
      }
    },
    [userId],
  );

  useEffect(() => {
    activeAbort.current?.abort();
    activeAbort.current = null;
    setPendingQuestion('');
    setActiveThreadId(undefined);
    setMessages([]);
    setWebQuery('');
    setError(undefined);
    void loadThreads(mode);
  }, [mode, loadThreads]);

  useEffect(() => () => activeAbort.current?.abort(), []);

  useEffect(() => {
    const pane = transcriptRef.current;
    if (pane) pane.scrollTop = pane.scrollHeight;
  }, [messages, pendingQuestion]);

  const autoWebHint =
    /(?:найди|поищи|поиск|посмотри|проверь|узнай).*?(?:в интернете|в сети|через интернет|в гугле|в яндексе)|погугли|загугли|https?:\/\/\S+/i.test(
      draft,
    );
  const modeWebEnabled = mode === 'general' ? webEnabled : crmWebEnabled;
  const webActive = modeWebEnabled || autoWebHint;

  function toggleWeb() {
    if (mode === 'general') {
      const next = !webEnabled;
      setWebEnabled(next);
      try {
        localStorage.setItem(WEB_PREF_KEY, next ? '1' : '0');
      } catch {
        /* optional preference */
      }
    } else {
      setCrmWebEnabled((current) => !current);
    }
  }

  function startNewChat() {
    activeAbort.current?.abort();
    activeAbort.current = null;
    setPendingQuestion('');
    setActiveThreadId(undefined);
    setMessages([]);
    setDraft('');
    setWebQuery('');
    setError(undefined);
    if (mobile) setSidebarOpen(false);
    fieldRef.current?.focus();
  }

  function selectThread(thread: Thread) {
    if (pendingQuestion) return;
    setActiveThreadId(thread.id);
    setMessages(thread.messages);
    setError(undefined);
    if (mobile) setSidebarOpen(false);
    fieldRef.current?.focus();
  }

  async function removeThread(id: string) {
    if (!userId || !window.confirm('Удалить этот диалог из истории?')) return;
    try {
      await api('/ai/history/delete', {
        method: 'POST',
        body: { scope: mode, context_id: userId, thread_id: id },
      });
      setThreads((current) => current.filter((item) => item.id !== id));
      if (activeThreadId === id) {
        setActiveThreadId(undefined);
        setMessages([]);
      }
    } catch (reason) {
      setError(reason);
    }
  }

  function stop() {
    if (!activeAbort.current) return;
    activeAbort.current.abort();
    activeAbort.current = null;
    setDraft(pendingQuestion);
    setPendingQuestion('');
  }

  async function sendQuestion(rawText: string, forceWeb?: boolean) {
    const question = rawText.trim();
    if (!question || !userId || activeAbort.current || uploading || processingAttachments) return;

    const useWeb =
      forceWeb !== undefined
        ? forceWeb
        : modeWebEnabled ||
          /(?:найди|поищи|поиск|посмотри|проверь|узнай).*?(?:в интернете|в сети|через интернет|в гугле|в яндексе)|погугли|загугли|https?:\/\/\S+/i.test(
            question,
          );

    const controller = new AbortController();
    activeAbort.current = controller;
    setPendingQuestion(question);
    setDraft('');
    setError(undefined);
    const timeout = window.setTimeout(() => {
      if (activeAbort.current !== controller || controller.signal.aborted) return;
      controller.abort();
      activeAbort.current = null;
      setDraft(question);
      setPendingQuestion('');
      setError(new Error('ИИ-ассистент не успел ответить. Повторите вопрос.'));
    }, CHAT_TIMEOUT_MS);

    const userMessage = { role: 'user', content: question } as const;
    const historySlice = [...messages.slice(-HISTORY_LENGTH), userMessage].map(
      ({ role, content }) => ({
        role,
        content: role === 'assistant' ? content.slice(0, ANSWER_HISTORY_LENGTH) : content,
      }),
    );

    const body: ChatInput = {
      scope: mode,
      context_id: userId,
      messages: historySlice,
      ...(activeThreadId ? { thread_id: activeThreadId } : {}),
      ...(useWeb
        ? { web_search: true, ...(webQuery.trim() ? { web_query: webQuery.trim() } : {}) }
        : {}),
    };

    try {
      const { answer, sources, thread_id } = await api<Reply>('/ai/chat', {
        method: 'POST',
        signal: controller.signal,
        body,
      });
      if (!controller.signal.aborted) {
        setWebQuery('');
        const nextThreadId = thread_id || activeThreadId;
        const assistantMessage: Message = { role: 'assistant', content: answer, sources };
        const updatedMessages = [...messages, userMessage, assistantMessage];
        setActiveThreadId(nextThreadId || undefined);
        setMessages(updatedMessages);
        if (nextThreadId) {
          const nowIso = new Date().toISOString();
          setThreads((current) => [
            { id: nextThreadId, date: nowIso, messages: updatedMessages },
            ...current.filter((item) => item.id !== nextThreadId),
          ]);
        }
      }
    } catch (reason) {
      if (
        !controller.signal.aborted &&
        !(reason instanceof DOMException && reason.name === 'AbortError')
      ) {
        setDraft(question);
        setError(reason);
      }
    } finally {
      window.clearTimeout(timeout);
      if (activeAbort.current === controller) {
        activeAbort.current = null;
        if (!controller.signal.aborted) setPendingQuestion('');
      }
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void sendQuestion(draft);
  }

  const filteredThreads = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase('ru');
    if (!needle) return threads;
    return threads.filter((thread) =>
      thread.messages.some((msg) => msg.content.toLocaleLowerCase('ru').includes(needle)),
    );
  }, [threads, search]);

  const groupedThreads = useMemo(() => {
    const order = ['Сегодня', 'Вчера', 'Последние 7 дней', 'Ранее'];
    const map = new Map<string, Thread[]>();
    for (const thread of filteredThreads) {
      const bucket = dayBucket(thread.date);
      const list = map.get(bucket) || [];
      list.push(thread);
      map.set(bucket, list);
    }
    return order
      .map((label) => ({ label, items: map.get(label) || [] }))
      .filter((group) => group.items.length > 0);
  }, [filteredThreads]);

  const activeThread = threads.find((item) => item.id === activeThreadId);
  const cards = mode === 'general' ? GENERAL_CARDS : CRM_CARDS;

  return (
    <div className={`ai-workspace${sidebarOpen ? '' : ' ai-workspace--collapsed'}`}>
      <aside className="ai-workspace-sidebar" aria-label="История чатов ИИ">
        <div className="ai-workspace-sidebar-top">
          <Button type="button" onClick={startNewChat} className="ai-workspace-new-btn">
            <Plus size={16} aria-hidden="true" /> Новый чат
          </Button>
          <button
            type="button"
            className="icon-button"
            aria-label="Скрыть историю чатов"
            title="Скрыть панель истории"
            onClick={() => setSidebarOpen(false)}
          >
            <PanelLeftClose size={18} />
          </button>
        </div>

        <div className="ai-workspace-mode-switch" role="group" aria-label="Режим ИИ-чата">
          <button
            type="button"
            aria-pressed={mode === 'general'}
            onClick={() => setMode('general')}
          >
            <Sparkles size={15} aria-hidden="true" /> Свободный ИИ
          </button>
          <button type="button" aria-pressed={mode === 'desk'} onClick={() => setMode('desk')}>
            <Database size={15} aria-hidden="true" /> По данным CRM
          </button>
        </div>

        <div className="ai-workspace-search">
          <Search size={15} aria-hidden="true" />
          <input
            aria-label="Поиск по истории чатов"
            placeholder="Поиск по диалогам…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        <div className="ai-workspace-thread-list">
          {loadingThreads && !threads.length ? (
            <p className="ai-workspace-empty-hint">
              <LoaderCircle size={15} className="spin" /> Загружаем историю…
            </p>
          ) : !groupedThreads.length ? (
            <p className="ai-workspace-empty-hint">
              {search.trim()
                ? 'Ничего не найдено.'
                : 'Ваши диалоги будут автоматически сохраняться здесь.'}
            </p>
          ) : (
            groupedThreads.map((group) => (
              <div key={group.label} className="ai-workspace-thread-group">
                <span className="ai-workspace-group-label">{group.label}</span>
                {group.items.map((thread) => (
                  <div
                    key={thread.id}
                    className={`ai-workspace-thread-item${thread.id === activeThreadId ? ' active' : ''}`}
                  >
                    <button
                      type="button"
                      className="ai-workspace-thread-select"
                      onClick={() => selectThread(thread)}
                    >
                      <MessageSquare size={14} aria-hidden="true" />
                      <span>{threadTitle(thread)}</span>
                    </button>
                    <button
                      type="button"
                      className="ai-workspace-thread-delete"
                      aria-label={`Удалить диалог ${threadTitle(thread)}`}
                      title="Удалить диалог"
                      onClick={() => void removeThread(thread.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            ))
          )}
        </div>
      </aside>

      <section className="ai-workspace-main" aria-label="ИИ-чат">
        <header className="ai-workspace-header">
          {!sidebarOpen && (
            <button
              type="button"
              className="icon-button"
              aria-label="Показать историю чатов"
              title="Показать историю чатов"
              onClick={() => setSidebarOpen(true)}
            >
              <PanelLeftOpen size={18} />
            </button>
          )}
          <div className="ai-workspace-header-title">
            <h1>
              {activeThread
                ? threadTitle(activeThread)
                : mode === 'general'
                  ? 'ИИ-чат'
                  : 'ИИ-чат · Данные CRM'}
            </h1>
            <small>
              {mode === 'general'
                ? 'Единый чат: прямой доступ к данным CRM, свободные задачи и поиск в интернете'
                : 'Ответы по вашим заявкам, клиентам, квотам, задачам, волнам и аналитике CRM'}
            </small>
          </div>
          {!sidebarOpen && (
            <Button type="button" variant="secondary" onClick={startNewChat}>
              <Plus size={15} aria-hidden="true" /> Новый чат
            </Button>
          )}
        </header>

        <div className="ai-workspace-transcript" ref={transcriptRef} role="log" aria-label="Диалог">
          <div className="ai-workspace-transcript-inner">
            {!messages.length && !pendingQuestion ? (
              <div className="ai-workspace-welcome">
                <span className="ai-workspace-welcome-mark">
                  <Sparkles size={28} aria-hidden="true" />
                </span>
                <h2>
                  {mode === 'general'
                    ? 'Чем помочь сегодня?'
                    : 'Спросите про заявки, клиентов или продажи'}
                </h2>
                <p>
                  {mode === 'general'
                    ? 'Единый ИИ-ассистент с прямым доступом к вашей CRM (аналитика, продажи, заявки, клиенты, квоты, волны, задачи) и поиску в интернете. Также помогает с письмами, переводами, химией, Excel и любыми рабочими задачами.'
                    : 'Ассистент работает с доступными вам данными CRM (аналитика, продажи, заявки, клиенты, квоты, волны, заказы), а при включении кнопки «Поиск в интернете» ищет актуальную информацию в сети.'}
                </p>
                <div className="ai-workspace-cards">
                  {cards.map((card) => (
                    <button
                      key={card.title}
                      type="button"
                      className="ai-workspace-card"
                      onClick={() => {
                        if (card.web && !webEnabled) setWebEnabled(true);
                        setDraft(card.prompt);
                        fieldRef.current?.focus();
                      }}
                    >
                      <strong>
                        {card.web && <Globe size={14} aria-hidden="true" />} {card.title}
                      </strong>
                      <span>{card.prompt}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <>
                {messages.map((message, index) => (
                  <MessageBubble
                    key={index}
                    message={message}
                    onExport={
                      message.role === 'assistant'
                        ? (format) => void exportMessage(message, format)
                        : undefined
                    }
                  />
                ))}
                {pendingQuestion && (
                  <>
                    <MessageBubble message={{ role: 'user', content: pendingQuestion }} />
                    <p className="assistant-chat-status" role="status">
                      <LoaderCircle size={16} className="spin" aria-hidden="true" />
                      {webActive ? 'Ищу в интернете и готовлю ответ…' : 'Готовлю ответ…'}
                    </p>
                  </>
                )}
              </>
            )}
          </div>
        </div>

        <div className="ai-workspace-composer-wrap">
          <div className="ai-workspace-composer">
            <ErrorBox error={error} />
            <form
              onSubmit={handleSubmit}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                void attach(event.dataTransfer.files);
              }}
            >
              <div className="assistant-attachments">
                <input
                  ref={uploadField}
                  type="file"
                  aria-label="Документы"
                  hidden
                  multiple
                  accept=".pdf,.docx,.xlsx,.csv,.txt,.png,.jpg,.jpeg,.webp"
                  onChange={(event) => {
                    if (event.currentTarget.files) void attach(event.currentTarget.files);
                    event.currentTarget.value = '';
                  }}
                />
                <Button
                  type="button"
                  variant="ghost"
                  busy={uploading}
                  disabled={Boolean(pendingQuestion)}
                  onClick={() => uploadField.current?.click()}
                >
                  <Paperclip size={16} /> Прикрепить документ
                </Button>
                {attachments.map((file) => (
                  <div className="assistant-attachment" key={file.id}>
                    <div>
                      <strong>
                        {file.status === 'ready' ? (
                          <a href={`/api/v1/ai/chat/documents/${file.id}/download`} download>
                            {file.name}
                          </a>
                        ) : (
                          file.name
                        )}
                      </strong>
                      <small>
                        {(file.size / 1024).toFixed(1)} КБ ·{' '}
                        {attachmentStatuses[file.status] || file.status}
                        {file.published_at ? ' · В базе знаний' : ''}
                      </small>
                      {file.error && <small role="alert">{file.error}</small>}
                    </div>
                    {file.status === 'failed' && (
                      <button type="button" onClick={() => void changeAttachment(file, true)}>
                        Повторить
                      </button>
                    )}
                    {mode === 'general' &&
                      auth.can('ai.manage') &&
                      file.status === 'ready' &&
                      !file.published_at && (
                        <button type="button" onClick={() => void startPublication(file)}>
                          В базу знаний
                        </button>
                      )}
                    {!file.published_at && (
                      <button
                        type="button"
                        aria-label={`Удалить ${file.name}`}
                        disabled={Boolean(pendingQuestion)}
                        onClick={() => void changeAttachment(file, false)}
                      >
                        <X size={16} />
                      </button>
                    )}
                  </div>
                ))}
                {publication && (
                  <div className="assistant-attachment-publication">
                    <label>
                      Тип документа{' '}
                      <select
                        value={publication.category}
                        onChange={(event) =>
                          setPublication({
                            ...publication,
                            category: event.target.value,
                            prior: '',
                          })
                        }
                      >
                        {Object.entries(categories).map(([value, label]) => (
                          <option value={value} key={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Заменить версию{' '}
                      <select
                        value={publication.prior}
                        onChange={(event) =>
                          setPublication({ ...publication, prior: event.target.value })
                        }
                      >
                        <option value="">Новый документ</option>
                        {publication.versions
                          .filter(
                            (file) => file.category === publication.category && !file.outdated,
                          )
                          .map((file) => (
                            <option key={file.id} value={file.id}>
                              {file.name}
                            </option>
                          ))}
                      </select>
                    </label>
                    <Button type="button" onClick={() => void publishKnowledge()}>
                      Опубликовать
                    </Button>
                    <Button type="button" variant="ghost" onClick={() => setPublication(undefined)}>
                      Отмена
                    </Button>
                  </div>
                )}
              </div>
              <div className="ai-workspace-composer-bar">
                <button
                  type="button"
                  className="ai-workspace-web-toggle"
                  aria-pressed={webActive}
                  disabled={Boolean(pendingQuestion)}
                  onClick={toggleWeb}
                >
                  <Globe size={15} aria-hidden="true" />
                  Поиск в интернете: {webActive ? 'Вкл' : 'Выкл'}
                </button>
                <span className="ai-workspace-composer-note">
                  {webActive
                    ? 'Ищет в сети и читает открытые страницы по ссылкам'
                    : 'Можно вставить ссылку или включить поиск в интернете'}
                </span>
              </div>
              {webActive && (
                <input
                  aria-label="Уточнение поискового запроса"
                  placeholder="Уточнить поисковый запрос (необязательно)"
                  value={webQuery}
                  maxLength={500}
                  onChange={(event) => setWebQuery(event.target.value)}
                />
              )}
              <label className="sr-only" htmlFor={fieldId}>
                Сообщение ИИ-ассистенту
              </label>
              <textarea
                ref={fieldRef}
                id={fieldId}
                rows={3}
                maxLength={mode === 'general' ? QUESTION_LENGTH : 6000}
                placeholder={
                  mode === 'general'
                    ? 'Спросите что угодно, вставьте текст, письмо, таблицу или ссылку…'
                    : 'Задайте вопрос по заявкам, клиентам, задачам или продажам…'
                }
                value={draft}
                readOnly={Boolean(pendingQuestion)}
                onChange={(event) => setDraft(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing)
                    return;
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }}
              />
              <div className="ai-workspace-composer-footer">
                <span className="ai-workspace-hint">
                  Enter — отправить · Shift+Enter — новая строка · {draft.length}/
                  {mode === 'general' ? QUESTION_LENGTH : 6000}
                </span>
                {pendingQuestion ? (
                  <Button type="button" variant="secondary" onClick={stop}>
                    <Square size={15} aria-hidden="true" /> Остановить
                  </Button>
                ) : (
                  <Button
                    type="submit"
                    disabled={!draft.trim() || uploading || processingAttachments}
                  >
                    <Send size={15} aria-hidden="true" /> Отправить
                  </Button>
                )}
              </div>
            </form>
          </div>
        </div>
      </section>
    </div>
  );
}
