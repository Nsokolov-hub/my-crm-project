import {
  Check,
  Copy,
  ExternalLink,
  FileDown,
  LoaderCircle,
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
  title?: string;
  visible?: boolean;
  onNavigate?: () => void;
};

const QUESTION_LENGTH = 1200;
const ANSWER_HISTORY_LENGTH = 4000;
const HISTORY_LENGTH = 8;
const CHAT_TIMEOUT_MS = 145_000;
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
    'Что известно о последних заявках?',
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
]);

function safeSource(source: Source) {
  return (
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

// Model output remains escaped React text. Only basic formatting is interpreted.
function AnswerText({ content }: { content: string }) {
  return (
    <p className="assistant-chat-copy">
      {content.split('\n').map((line, index) => {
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

function MessageBubble({ message, onNavigate }: { message: Message; onNavigate?: () => void }) {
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
                {isDocument(source.href) ? (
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
  title,
  visible = true,
  onNavigate,
}: AssistantChatProps) {
  const fieldId = useId();
  const [history, setHistory] = useState<Message[]>([]);
  const [draft, setDraft] = useState('');
  const [pendingQuestion, setPendingQuestion] = useState('');
  const [error, setError] = useState<unknown>();
  const active = useRef<AbortController | null>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => () => active.current?.abort(), []);

  useEffect(() => {
    const pane = transcript.current;
    if (visible && pane) pane.scrollTop = pane.scrollHeight;
  }, [history, pendingQuestion, visible]);

  function stop() {
    if (!active.current) return;
    active.current.abort();
    active.current = null;
    setDraft(pendingQuestion);
    setPendingQuestion('');
  }

  function clearConversation() {
    setHistory([]);
    setDraft('');
    setError(undefined);
    field.current?.focus();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = draft.trim();
    if (!question || active.current) return;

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
      messages,
    };

    try {
      const { answer, sources } = await api<Reply>('/ai/chat', {
        method: 'POST',
        signal: controller.signal,
        body,
      });
      if (!controller.signal.aborted) {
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
      {(title || history.length > 0 || draft) && (
        <div className="assistant-chat-tools">
          {title && <h3>{title}</h3>}
          <Button
            type="button"
            variant="ghost"
            onClick={clearConversation}
            disabled={Boolean(pendingQuestion)}
          >
            <Plus size={16} aria-hidden="true" /> Новый диалог
          </Button>
        </div>
      )}
      <div className="assistant-chat-transcript" ref={transcript} role="log" aria-label="Сообщения">
        {!history.length && !pendingQuestion && (
          <div className="assistant-chat-welcome">
            <Sparkles size={26} aria-hidden="true" />
            <h3>Чем помочь?</h3>
            <p>Задайте вопрос или воспользуйтесь одним из примеров.</p>
            <div className="assistant-chat-suggestions" aria-label="Примеры вопросов">
              {suggestions[scope].map((suggestion) => (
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
        {history.map((message, index) => (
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
        <label className="field" htmlFor={fieldId}>
          Вопрос ИИ-ассистенту
          <textarea
            ref={field}
            id={fieldId}
            rows={3}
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
            <Button type="submit" disabled={!draft.trim()}>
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
