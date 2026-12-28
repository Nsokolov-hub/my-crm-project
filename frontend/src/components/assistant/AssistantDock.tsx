import { Maximize2, Minus, Minimize2, ScanText, Sparkles } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../../app/Auth';
import { useMobileViewport } from '../../lib/useMobileViewport';
import { AssistantChat } from './AssistantChat';
import './AssistantDock.scss';

type SectionMeta = {
  subtitle: string;
  suggestions?: string[];
};

const SECTION_HINTS: Array<[string, SectionMeta]> = [
  [
    '/waves',
    {
      subtitle: 'Контекст раздела «Волны поставок»',
      suggestions: [
        'Какие волны поставок сейчас активны и какие даты отправки ближайшие?',
        'Какие заказы и маршруты в текущих волнах?',
        'Как распределяются общие расходы волны?',
      ],
    },
  ],
  [
    '/supplier-orders',
    {
      subtitle: 'Контекст раздела «Заказы поставщикам»',
      suggestions: [
        'Какие заказы поставщикам сейчас в работе и какие ожидаются ближайшими?',
        'Какие заказы поставщикам требуют внимания?',
        'Как оформить заказ поставщику по согласованным позициям?',
      ],
    },
  ],
  [
    '/site-requests',
    {
      subtitle: 'Контекст раздела «Заявки с сайта»',
      suggestions: [
        'Какие новые заявки с сайта пришли недавно?',
        'Какие заявки с сайта в работе?',
        'Какие открытые заявки сейчас горят по срокам?',
      ],
    },
  ],
  [
    '/stock-catalog',
    {
      subtitle: 'Контекст раздела «Каталог наличия»',
      suggestions: [
        'Проверь наличие по артикулу или CAS на сайте',
        'Как проверяется актуальность наличия на сайте?',
        'Какие заявки сейчас в работе?',
      ],
    },
  ],
  [
    '/restrictions',
    {
      subtitle: 'Контекст раздела «Список запретов»',
      suggestions: [
        'Какие вещества находятся в списке запретов?',
        'Проверь вещество по номеру CAS в списке запретов',
        'Как работает согласование запрещённых позиций?',
      ],
    },
  ],
  [
    '/analytics',
    {
      subtitle: 'Контекст раздела «Аналитика»',
      suggestions: [
        'Дай статистику по продажам среди менеджеров за этот месяц',
        'Какая конверсия и дебиторская задолженность за текущий месяц?',
        'Сравни продажи за этот и прошлый месяц',
      ],
    },
  ],
  [
    '/documents',
    {
      subtitle: 'Контекст раздела «КП и счета»',
      suggestions: [
        'Какие последние КП и счета выставлены?',
        'Какие счета ещё не оплачены?',
        'Как аннулировать и перевыпустить счёт?',
      ],
    },
  ],
  [
    '/payments',
    {
      subtitle: 'Контекст раздела «Оплаты»',
      suggestions: [
        'Какие последние оплаты поступили?',
        'Какие оплаты ожидают подтверждения?',
        'Как распределить платёж по счетам?',
      ],
    },
  ],
  [
    '/payment-calendar',
    {
      subtitle: 'Контекст раздела «Платёжный календарь»',
      suggestions: [
        'Какие ближайшие платежи запланированы в календаре оплат?',
        'Какие поступления и списания запланированы на эту неделю?',
        'Какие оплаты уже подтверждены?',
      ],
    },
  ],
  [
    '/approvals',
    {
      subtitle: 'Контекст раздела «Согласования»',
      suggestions: [
        'Какие заявки сейчас на согласовании?',
        'Кто руководитель по последним согласованиям?',
        'Как устроен процесс согласования состава?',
      ],
    },
  ],
  [
    '/tasks',
    {
      subtitle: 'Контекст раздела «Задачи»',
      suggestions: [
        'Какие задачи требуют внимания сегодня?',
        'Сколько открытых и просроченных задач?',
        'Какие заявки сейчас в работе?',
      ],
    },
  ],
  [
    '/clients',
    {
      subtitle: 'Контекст раздела «Клиенты»',
      suggestions: [
        'Найди информацию по клиенту и его последним заявкам',
        'Какие задачи требуют внимания сегодня?',
        'Какие заявки сейчас в работе?',
      ],
    },
  ],
  [
    '/contacts',
    {
      subtitle: 'Контекст раздела «Контакты»',
      suggestions: [
        'Найди контакты компании из базы',
        'Какие звонки были последними?',
        'Какие заявки сейчас в работе?',
      ],
    },
  ],
  [
    '/calls',
    {
      subtitle: 'Контекст раздела «База обзвона»',
      suggestions: [
        'Какие последние звонки и результаты обзвона?',
        'Какие задачи требуют внимания сегодня?',
        'Какие заявки сейчас в работе?',
      ],
    },
  ],
  [
    '/certificates',
    {
      subtitle: 'Контекст раздела «Сертификаты»',
      suggestions: [
        'Найди сертификат по артикулу',
        'Какие последние сертификаты загружены?',
        'Какие заявки сейчас в работе?',
      ],
    },
  ],
  [
    '/supplier-quotes',
    {
      subtitle: 'Контекст раздела «Разбор КП»',
      suggestions: [
        'Как устроен разбор сканов и сопоставление фасовок?',
        'Какие заявки сейчас на этапе сбора КП?',
        'Дай статистику по продажам среди менеджеров за этот месяц',
      ],
    },
  ],
];

function sectionMeta(pathname: string): SectionMeta {
  const clean = pathname.replace(/\/+$/, '') || '/';
  for (const [prefix, meta] of SECTION_HINTS) {
    if (clean === prefix || clean.startsWith(prefix + '/')) {
      return meta;
    }
  }
  return { subtitle: 'Работа с доступными данными CRM' };
}

function DockSession({
  userId,
  requestId,
  pagePath,
  section,
  canRecognizeQuotes,
  canReadCrm,
  canPublishKnowledge,
  canUseCustoms,
}: {
  userId: string;
  requestId?: string;
  pagePath?: string;
  section: SectionMeta;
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
            <p>{requestActive ? 'Работа с открытой заявкой' : section.subtitle}</p>
            <div className="assistant-dock-heading-links">
              <Link
                to="/ai-chat"
                className="assistant-dock-quote-link"
                onClick={(event) => {
                  if (!(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey))
                    minimize();
                }}
              >
                <Sparkles size={15} aria-hidden="true" /> ИИ-чат на весь экран
              </Link>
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
            </div>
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
            pagePath={pagePath}
            canPublishKnowledge={canPublishKnowledge}
            suggestionsOverride={section.suggestions}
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
              pagePath={pagePath}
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
        aria-label="ИИ-ассистент"
        title="ИИ-ассистент"
        aria-expanded={open}
        aria-controls={panelId}
        hidden={open}
        onClick={() => setOpen(true)}
      >
        <Sparkles size={20} aria-hidden="true" />
        <span className="assistant-dock-launcher-label">ИИ-ассистент</span>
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
  const tab = new URLSearchParams(location.search).get('tab');
  const candidatePath =
    tab && /^[A-Za-z0-9_-]{1,32}$/.test(tab)
      ? `${location.pathname}?tab=${tab}`
      : location.pathname;
  const pagePath = /^\/[A-Za-z0-9_./?=&%-]{0,159}$/.test(candidatePath) ? candidatePath : undefined;
  const section = sectionMeta(location.pathname);
  if (!userId || location.pathname === '/ai-chat') return null;
  return (
    <DockSession
      key={userId}
      userId={userId}
      requestId={requestId}
      pagePath={pagePath}
      section={section}
      canRecognizeQuotes={canRecognizeQuotes}
      canReadCrm={canReadCrm}
      canPublishKnowledge={auth.can?.('ai.manage') ?? false}
      canUseCustoms={auth.can?.('catalog.read') ?? false}
    />
  );
}
