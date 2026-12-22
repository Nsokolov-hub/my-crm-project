import {
  Check,
  Copy,
  ExternalLink,
  FileDown,
  LoaderCircle,
  Globe,
  History,
  Trash2,
  Plus,
  Send,
  Sparkles,
  Square,
} from 'lucide-react';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api';
import type { components } from '../../lib/api-schema';
import { Button, ErrorBox } from '../ui';
import './AssistantChat.scss';

type ChatInput = components['schemas']['AssistantChatInput'];
type Reply = components['schemas']['AssistantChatReply'];
type Source = components['schemas']['AssistantChatSource'];
type Message = components['schemas']['AssistantChatMessage'] & { sources?: Source[] };

type AssistantChatProps = {
  scope: ChatInput['scope'];
  contextId: string;
  requestId?: string;
  fileId?: string;
  pagePath?: string;
  suggestionsOverride?: string[];
  title?: string;
  visible?: boolean;
  onNavigate?: () => void;
};

const QUESTION_LENGTH = 12000;
const ANSWER_HISTORY_LENGTH = 16000;
const HISTORY_LENGTH = 30;
const CHAT_TIMEOUT_MS = 160_000;
const suggestions = {
  request: [
    'Какие позиции запросил клиент?',
    'Какие предложения от поставщиков уже есть?',
    'Что известно о сроках и ценах?',
  ],
  client: [
    'Какие товары клиент запрашивает чаще всего?',
    'Какие у клиента открытые заявки?',
    'Что известно об условиях оплаты?',
  ],
  quote: [
    'Какие условия оплаты указаны в КП?',
    'Каковы цены и сроки поставки?',
    'Сравни цены по одинаковым позициям',
  ],
  desk: [
    'Какие заявки сейчас в работе?',
    'Какие задачи требуют внимания сегодня?',
    'Дай статистику по продажам среди менеджеров за этот месяц',
  ],
  general: [
    'Найди в интернете актуальный курс USD и EUR ЦБ РФ',
    'Напиши вежливое письмо поставщику с просьбой уточнить срок поставки и дать скидку',
    'Помоги составить формулу Excel для расчёта маржи и наценки',
    'Расскажи про свойства, условия хранения и перевозку ацетонитрила (CAS 75-05-8)',
  ],
};

function isDocument(path: string) {
  return /^\/api\/v1\/files\/[A-Za-z0-9_-]+\/download$/.test(path);
}

const sourcePages = new Set([
  '/requests',
  '/clients',
  '/catalog',
  '/tasks',
  '/guide',
  '/stock-catalog',
  '/site-requests',
  '/documents',
  '/payments',
  '/supplier-orders',
  '/waves',
  '/restrictions',
  '/analytics',
  '/analytics/sales-managers',
  '/contacts',
  '/certificates',
  '/approvals',
  '/employee-absences',
  '/calls',
  '/chats',
  '/notifications',
  '/payment-calendar',
  '/supplier-quotes',
  '/settings',
]);

function safeSource(source: Source) {
  return (
    (source.external === true && /^https?:\/\/[^/]+/i.test(source.href)) ||
    sourcePages.has(source.href) ||
    /^\/requests\/[A-Za-z0-9_-]+(?:\?tab=(?:overview|items|rfqs|quotes|calculations|documents|payments|fulfillment|history))?$/.test(
      source.href,
    ) ||
    /^\/requests\?client_id=[A-Za-z0-9_-]+$/.test(source.href) ||
    isDocument(source.href)
  );
}

function inlineAnswer(text: string) {
  return text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, index) => {
    if (index % 2 === 0) return part;
    if (part.startsWith('**')) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    return <code key={index}>{part.slice(1, -1)}</code>;
  });
}

function renderMarkdownBlock(block: string, blockKey: number) {
  const lines = block.split('\n');
  const trimmed = lines.map((line) => line.trim());
  // Detect simple GitHub-flavored Markdown tables.
  if (lines.length >= 2 && trimmed[0].includes('|') && /^\|?[\s:-]+\|[\s|:-]+$/.test(trimmed[1])) {
    const parseCells = (row: string) =>
      row
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim());
    const headers = parseCells(lines[0]);
    const bodyRows = lines.slice(2).filter((line) => line.trim().includes('|'));
    if (headers.length > 0 && bodyRows.length > 0) {
      return (
        <div key={blockKey} className="assistant-chat-table-wrap">
          <table className="assistant-chat-table">
            <thead>
              <tr>
                {headers.map((header, i) => (
                  <th key={i}>{inlineAnswer(header)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, rIndex) => (
                <tr key={rIndex}>
                  {parseCells(row).map((cell, cIndex) => (
                    <td key={cIndex}>{inlineAnswer(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
  }
  return (
    <p key={blockKey} className="assistant-chat-copy">
      {lines.map((line, index) => {
        const heading = line.match(/^#{1,4}\s+(.+)$/);
        const bullet = line.replace(/^\s*[-*]\s+/, '• ');
        return (
          <Fragment key={index}>
            {index > 0 && <br />}
            {heading ? <strong>{inlineAnswer(heading[1])}</strong> : inlineAnswer(bullet)}
          </Fragment>
        );
      })}
    </p>
  );
}

// Model output remains escaped React text. Only basic Markdown formatting is interpreted.
export function AnswerText({ content }: { content: string }) {
  const segments = content.split(/(```[\w-]*\n[\s\S]*?```)/g);
  return (
    <div className="assistant-chat-markdown">
      {segments.map((segment, segIndex) => {
        if (segment.startsWith('```') && segment.endsWith('```')) {
          const match = segment.match(/^```([\w-]*)\n([\s\S]*?)```$/);
          const lang = match?.[1] || '';
          const code = match?.[2] || segment.slice(3, -3);
          return (
            <pre key={segIndex} className="assistant-chat-code">
              {lang && <span className="assistant-chat-code-lang">{lang}</span>}
              <code>{code}</code>
            </pre>
          );
        }
        return segment
          .split(/\n{2,}/)
          .filter((block) => block.trim().length > 0)
          .map((block, bIndex) => renderMarkdownBlock(block, segIndex * 1000 + bIndex));
      })}
    </div>
  );
}

export function MessageBubble({
  message,
  onNavigate,
}: {
  message: Message;
  onNavigate?: () => void;
}) {
  const sources = (message.sources || []).filter(safeSource);
  const assistant = message.role === 'assistant';
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'error'>('idle');

  async function copyAnswer() {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('error');
    }
  }

  return (
    <article className={`assistant-chat-message assistant-chat-message--${message.role}`}>
      <div className="assistant-chat-speaker">
        {assistant && <Sparkles size={15} aria-hidden="true" />}
        <strong>{assistant ? 'ИИ-ассистент' : 'Вы'}</strong>
      </div>
      {assistant ? <AnswerText content={message.content} /> : <p>{message.content}</p>}
      {sources.length > 0 && (
        <div className="assistant-chat-source-block">
          <span>Источники</span>
          <ul className="assistant-chat-sources" aria-label="Источники">
            {sources.map((source) => (
              <li key={`${source.href}:${source.label}`}>
                {source.external ? (
                  <a href={source.href} target="_blank" rel="noreferrer noopener">
                    <Globe size={14} />
                    {source.label}
                  </a>
                ) : isDocument(source.href) ? (
                  <a href={source.href} download>
                    <FileDown size={14} aria-hidden="true" /> {source.label}
                  </a>
                ) : (
                  <Link
                    to={source.href}
                    onClick={(event) => {
                      if (!(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) {
                        onNavigate?.();
                      }
                    }}
                  >
                    <ExternalLink size={14} aria-hidden="true" /> {source.label}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {assistant && (
        <div className="assistant-chat-message-actions">
          <button
            type="button"
            className="assistant-chat-copy-button"
            onClick={() => void copyAnswer()}
          >
            {copyStatus === 'copied' ? (
              <Check size={14} aria-hidden="true" />
            ) : (
              <Copy size={14} aria-hidden="true" />
            )}
            {copyStatus === 'copied' ? 'Скопировано' : 'Копировать ответ'}
          </button>
          {copyStatus === 'copied' && (
            <span className="assistant-chat-copy-notice" role="status">
              Ответ скопирован
            </span>
          )}
          {copyStatus === 'error' && (
            <span role="status">Не удалось скопировать. Выделите текст.</span>
          )}
        </div>
      )}
    </article>
  );
}

function Conversation({
  scope,
  contextId,
  requestId,
  fileId,
  pagePath,
  suggestionsOverride,
  title,
  visible = true,
  onNavigate,
}: AssistantChatProps) {
  const fieldId = useId();
  type Thread = { id: string; date: string; messages: Message[] };
  const [threadId, setThreadId] = useState<string>();
  const [threads, setThreads] = useState<Thread[]>();
  const [loadingThreads, setLoadingThreads] = useState(false);
  const [limited, setLimited] = useState(false);
  const [internet, setInternet] = useState<boolean>();
  const context = { scope, context_id: contextId, request_id: requestId, file_id: fileId };
  async function openHistory() {
    if (threads) {
      setThreads(undefined);
      return;
    }
    setLoadingThreads(true);
    setError(undefined);
    try {
      const result = await api<{ items: Thread[]; limited: boolean }>('/ai/history', {
        method: 'POST',
        body: context,
      });
      setThreads(result.items);
      setLimited(result.limited);
    } catch (reason) {
      setError(reason);
    } finally {
      setLoadingThreads(false);
    }
  }
  async function remove(id: string) {
    if (!window.confirm('Удалить диалог из истории?')) return;
    try {
      await api('/ai/history/delete', { method: 'POST', body: { ...context, thread_id: id } });
      if (threadId === id) {
        setHistory([]);
        setThreadId(undefined);
      }
      setThreads((current) => current?.filter((t) => t.id !== id));
    } catch (reason) {
      setError(reason);
    }
  }
  const [history, setHistory] = useState<Message[]>([]);
  const [draft, setDraft] = useState('');
  const web =
    internet ??
    /(?:найди|поищи|поиск|посмотри|проверь|узнай).*?(?:в интернете|в сети|через интернет|в гугле|в яндексе)|погугли|загугли|https?:\/\/\S+/i.test(
      draft,
    );
  const [pendingQuestion, setPendingQuestion] = useState('');
  const [error, setError] = useState<unknown>();
  const active = useRef<AbortController | null>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => () => active.current?.abort(), []);

  useEffect(() => {
    const pane = transcript.current;
    if (visible && pane) pane.scrollTop = threads ? 0 : pane.scrollHeight;
  }, [history, pendingQuestion, visible, threads]);

  function stop() {
    if (!active.current) return;
    active.current.abort();
    active.current = null;
    setDraft(pendingQuestion);
    setPendingQuestion('');
  }

  function clearConversation() {
    setThreadId(undefined);
    setThreads(undefined);
    setHistory([]);
    setDraft('');
    setError(undefined);
    field.current?.focus();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = draft.trim();
    if (!question || active.current || loadingThreads) return;
    setThreads(undefined);

    const controller = new AbortController();
    active.current = controller;
    setPendingQuestion(question);
    setDraft('');
    setError(undefined);
    const timeout = window.setTimeout(() => {
      if (active.current !== controller || controller.signal.aborted) return;
      controller.abort();
      active.current = null;
      setDraft(question);
      setPendingQuestion('');
      setError(new Error('ИИ-ассистент не успел ответить. Повторите вопрос.'));
    }, CHAT_TIMEOUT_MS);

    const message = { role: 'user', content: question } as const;
    const messages = [...history.slice(-HISTORY_LENGTH), message].map(({ role, content }) => ({
      role,
      content: role === 'assistant' ? content.slice(0, ANSWER_HISTORY_LENGTH) : content,
    }));
    const body: ChatInput = {
      scope,
      context_id: contextId,
      request_id: requestId,
      file_id: fileId,
      ...(pagePath && !web ? { page_path: pagePath } : {}),
      messages: web && scope !== 'general' ? [message] : messages,
      ...(threadId ? { thread_id: threadId } : {}),
      ...(web ? { web_search: true } : {}),
    };

    try {
      const { answer, sources, thread_id } = await api<Reply>('/ai/chat', {
        method: 'POST',
        signal: controller.signal,
        body,
      });
      if (!controller.signal.aborted) {
        setThreadId(thread_id || undefined);
        setHistory((previous) => [
          ...previous,
          message,
          { role: 'assistant', content: answer, sources },
        ]);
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
      if (active.current === controller) {
        active.current = null;
        if (!controller.signal.aborted) setPendingQuestion('');
      }
    }
  }

  return (
    <section className="assistant-chat" aria-label={title || 'Чат с ИИ-ассистентом'}>
      <div className="assistant-chat-tools">
        {title && <h3>{title}</h3>}
        <Button
          type="button"
          variant="ghost"
          busy={loadingThreads}
          disabled={Boolean(pendingQuestion)}
          onClick={() => void openHistory()}
        >
          <History size={16} /> {threads ? 'К чату' : 'История'}
        </Button>
        <Button
          type="button"
          variant="ghost"
          onClick={clearConversation}
          disabled={Boolean(pendingQuestion) || loadingThreads}
        >
          <Plus size={16} aria-hidden="true" /> Новый диалог
        </Button>
      </div>
      <div className="assistant-chat-transcript" ref={transcript} role="log" aria-label="Сообщения">
        {threads && (
          <div className="assistant-history">
            {!threads.length && <p>В этом разделе ещё нет сохранённых диалогов.</p>}
            {limited && <small>Последние 200 вопросов в этом разделе</small>}
            {threads.map((t) => (
              <div key={t.id}>
                <button
                  type="button"
                  onClick={() => {
                    setThreadId(t.id);
                    setHistory(t.messages);
                    setDraft('');
                    setThreads(undefined);
                    setError(undefined);
                  }}
                >
                  <small>{new Date(t.date).toLocaleString('ru-RU')}</small>
                  <strong>{t.messages[0].content}</strong>
                </button>
                <button type="button" aria-label="Удалить диалог" onClick={() => void remove(t.id)}>
                  <Trash2 size={16} />
                </button>
              </div>
            ))}
          </div>
        )}
        {!threads && !history.length && !pendingQuestion && (
          <div className="assistant-chat-welcome">
            <Sparkles size={26} aria-hidden="true" />
            <h3>Чем помочь?</h3>
            <p>Задайте вопрос или воспользуйтесь одним из примеров.</p>
            <div className="assistant-chat-suggestions" aria-label="Примеры вопросов">
              {(suggestionsOverride?.length ? suggestionsOverride : suggestions[scope]).map(
                (suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  onClick={() => {
                    setDraft(suggestion);
                    field.current?.focus();
                  }}
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </div>
        )}
        {!threads &&
          history.map((message, index) => (
            <MessageBubble key={index} message={message} onNavigate={onNavigate} />
          ))}
        {pendingQuestion && (
          <>
            <MessageBubble message={{ role: 'user', content: pendingQuestion }} />
            <p className="assistant-chat-status" role="status">
              <LoaderCircle size={16} className="spin" aria-hidden="true" /> Готовлю ответ…
            </p>
          </>
        )}
      </div>
      <ErrorBox error={error} />
      <form className="assistant-chat-form" onSubmit={(event) => void submit(event)}>
        <div className="assistant-search-mode">
          <button
            type="button"
            aria-pressed={web}
            disabled={Boolean(pendingQuestion)}
            onClick={() => setInternet(!web)}
          >
            <Globe size={16} /> Интернет
          </button>
          {web && (
            <small>
              Поиск в интернете включён: ассистент ищет актуальную информацию в сети и отвечает на
              любые вопросы.
            </small>
          )}
        </div>
        <label className="field" htmlFor={fieldId}>
          Вопрос ИИ-ассистенту
          <textarea
            ref={field}
            id={fieldId}
            rows={2}
            maxLength={QUESTION_LENGTH}
            placeholder="Напишите вопрос…"
            value={draft}
            readOnly={Boolean(pendingQuestion)}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }}
          />
        </label>
        <div className="assistant-chat-form-footer">
          <div className="assistant-chat-field-hint">
            <span className="assistant-chat-keyboard-hint">
              Enter — отправить · Shift+Enter — новая строка
            </span>
            <span>
              {draft.length}/{QUESTION_LENGTH}
            </span>
          </div>
          {pendingQuestion ? (
            <Button type="button" variant="secondary" onClick={stop}>
              <Square size={15} aria-hidden="true" /> Остановить
            </Button>
          ) : (
            <Button type="submit" disabled={!draft.trim() || loadingThreads}>
              <Send size={16} aria-hidden="true" /> Отправить
            </Button>
          )}
        </div>
      </form>
    </section>
  );
}

export function AssistantChat(props: AssistantChatProps) {
  const { scope, contextId, requestId, fileId } = props;
  return <Conversation key={JSON.stringify([scope, contextId, requestId, fileId])} {...props} />;
}
