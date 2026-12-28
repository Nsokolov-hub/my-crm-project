import { Maximize2, Minus, Minimize2, ScanText, Sparkles } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../../app/Auth';
import { useMobileViewport } from '../../lib/useMobileViewport';
import { AssistantChat } from './AssistantChat';
import './AssistantDock.scss';

function DockSession({
  userId,
  requestId,
  canRecognizeQuotes,
  canReadCrm,
  canPublishKnowledge,
  canUseCustoms,
}: {
  userId: string;
  requestId?: string;
  canRecognizeQuotes: boolean;
  canReadCrm: boolean;
  canPublishKnowledge: boolean;
  canUseCustoms: boolean;
}) {
  const mobile = useMobileViewport();
  const panelId = useId();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [wide, setWide] = useState(false);
  const [preferredScope, setPreferredScope] = useState<'desk' | 'request' | 'general'>(
    canReadCrm ? 'request' : 'general',
  );
  const requestActive = Boolean(requestId && preferredScope === 'request');
  const generalActive = preferredScope === 'general' || !canReadCrm;

  function minimize() {
    setOpen(false);
    requestAnimationFrame(() => launcherRef.current?.focus());
  }

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
  }, [open]);

  useEffect(() => {
    const panel = panelRef.current;
    const viewport = window.visualViewport;
    if (!open || !mobile || !panel || !viewport) return;
    const measure = () => {
      panel.style.setProperty('--assistant-height', `${viewport.height}px`);
      panel.style.setProperty('--assistant-offset', `${viewport.offsetTop}px`);
      panel.toggleAttribute('data-compact', viewport.height < 500);
    };
    measure();
    viewport.addEventListener('resize', measure);
    viewport.addEventListener('scroll', measure);
    return () => {
      viewport.removeEventListener('resize', measure);
      viewport.removeEventListener('scroll', measure);
      panel.removeAttribute('data-compact');
    };
  }, [open, mobile]);

  return (
    <div
      className={`assistant-dock${mobile ? ' assistant-dock--mobile' : ''}${wide ? ' assistant-dock--wide' : ''}`}
      data-open={open}
    >
      <div
        id={panelId}
        ref={panelRef}
        className="assistant-dock-panel"
        role="dialog"
        aria-labelledby={titleId}
        tabIndex={-1}
        hidden={!open}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            minimize();
          }
        }}
      >
        <header className="assistant-dock-heading">
          <span className="assistant-dock-mark">
            <Sparkles size={21} aria-hidden="true" />
          </span>
          <div className="assistant-dock-heading-title">
            <h2 id={titleId}>ИИ-ассистент</h2>
            <p>
              {generalActive
                ? 'Свободный ИИ'
                : requestActive
                  ? 'Работа с открытой заявкой'
                  : 'Работа с доступными данными CRM'}
            </p>
            {canUseCustoms && (
              <Link
                to={
                  requestActive
                    ? `/customs-descriptions?source=request&id=${encodeURIComponent(requestId || '')}`
                    : '/customs-descriptions'
                }
                className="assistant-dock-quote-link"
                onClick={minimize}
              >
                <ScanText size={16} aria-hidden="true" /> Таможенные описания
              </Link>
            )}
            {canRecognizeQuotes && (
              <Link
                to="/supplier-quotes"
                className="assistant-dock-quote-link"
                onClick={(event) => {
                  if (!(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey))
                    minimize();
                }}
              >
                <ScanText size={16} aria-hidden="true" /> Разобрать КП
              </Link>
            )}
          </div>
          {!mobile && (
            <button
              type="button"
              className="icon-button"
              aria-label={wide ? 'Уменьшить окно' : 'Развернуть окно'}
              title={wide ? 'Уменьшить окно' : 'Развернуть окно'}
              onClick={() => setWide((current) => !current)}
            >
              {wide ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label="Свернуть ассистента"
            title="Свернуть ассистента"
            onClick={minimize}
          >
            <Minus size={20} />
          </button>
        </header>
        {canReadCrm && (
          <div className="assistant-dock-scopes" role="group" aria-label="Контекст вопроса">
            <button
              type="button"
              aria-pressed={!requestActive && !generalActive}
              onClick={() => setPreferredScope('desk')}
            >
              Вся CRM
            </button>
            {requestId && (
              <button
                type="button"
                aria-pressed={requestActive}
                onClick={() => setPreferredScope('request')}
              >
                Текущая заявка
              </button>
            )}
            <button
              type="button"
              aria-pressed={generalActive}
              onClick={() => setPreferredScope('general')}
            >
              Свободный ИИ
            </button>
          </div>
        )}
        <div className="assistant-dock-conversation" hidden={requestActive || generalActive}>
          <AssistantChat
            scope="desk"
            contextId={userId}
            visible={open && !requestActive && !generalActive}
            onNavigate={minimize}
          />
        </div>
        <div className="assistant-dock-conversation" hidden={!generalActive}>
          <AssistantChat
            scope="general"
            contextId={userId}
            visible={open && generalActive}
            onNavigate={minimize}
            canPublishKnowledge={canPublishKnowledge}
          />
        </div>
        {requestId && (
          <div className="assistant-dock-conversation" hidden={!requestActive}>
            <AssistantChat
              scope="request"
              contextId={requestId}
              visible={open && requestActive}
              onNavigate={minimize}
            />
          </div>
        )}
      </div>
      <button
        type="button"
        ref={launcherRef}
        className="button primary assistant-dock-launcher"
        aria-expanded={open}
        aria-controls={panelId}
        hidden={open}
        onClick={() => setOpen(true)}
      >
        <Sparkles size={20} aria-hidden="true" /> ИИ-ассистент
      </button>
    </div>
  );
}

export function AssistantDock({ canRecognizeQuotes }: { canRecognizeQuotes: boolean }) {
  const auth = useAuth();
  const location = useLocation();
  const userId = auth.session?.user.id;
  const canReadRequests = auth.can?.('requests.read') ?? true;
  const canReadCrm =
    canReadRequests ||
    ['catalog.read', 'clients.read', 'tasks.read', 'analytics.read', 'site_requests.read'].some(
      (code) => auth.can?.(code),
    );
  const requestId = canReadRequests
    ? location.pathname.match(/^\/requests\/([A-Za-z0-9_-]+)\/?$/)?.[1]
    : undefined;
  if (!userId) return null;
  return (
    <DockSession
      key={userId}
      userId={userId}
      requestId={requestId}
      canRecognizeQuotes={canRecognizeQuotes}
      canReadCrm={canReadCrm}
      canPublishKnowledge={auth.can?.('ai.manage') ?? false}
      canUseCustoms={auth.can?.('catalog.read') ?? false}
    />
  );
}
