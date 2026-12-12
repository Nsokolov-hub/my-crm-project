import {
  Bell,
  BookOpen,
  Building2,
  ChartNoAxesCombined,
  ChevronDown,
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
  Search,
  Settings2,
  Truck,
  Wallet,
  ClipboardList,
  CheckCheck,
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
import { ErrorBoundary } from '../components/ErrorBoundary';
import { useMobileViewport } from '../lib/useMobileViewport';
import { requestInstall, useInstallMode, usesAppleInstallMenu } from '../pwa/install';
import '../styles/communication-v2.scss';
import '../styles/business.scss';
const links = [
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
  {
    label: 'Заявки с сайта',
    path: '/site-requests',
    icon: Globe,
    permission: 'site_requests.read',
  },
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
];
const operations = [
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
const team = [
  {
    label: 'Аналитика',
    path: '/analytics',
    icon: ChartNoAxesCombined,
    permission: 'analytics.read',
  },
  { label: 'Обсуждения', path: '/chats', icon: MessageSquare, permission: 'chats.use' },
];
const accountLinks = [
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
  const availableTeam = team.filter((link) => allowed(link.permission));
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
          <button className="workspace-switch" onClick={() => navigate('/settings')}>
            <span className="workspace-avatar">Р</span>
            <span>
              Рабочее пространство<small>Продажи и закупки</small>
            </span>
            <ChevronDown size={16} />
          </button>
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
            <div className="sidebar-note">
              <span className="online-dot" /> Единое пространство команды
            </div>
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
          <span className="topbar-label">
            CRM / <strong>Рабочее пространство</strong>
          </span>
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
            <div className="user-info">
              <span className="avatar">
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
            </div>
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
          {availableLinks
            .filter((link) => link.mobileLabel)
            .map(({ mobileLabel, path, icon: Icon }) => (
              <NavLink key={path} to={path} end={path === '/'}>
                <Icon size={21} aria-hidden="true" />
                {mobileLabel}
              </NavLink>
            ))}
          <button type="button" aria-expanded={mobile && more} onClick={() => setMore(true)}>
            <Ellipsis size={23} aria-hidden="true" />
            Ещё
          </button>
        </nav>
      )}
      {mobile && more && (
        <Modal title={installHelp ? 'Установить Реактив CRM' : 'Ещё'} onClose={closeMore}>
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
              {[
                ...availableLinks.filter((link) => !link.mobileLabel),
                ...availableOperations,
                ...availableTeam,
              ].map(({ label, path, icon: Icon }) => (
                <NavLink key={path} to={path} onClick={closeMore}>
                  <Icon size={20} aria-hidden="true" /> {label}
                  {path === '/chats' && unreadChats > 0 && (
                    <span className="nav-unread-badge">
                      {unreadChats > 99 ? '99+' : unreadChats}
                    </span>
                  )}
                </NavLink>
              ))}
              {accountLinks.map(({ mobileLabel, path, icon: Icon }) => (
                <NavLink key={path} to={path} onClick={closeMore}>
                  <Icon size={20} aria-hidden="true" /> {mobileLabel}
                </NavLink>
              ))}
              {installMode !== 'installed' && (
                <button type="button" onClick={() => setInstallHelp(true)}>
                  <Download size={20} aria-hidden="true" /> Установить приложение
                </button>
              )}
              <button type="button" onClick={() => void auth.logout()}>
                <LogOut size={20} aria-hidden="true" /> Выйти
              </button>
            </nav>
          )}
        </Modal>
      )}
    </div>
  );
}
