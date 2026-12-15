import { Send } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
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
  onNavigate?: () => void;
};

const QUESTION_LENGTH = 800;
const ANSWER_HISTORY_LENGTH = 1200;
const hints = {
  request: 'Например, что запросил клиент?',
  client: 'Например, что клиент запрашивает чаще всего?',
  quote: 'Например, какие условия оплаты указаны в КП?',
  desk: 'Например, какие заявки сейчас в работе?',
};

function isDocument(path: string) {
  return /^\/api\/v1\/files\/[A-Za-z0-9_-]+\/download$/.test(path);
}

function safeSource(source: Source) {
  return (
    source.href === '/requests' ||
    /^\/requests\/[A-Za-z0-9_-]+(?:\?tab=(?:quotes|calculations))?$/.test(source.href) ||
    /^\/requests\?client_id=[A-Za-z0-9_-]+$/.test(source.href) ||
    isDocument(source.href)
  );
}

function MessageBubble({ message, onNavigate }: { message: Message; onNavigate?: () => void }) {
  const sources = (message.sources || []).filter(safeSource);
  return (
    <article className={`assistant-chat-message assistant-chat-message--${message.role}`}>
      <strong>{message.role === 'user' ? 'Вы' : 'Кими'}</strong>
      <p>{message.content}</p>
      {sources.length > 0 && (
        <ul className="assistant-chat-sources" aria-label="Источники">
          {sources.map((source) => (
            <li key={source.href}>
              {isDocument(source.href) ? (
                <a href={source.href} download>
                  {source.label}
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
                  {source.label}
                </Link>
              )}
            </li>
          ))}
        </ul>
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
  onNavigate,
}: AssistantChatProps) {
  const fieldId = useId();
  const [history, setHistory] = useState<Message[]>([]);
  const [draft, setDraft] = useState('');
  const [pendingQuestion, setPendingQuestion] = useState('');
  const [error, setError] = useState<unknown>();
  const active = useRef<AbortController | null>(null);
  const transcript = useRef<HTMLDivElement>(null);

  useEffect(() => () => active.current?.abort(), []);

  useEffect(() => {
    const pane = transcript.current;
    if (pane) pane.scrollTop = pane.scrollHeight;
  }, [history, pendingQuestion]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = draft.trim();
    if (!question || active.current) return;

    const controller = new AbortController();
    active.current = controller;
    setPendingQuestion(question);
    setDraft('');
    setError(undefined);

    const message = { role: 'user', content: question } as const;
    const messages = [...history.slice(-4), message].map(({ role, content }) => ({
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
      active.current = null;
      if (!controller.signal.aborted) setPendingQuestion('');
    }
  }

  return (
    <section className="assistant-chat" aria-label={title || 'Чат с Кими'}>
      {title && <h3>{title}</h3>}
      {(history.length > 0 || pendingQuestion) && (
        <div
          className="assistant-chat-transcript"
          role="log"
          aria-label="Сообщения"
          ref={transcript}
        >
          {history.map((message, index) => (
            <MessageBubble key={index} message={message} onNavigate={onNavigate} />
          ))}
          {pendingQuestion && (
            <MessageBubble message={{ role: 'user', content: pendingQuestion }} />
          )}
        </div>
      )}
      {pendingQuestion && (
        <p className="assistant-chat-status" role="status">
          Кими готовит ответ…
        </p>
      )}
      <ErrorBox error={error} />
      <form className="assistant-chat-form" onSubmit={(event) => void submit(event)}>
        <label className="field" htmlFor={fieldId}>
          Вопрос Кими
          <textarea
            id={fieldId}
            rows={2}
            maxLength={QUESTION_LENGTH}
            placeholder={hints[scope]}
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
        <Button type="submit" busy={Boolean(pendingQuestion)} disabled={!draft.trim()}>
          {!pendingQuestion && <Send size={16} aria-hidden="true" />} Отправить
        </Button>
      </form>
    </section>
  );
}

export function AssistantChat(props: AssistantChatProps) {
  const { scope, contextId, requestId, fileId } = props;
  return <Conversation key={JSON.stringify([scope, contextId, requestId, fileId])} {...props} />;
}
