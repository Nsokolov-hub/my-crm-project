import {
  Bell,
  BookOpen,
  Building2,
  ChartNoAxesCombined,
  CircleHelp,
  ClipboardCheck,
  FileBadge,
  FileText,
  FlaskConical,
  Globe,
  LayoutDashboard,
  LogOut,
  Ellipsis,
  Download,
  PackageCheck,
  MessageSquare,
  Phone,
  ScanText,
  ShieldCheck,
  Search,
  Settings2,
  Sparkles,
  Truck,
  Wallet,
  ClipboardList,
  CheckCheck,
  type LucideIcon,
} from 'lucide-react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { Suspense, useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { useAuth } from './Auth';
import { ChatCallProvider } from './ChatCalls';
import { Button, Loading, Modal } from '../components/ui';
import { api } from '../lib/api';
import { useApi, usePolling } from '../lib/hooks';
import { useLiveEvents } from '../lib/liveEvents';
import type { Page } from '../lib/types';
import { AssistantDock } from '../components/assistant/AssistantDock';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { useMobileViewport } from '../lib/useMobileViewport';
import { requestInstall, useInstallMode, usesAppleInstallMenu } from '../pwa/install';
import '../styles/communication-v2.scss';
import '../styles/business.scss';
import './mobile-navigation.scss';

type NavigationLink = {
  label: string;
  mobileLabel?: string;
  path: string;
  icon: LucideIcon;
  permission?: string | string[];
};

const chatsLink = {
  label: 'Обсуждения',
  mobileLabel: 'Чаты',
  path: '/chats',
  icon: MessageSquare,
  permission: 'chats.use',
};
const siteRequestsLink = {
  label: 'Заявки с сайта',
  path: '/site-requests',
  icon: Globe,
  permission: 'site_requests.read',
};
const mobileShortcuts: NavigationLink[] = [chatsLink, siteRequestsLink];
const mobileShortcutPaths = new Set(mobileShortcuts.map(({ path }) => path));

const links: NavigationLink[] = [
  {
    label: 'Рабочий стол',
    mobileLabel: 'Сегодня',
    path: '/',
    icon: LayoutDashboard,
    permission: undefined,
  },
  {
    label: 'Заявки',
    mobileLabel: 'Заявки',
    path: '/requests',
    icon: ClipboardList,
    permission: 'requests.read',
  },
  siteRequestsLink,
  {
    label: 'Клиенты',
    mobileLabel: 'Клиенты',
    path: '/clients',
    icon: Building2,
    permission: 'clients.read',
  },
  { label: 'Контакты', path: '/contacts', icon: Building2, permission: 'clients.read' },
  { label: 'База обзвона', path: '/calls', icon: Phone, permission: 'clients.read' },
  { label: 'Задачи', path: '/tasks', icon: CheckCheck, permission: 'tasks.read' },
  {
    label: 'ИИ-чат',
    mobileLabel: 'ИИ-чат',
    path: '/ai-chat',
    icon: Sparkles,
    permission: 'ai.use',
  },
];
const operations: NavigationLink[] = [
  {
    label: 'Заказы поставщикам',
    path: '/supplier-orders',
    icon: Truck,
    // A logistician sees the ordered positions to move them along the delivery.
    permission: ['procurement.write', 'supplier_orders.delivery'],
  },
  { label: 'Платёжный календарь', path: '/payment-calendar', icon: Wallet, permission: undefined },
  {
    label: 'Отсутствие сотрудников',
    path: '/employee-absences',
    icon: CheckCheck,
    permission: 'approvals.decide',
  },
  {
    label: 'Список запретов',
    path: '/restrictions',
    icon: FlaskConical,
    permission: 'catalog.read',
  },
  { label: 'Номенклатура', path: '/catalog', icon: FlaskConical, permission: 'catalog.read' },
  {
    label: 'Каталог наличия',
    path: '/stock-catalog',
    icon: PackageCheck,
    permission: 'catalog.read',
  },
  { label: 'Документы', path: '/documents', icon: FileText, permission: 'requests.read' },
  { label: 'Сертификаты', path: '/certificates', icon: FileBadge, permission: 'catalog.read' },
  { label: 'Оплаты', path: '/payments', icon: Wallet, permission: 'requests.read' },
  { label: 'Согласования', path: '/approvals', icon: ClipboardCheck, permission: 'requests.read' },
  { label: 'Волны поставок', path: '/waves', icon: Truck, permission: 'requests.read' },
];
const team: NavigationLink[] = [
  { label: 'Доступ к ИИ', path: '/assistant-access', icon: ShieldCheck, permission: 'ai.manage' },
  {
    label: 'Аналитика',
    path: '/analytics',
    icon: ChartNoAxesCombined,
    permission: 'analytics.read',
  },
  chatsLink,
];
const accountLinks: NavigationLink[] = [
  { label: 'Настройки', mobileLabel: 'Мой аккаунт', path: '/settings', icon: Settings2 },
  {
    label: 'Помощь и процессы',
    mobileLabel: 'Помощь и процессы',
    path: '/guide',
    icon: CircleHelp,
  },
];

export function Layout() {
  return (
    <ChatCallProvider>
      <WorkspaceLayout />
    </ChatCallProvider>
  );
}

function WorkspaceLayout() {
  const auth = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [routeMemory] = useState(() => new Map<string, unknown>());
  useLayoutEffect(() => {
    if (window.scrollY) window.scrollTo(0, 0);
  }, [location.pathname]);
  const mobile = useMobileViewport();
  const [more, setMore] = useState(false);
  const [installHelp, setInstallHelp] = useState(false);
  const installMode = useInstallMode();
  function closeMore() {
    setMore(false);
    setInstallHelp(false);
  }
  const [search, setSearch] = useState('');
  const notifications = useApi<Page>('/notifications?read=false&page_size=1');
  const refreshNotifications = notifications.refresh;
  usePolling(refreshNotifications, 30000);
  useEffect(() => {
    window.addEventListener('crm:notifications-read', refreshNotifications);
    return () => window.removeEventListener('crm:notifications-read', refreshNotifications);
  }, [refreshNotifications]);
  const name = auth.session?.user.name || 'Сотрудник';
  const allowed = (permission?: string | string[]) =>
    !permission || [permission].flat().some((code) => auth.can(code));
  const availableLinks = links.filter((link) => allowed(link.permission));
  const availableOperations = operations.filter((link) => allowed(link.permission));
  const canRecognizeQuotes =
    auth.can('ai.use') &&
    auth.can('requests.read') &&
    auth.can('quotes.write') &&
    auth.can('finance.purchase.read') &&
    auth.can('catalog.read');
  if (auth.can('ai.use') && auth.can('catalog.read')) {
    availableOperations.unshift({
      label: 'Таможенные описания',
      path: '/customs-descriptions',
      icon: FileText,
    });
  }
  if (canRecognizeQuotes) {
    availableOperations.unshift({
      label: 'Распознавание КП',
      path: '/supplier-quotes',
      icon: ScanText,
    });
  }
  const availableTeam = team.filter((link) => allowed(link.permission));
  const dockLinks = mobileShortcuts.filter((link) => allowed(link.permission));
  const dockHasActiveLink = dockLinks.some(
    ({ path }) => location.pathname === path || location.pathname.startsWith(`${path}/`),
  );
  const moreGroups = [
    { label: 'Работа', links: availableLinks.filter(({ path }) => !mobileShortcutPaths.has(path)) },
    { label: 'Операции', links: availableOperations },
    { label: 'Команда', links: availableTeam.filter(({ path }) => !mobileShortcutPaths.has(path)) },
    { label: 'Аккаунт', links: accountLinks, showAccountActions: true },
  ];
  const canUseChats = auth.can('chats.use');
  const [unreadChats, setUnreadChats] = useState(0);
  const refreshChats = useCallback(() => {
    if (!canUseChats) return;
    void api<{ unread: number }>('/chats/unread-count')
      .then((result) => setUnreadChats(result.unread))
      .catch(() => undefined);
  }, [canUseChats]);
  useEffect(() => {
    refreshChats();
    window.addEventListener('crm:chats-read', refreshChats);
    return () => window.removeEventListener('crm:chats-read', refreshChats);
  }, [refreshChats]);
  usePolling(refreshChats, canUseChats ? 10000 : null);
  useLiveEvents((event) => {
    if (event.kind === 'notification' || event.kind === 'resync') refreshNotifications();
    if (event.kind === 'chat' || event.kind === 'resync') refreshChats();
  });
  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Перейти к содержимому
      </a>
      {!mobile && (
        <aside className="sidebar">
          <NavLink to="/" className="brand">
            <span className="brand-symbol">
              <FlaskConical size={23} />
            </span>
            <span>
              реактив<span className="brand-crm"> CRM</span>
            </span>
          </NavLink>
          <nav aria-label="Основная навигация">
            <span className="nav-label">Работа</span>
            {availableLinks.map(({ label, path, icon: Icon }) => (
              <NavLink key={path} to={path} end={path === '/'}>
                <Icon size={19} />
                {label}
              </NavLink>
            ))}
            {availableOperations.length > 0 && (
              <>
                <span className="nav-label">Операции</span>
                {availableOperations.map(({ label, path, icon: Icon }) => (
                  <NavLink key={path} to={path}>
                    <Icon size={19} />
                    {label}
                  </NavLink>
                ))}
              </>
            )}
            {availableTeam.length > 0 && <span className="nav-label">Команда</span>}
            {availableTeam.map(({ label, path, icon: Icon }) => (
              <NavLink key={path} to={path}>
                <Icon size={19} />
                {label}
                {path === '/chats' && unreadChats > 0 && (
                  <span className="nav-unread-badge" aria-label={`Непрочитанных: ${unreadChats}`}>
                    {unreadChats > 99 ? '99+' : unreadChats}
                  </span>
                )}
              </NavLink>
            ))}
          </nav>
          <div className="sidebar-bottom">
            {accountLinks.map(({ label, path, icon: Icon }) => (
              <NavLink key={path} to={path}>
                <Icon size={19} />
                {label}
              </NavLink>
            ))}
          </div>
        </aside>
      )}
      <div className="main-shell">
        <header className="topbar">
          <NavLink to="/" className="brand mobile-brand">
            <span className="brand-symbol">
              <FlaskConical size={21} />
            </span>
            <span>
              реактив<span className="brand-crm"> CRM</span>
            </span>
          </NavLink>
          {auth.can('requests.read') && (
            <form
              className="global-search"
              onSubmit={(e) => {
                e.preventDefault();
                navigate(`/requests?q=${encodeURIComponent(search)}`);
              }}
            >
              <Search size={17} />
              <input
                aria-label="Поиск заявок"
                placeholder="Поиск заявок…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <kbd>↵</kbd>
            </form>
          )}
          <div className="topbar-actions">
            <NavLink className="icon-button" to="/guide" aria-label="Руководство">
              <BookOpen size={19} />
            </NavLink>
            <NavLink
              className="icon-button notification-button"
              to="/notifications"
              aria-label={`Уведомления, непрочитанных: ${notifications.data?.unread || 0}`}
            >
              <Bell size={20} />
              {Boolean(notifications.data?.unread) && (
                <span className="nav-unread-badge">{notifications.data?.unread}</span>
              )}
            </NavLink>
            <span className="topbar-divider" />
            <NavLink className="user-info" to="/settings" aria-label={`Мой аккаунт, ${name}`}>
              <span className="avatar" aria-hidden="true">
                {name
                  .split(' ')
                  .map((v) => v[0])
                  .slice(0, 2)
                  .join('')}
              </span>
              <span>
                <strong>{name}</strong>
                <small>Мой аккаунт</small>
              </span>
            </NavLink>
            <button
              className="icon-button"
              title="Завершить сеанс"
              aria-label="Выйти"
              onClick={() => void auth.logout()}
            >
              <LogOut size={17} />
            </button>
          </div>
        </header>
        <main id="main-content" className="main-content" tabIndex={-1}>
          <ErrorBoundary resetKey={location.pathname}>
            <Suspense fallback={<Loading />}>
              <Outlet context={routeMemory} />
            </Suspense>
          </ErrorBoundary>
        </main>
        <footer className="app-footer">
          <span>Реактив CRM</span>
          <span>Часовой пояс: Москва, UTC+3</span>
        </footer>
      </div>
      {mobile && (
        <nav className="mobile-bottom-nav" aria-label="Мобильная навигация">
          {dockLinks.map(({ label, mobileLabel, path, icon: Icon }) => {
            const unread = path === '/chats' ? unreadChats : 0;
            return (
              <NavLink
                key={path}
                to={path}
                aria-description={unread > 0 ? `Непрочитанных: ${unread}` : undefined}
              >
                <span className="mobile-nav-icon" aria-hidden="true">
                  <Icon size={19} />
                  {unread > 0 && (
                    <span className="mobile-nav-badge">{unread > 99 ? '99+' : unread}</span>
                  )}
                </span>
                {mobileLabel || label}
              </NavLink>
            );
          })}
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={more}
            data-current={!dockHasActiveLink || undefined}
            onClick={() => setMore(true)}
          >
            <span className="mobile-nav-icon" aria-hidden="true">
              <Ellipsis size={21} />
            </span>
            Ещё
          </button>
        </nav>
      )}
      {mobile && more && (
        <Modal
          className="mobile-more-sheet"
          title={installHelp ? 'Установить Реактив CRM' : 'Ещё'}
          onClose={closeMore}
        >
          {installHelp ? (
            <div className="form-body install-help">
              {installMode === 'prompt' ? (
                <Button onClick={() => void requestInstall().catch(() => undefined)}>
                  <Download size={18} /> Установить приложение
                </Button>
              ) : usesAppleInstallMenu() ? (
                <p>Откройте CRM в Safari, нажмите «Поделиться» и выберите «На экран „Домой“».</p>
              ) : (
                <p>
                  Откройте меню браузера и выберите «Установить приложение» или «Добавить на главный
                  экран», если этот пункт доступен.
                </p>
              )}
              <Button variant="secondary" onClick={() => setInstallHelp(false)}>
                Назад в меню
              </Button>
            </div>
          ) : (
            <nav className="mobile-more-links" aria-label="Другие разделы">
              {moreGroups
                .filter((group) => group.links.length > 0)
                .map((group) => (
                  <section key={group.label} className="mobile-more-group">
                    <h3>{group.label}</h3>
                    <div className="mobile-more-grid">
                      {group.links.map(({ label, mobileLabel, path, icon: Icon }) => (
                        <NavLink key={path} to={path} end={path === '/'} onClick={closeMore}>
                          <Icon size={18} aria-hidden="true" /> {mobileLabel || label}
                        </NavLink>
                      ))}
                      {group.showAccountActions && (
                        <>
                          {installMode !== 'installed' && (
                            <button type="button" onClick={() => setInstallHelp(true)}>
                              <Download size={18} aria-hidden="true" /> Установить приложение
                            </button>
                          )}
                          <button type="button" onClick={() => void auth.logout()}>
                            <LogOut size={18} aria-hidden="true" /> Выйти
                          </button>
                        </>
                      )}
                    </div>
                  </section>
                ))}
            </nav>
          )}
        </Modal>
      )}
      {auth.can('ai.use') && <AssistantDock canRecognizeQuotes={canRecognizeQuotes} />}
    </div>
  );
}
