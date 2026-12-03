import {
  ArrowDown,
  ArrowUp,
  Building2,
  Columns3,
  List,
  Plus,
  Search,
  SlidersHorizontal,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  Link,
  useLocation,
  useNavigate,
  useOutletContext,
  useSearchParams,
} from 'react-router-dom';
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
} from '../components/ui';
import { useAuth } from '../app/Auth';
import { api } from '../lib/api';
import { requestFields } from '../lib/fields';
import { date, decimal, stages, stageLabels } from '../lib/format';
import { useApi, useCommand, useDebounced } from '../lib/hooks';
import type { Column, Page, RequestEntity } from '../lib/types';
import { useMobileViewport } from '../lib/useMobileViewport';
import './Requests.scss';

/** Business remark of 31 October 2026: the filters an employee saves; the list always opens with them. */
const PREFERENCE = '/me/preferences/requests.filters';
/** Business remark of 3 November 2026: the columns an employee shows, in their order, kept for them. */
const COLUMNS_PREFERENCE = '/me/preferences/requests.columns';

const OVERDUE_QUOTE_DAYS = 5;

function quoteWaitClass(request: RequestEntity) {
  return (request.quote_wait_days ?? 0) >= OVERDUE_QUOTE_DAYS ? 'request-quote-overdue' : '';
}

function RequestIdentity({
  request,
  showClient = false,
}: {
  request: RequestEntity;
  showClient?: boolean;
}) {
  return (
    <span className={`request-identity${showClient ? ' with-client' : ''}`}>
      <strong className="request-number">{request.number}</strong>{' '}
      {showClient && <span className="request-card-client">{request.client_name}</span>}{' '}
      <span className="request-list-title">{request.title}</span>{' '}
      {request.quote_wait_days != null && (
        <small className="request-quote-wait">Ждём квоту {request.quote_wait_days} раб. дн.</small>
      )}
    </span>
  );
}

type RequestColumn = Column<RequestEntity> & { title: string };
const REQUEST_COLUMNS: RequestColumn[] = [
  {
    key: 'number',
    label: 'Заявка',
    title: 'Заявка (номер и название)',
    render: (r) => <RequestIdentity request={r} />,
  },
  { key: 'client_name', label: 'Клиент', title: 'Клиент' },
  {
    key: 'client_tax_id',
    label: 'ИНН клиента',
    title: 'ИНН клиента',
    sortable: false,
    render: (r) => String(r.client_tax_id || '—'),
  },
  {
    key: 'contact_name',
    label: 'Контакт',
    title: 'Контактное лицо',
    sortable: false,
    render: (r) => String(r.contact_name || '—'),
  },
  {
    // Business remarks of 21 and 22 October 2026: suppliers that answered, a refusal included.
    key: 'answered_suppliers',
    label: 'Ответы поставщиков',
    title: 'Ответы поставщиков',
    sortable: false,
    render: (r) => {
      const answered = Number(r.answered_suppliers || 0);
      const asked = Number(r.asked_suppliers || 0);
      const priced = Number(r.quoted_suppliers || 0);
      if (!asked && !answered) return '—';
      return (
        <span className="stacked">
          <span>
            {answered} из {asked}
          </span>
          {priced < answered && <small>с ценой: {priced}</small>}
        </span>
      );
    },
  },
  {
    key: 'items_count',
    label: 'Позиций',
    title: 'Позиций в заявке',
    sortable: false,
    render: (r) => String(r.items_count ?? '—'),
  },
  {
    key: 'commercial_stage',
    label: 'Коммерческий этап',
    title: 'Коммерческий этап',
    sortable: false,
    render: (r) => <Badge value={r.commercial_stage} />,
  },
  { key: 'owner_name', label: 'Ответственный', title: 'Ответственный', sortable: false },
  {
    // Business remark of 31 October 2026: when the latest proposal of the request was issued.
    key: 'last_proposal_at',
    label: 'Последнее КП',
    title: 'Последнее КП — дата',
    render: (r) => (r.last_proposal_at ? date(r.last_proposal_at, true) : '—'),
  },
  {
    key: 'last_proposal_total',
    label: 'Сумма КП',
    title: 'Сумма последнего КП',
    sortable: false,
    render: (r) =>
      r.last_proposal_total
        ? `${decimal(r.last_proposal_total)} ${String(r.last_proposal_currency || '')}`.trim()
        : '—',
  },
  {
    key: 'wave_number',
    label: 'Волна',
    title: 'Волна поставки',
    sortable: false,
    render: (r) => String(r.wave_number || '—'),
  },
  {
    key: 'source',
    label: 'Источник',
    title: 'Источник заявки',
    sortable: false,
    render: (r) => String(r.source || '—'),
  },
  { key: 'due_at', label: 'Срок', title: 'Срок', render: (r) => date(r.due_at) },
  {
    key: 'sale_confirmed_at',
    label: 'Продажа',
    title: 'Продажа подтверждена',
    sortable: false,
    render: (r) => (r.sale_confirmed_at ? date(r.sale_confirmed_at) : '—'),
  },
  {
    key: 'closed_at',
    label: 'Закрыта',
    title: 'Дата закрытия',
    sortable: false,
    render: (r) => (r.closed_at ? date(r.closed_at) : '—'),
  },
  { key: 'created_at', label: 'Создана', title: 'Создана', render: (r) => date(r.created_at) },
];
const DEFAULT_COLUMNS = [
  'number',
  'client_name',
  'answered_suppliers',
  'commercial_stage',
  'owner_name',
  'last_proposal_at',
  'due_at',
  'created_at',
];
const KNOWN_COLUMNS = new Set(REQUEST_COLUMNS.map((column) => column.key));
function savedColumns(value: Record<string, unknown> | null | undefined): string[] | null {
  if (typeof value?.columns !== 'string') return null;
  const keys = value.columns
    .split(',')
    .filter((key, index, all) => KNOWN_COLUMNS.has(key) && all.indexOf(key) === index);
  // The number opens the request: it is always shown.
  return keys.length ? (keys.includes('number') ? keys : ['number', ...keys]) : null;
}

/** The «Столбцы» menu: show or hide a column and move it; every change is saved for the employee. */
type ClientOption = { id: string; name: string };
const clientIdList = (value: string) => value.split(',').filter(Boolean);
/**
 * «Клиенты» (business remark of 5 November 2026): requests of several clients at once. The clients are searched
 * by name; the chosen ones stay at the top of the menu and are saved with the other filters.
 */
function ClientFilter({ value, onChange }: { value: string; onChange: (ids: string) => void }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounced(search);
  const [names, setNames] = useState<Record<string, string>>({});
  const root = useRef<HTMLDivElement>(null);
  const chosen = clientIdList(value);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  // Saved filters hold ids only: the names of the chosen clients are read once.
  const unknown = chosen.filter((id) => !names[id]);
  const known = useApi<Page<ClientOption>>(
    unknown.length
      ? `/counterparties?${new URLSearchParams({ ids: unknown.join(','), page_size: '100' })}`
      : null,
  );
  useEffect(() => {
    const rows = known.data?.items;
    if (rows?.length)
      setNames((current) => ({
        ...current,
        ...Object.fromEntries(rows.map((row) => [row.id, row.name])),
      }));
  }, [known.data]);
  const found = useApi<Page<ClientOption>>(
    open
      ? `/counterparties?${new URLSearchParams({ q: debouncedSearch, kind: 'client', page_size: '20' })}`
      : null,
  );
  function toggle(client: ClientOption, on: boolean) {
    setNames((current) => ({ ...current, [client.id]: client.name }));
    onChange((on ? [...chosen, client.id] : chosen.filter((id) => id !== client.id)).join(','));
  }
  const label =
    chosen.length === 0
      ? 'Все клиенты'
      : chosen.length === 1
        ? names[chosen[0]] || 'Клиент: 1'
        : `Клиенты: ${chosen.length}`;
  const offered = (found.data?.items || []).filter((row) => !chosen.includes(row.id));
  return (
    <div className="column-picker client-filter" ref={root}>
      <button
        type="button"
        className="column-picker-toggle"
        aria-expanded={open}
        aria-haspopup="true"
        aria-label={`Клиенты: ${chosen.length ? chosen.map((id) => names[id] || id).join(', ') : 'все'}`}
        onClick={() => setOpen((current) => !current)}
      >
        <Building2 size={16} /> <span className="client-filter-label">{label}</span>
      </button>
      {open && (
        <div className="column-picker-menu" role="group" aria-label="Фильтр по клиентам">
          <input
            aria-label="Найти клиента"
            placeholder="Найти клиента…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            autoFocus
          />
          <ul>
            {chosen.map((id) => (
              <li key={id} className="shown">
                <label>
                  <input
                    type="checkbox"
                    checked
                    onChange={() => toggle({ id, name: names[id] || id }, false)}
                  />
                  {names[id] || 'Клиент'}
                </label>
              </li>
            ))}
            {offered.map((client) => (
              <li key={client.id}>
                <label>
                  <input type="checkbox" checked={false} onChange={() => toggle(client, true)} />
                  {client.name}
                </label>
              </li>
            ))}
          </ul>
          {found.loading && <p>Поиск…</p>}
          {!found.loading && !offered.length && <p>Клиентов с таким названием не нашлось.</p>}
          {chosen.length > 0 && (
            <button type="button" className="chip-button" onClick={() => onChange('')}>
              Показать всех клиентов
            </button>
          )}
        </div>
      )}
    </div>
  );
}
function ColumnPicker({
  columns,
  options,
  onChange,
  onReset,
  status,
}: {
  columns: string[];
  options: RequestColumn[];
  onChange: (next: string[]) => void;
  onReset: () => void;
  status: 'idle' | 'saving' | 'saved';
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  // Shown columns first, in their order, then the hidden ones as listed.
  const ordered = [
    ...columns.map((key) => options.find((column) => column.key === key)!),
    ...options.filter((column) => !columns.includes(column.key)),
  ];
  function move(key: string, step: number) {
    const index = columns.indexOf(key);
    const target = index + step;
    if (index < 0 || target < 0 || target >= columns.length) return;
    const next = [...columns];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  }
  return (
    <div className="column-picker" ref={root}>
      <button
        type="button"
        className="column-picker-toggle"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((value) => !value)}
      >
        <SlidersHorizontal size={16} /> Столбцы
      </button>
      {open && (
        <div className="column-picker-menu" role="group" aria-label="Столбцы списка заявок">
          <p>Отметьте столбцы и расставьте их стрелками. Настройка сохраняется для вас.</p>
          <ul>
            {ordered.map((column) => {
              const shown = columns.includes(column.key);
              const index = columns.indexOf(column.key);
              return (
                <li key={column.key} className={shown ? 'shown' : ''}>
                  <label>
                    <input
                      type="checkbox"
                      checked={shown}
                      disabled={column.key === 'number'}
                      onChange={(event) =>
                        onChange(
                          event.target.checked
                            ? [...columns, column.key]
                            : columns.filter((key) => key !== column.key),
                        )
                      }
                    />
                    {column.title}
                  </label>
                  {shown && (
                    <span className="column-picker-moves">
                      <button
                        type="button"
                        aria-label={`Выше: ${column.title}`}
                        disabled={index === 0}
                        onClick={() => move(column.key, -1)}
                      >
                        <ArrowUp size={14} />
                      </button>
                      <button
                        type="button"
                        aria-label={`Ниже: ${column.title}`}
                        disabled={index === columns.length - 1}
                        onClick={() => move(column.key, 1)}
                      >
                        <ArrowDown size={14} />
                      </button>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          <footer>
            <span>
              {status === 'saving'
                ? 'Сохраняем…'
                : status === 'saved'
                  ? 'Сохранено'
                  : 'Настройка сохраняется сама'}
            </span>
            <button type="button" className="chip-button" onClick={onReset}>
              Как по умолчанию
            </button>
          </footer>
        </div>
      )}
    </div>
  );
}
type Filters = {
  q: string;
  stage: string;
  owner_id: string;
  client_ids: string;
  proposal_from: string;
  proposal_to: string;
  quote_wait_min_days: string;
  sort: string;
  direction: string;
  view: 'table' | 'board';
};
const EMPTY: Filters = {
  q: '',
  stage: '',
  owner_id: '',
  client_ids: '',
  proposal_from: '',
  proposal_to: '',
  quote_wait_min_days: '',
  sort: 'created_at',
  direction: 'desc',
  view: 'table',
};
function fromSaved(value: Record<string, unknown> | null | undefined): Filters {
  const text = (key: keyof Filters) => (typeof value?.[key] === 'string' ? String(value[key]) : '');
  return {
    q: text('q'),
    stage: text('stage'),
    owner_id: text('owner_id'),
    client_ids: text('client_ids'),
    proposal_from: text('proposal_from'),
    proposal_to: text('proposal_to'),
    quote_wait_min_days: text('quote_wait_min_days'),
    sort: text('sort') || EMPTY.sort,
    direction: text('direction') === 'asc' ? 'asc' : 'desc',
    view: text('view') === 'board' ? 'board' : 'table',
  };
}
function localDay(offset = 0) {
  const day = new Date();
  day.setDate(day.getDate() + offset);
  return new Date(day.getTime() - day.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
type RequestListState = { filters: Filters; page: number; scrollY: number };

export function Requests() {
  const auth = useAuth();
  const mobile = useMobileViewport();
  const navigate = useNavigate();
  const location = useLocation();
  const routeMemory = useOutletContext<Map<string, unknown> | undefined>();
  const [params, setParams] = useSearchParams();
  const urlSearch = params.get('q') || '';
  const urlStage = params.get('stage') || '';
  const clientId = params.get('client_id');
  const hasLinkedFilters = Boolean(urlSearch || urlStage || clientId);
  const [restored] = useState(() => routeMemory?.get(location.key) as RequestListState | undefined);
  const shouldApplySavedFilters = useRef(!restored && !hasLinkedFilters);
  const [filters, setFilters] = useState<Filters>(
    restored?.filters || {
      ...EMPTY,
      q: urlSearch,
      stage: urlStage,
    },
  );
  const [ready, setReady] = useState(Boolean(restored) || hasLinkedFilters);
  const [saved, setSaved] = useState<Filters | null>(null);
  const [notice, setNotice] = useState('');
  const [creating, setCreating] = useState(params.get('new') === '1');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [page, setPage] = useState(restored?.page || 1);
  const restoreScroll = useRef(restored?.scrollY);
  const pathFilters = useRef({ urlSearch, urlStage, clientId });
  const canRead = auth.can('requests.read');
  const canWrite = auth.can('requests.write');
  const canViewTotals = auth.can('finance.calculations.read');
  const availableColumns = REQUEST_COLUMNS.filter(
    (column) => canViewTotals || column.key !== 'last_proposal_total',
  );
  function rememberList() {
    if (!routeMemory) return;
    routeMemory.set(location.key, {
      filters,
      page,
      scrollY: window.scrollY,
    } satisfies RequestListState);
    if (routeMemory.size > 20) {
      const oldest = routeMemory.keys().next().value;
      if (oldest) routeMemory.delete(oldest);
    }
  }
  function openRequest(id: string, created = false) {
    const replace = created && params.get('new') === '1';
    rememberList();
    navigate(`/requests/${id}`, { replace, state: { returnToRequests: !replace, created } });
  }
  const command = useCommand();
  const [columns, setColumns] = useState<string[]>(DEFAULT_COLUMNS);
  const allowedColumnKeys = columns.filter((key) =>
    availableColumns.some((column) => column.key === key),
  );
  const selectedColumns = allowedColumnKeys.length ? allowedColumnKeys : DEFAULT_COLUMNS;
  const columnsChanged = useRef(false);
  const [columnsStatus, setColumnsStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [columnsError, setColumnsError] = useState<unknown>();
  const { q, stage, sort, direction } = filters;
  const view = mobile ? 'table' : filters.view;
  const debounced = useDebounced(q);
  const users = useApi<Page<{ id: string; name: string }>>(
    canRead && (!mobile || filtersOpen) ? '/users' : null,
  );
  useEffect(() => {
    const previous = pathFilters.current;
    if (
      previous.urlSearch === urlSearch &&
      previous.urlStage === urlStage &&
      previous.clientId === clientId
    )
      return;
    pathFilters.current = { urlSearch, urlStage, clientId };
    shouldApplySavedFilters.current = false;
    setFilters({ ...EMPTY, q: urlSearch, stage: urlStage });
    setPage(1);
    setReady(true);
  }, [urlSearch, urlStage, clientId]);
  useEffect(() => {
    if (params.get('new') === '1') setCreating(true);
  }, [params]);
  useEffect(() => {
    if (!canRead) return;
    let active = true;
    api<{ value: Record<string, unknown> | null }>(PREFERENCE)
      .then((result) => {
        if (!active) return;
        const value = result.value ? fromSaved(result.value) : null;
        setSaved(value);
        if (value && shouldApplySavedFilters.current) setFilters(value);
      })
      .catch(() => undefined)
      .finally(() => active && setReady(true));
    return () => {
      active = false;
    };
    // The saved filters are read once, when the list opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!canRead || mobile) return;
    let active = true;
    api<{ value: Record<string, unknown> | null }>(COLUMNS_PREFERENCE)
      .then((result) => {
        const saved = savedColumns(result.value);
        if (active && saved) setColumns(saved);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [canRead, mobile]);
  // Saved a moment after the last change, so quick clicks in the menu all reach the server in one request.
  useEffect(() => {
    if (!columnsChanged.current) return;
    setColumnsStatus('saving');
    const timer = window.setTimeout(() => {
      const byDefault = columns.join(',') === DEFAULT_COLUMNS.join(',');
      api(
        COLUMNS_PREFERENCE,
        byDefault
          ? { method: 'DELETE' }
          : { method: 'PUT', body: { value: { columns: columns.join(',') } } },
      )
        .then(() => {
          setColumnsStatus('saved');
          setColumnsError(undefined);
        })
        .catch((error: unknown) => {
          setColumnsStatus('idle');
          setColumnsError(error);
        });
    }, 400);
    return () => window.clearTimeout(timer);
  }, [columns]);
  function changeColumns(next: string[]) {
    columnsChanged.current = true;
    setColumns(next);
  }
  function change(patch: Partial<Filters>) {
    shouldApplySavedFilters.current = false;
    setFilters((current) => ({ ...current, ...patch }));
    setPage(1);
    setNotice('');
  }
  function changeQuoteWait(value: string) {
    change({
      quote_wait_min_days: value,
      ...(value ? { proposal_from: '', proposal_to: '' } : {}),
      ...(value && sort === 'last_proposal_at'
        ? { sort: EMPTY.sort, direction: EMPTY.direction }
        : {}),
    });
  }
  const setView = (next: 'table' | 'board') => change({ view: next });
  const query = new URLSearchParams({
    page: String(page),
    page_size: String(view === 'board' ? 100 : 25),
    q: debounced,
    stage,
    sort,
    direction,
  });
  if (filters.owner_id) query.set('owner_id', filters.owner_id);
  if (filters.client_ids) query.set('client_ids', filters.client_ids);
  if (filters.proposal_from) query.set('proposal_from', filters.proposal_from);
  if (filters.proposal_to) query.set('proposal_to', filters.proposal_to);
  if (filters.quote_wait_min_days) query.set('quote_wait_min_days', filters.quote_wait_min_days);
  if (clientId) query.set('client_id', clientId);
  const list = useApi<Page<RequestEntity>>(
    canRead && ready ? `/requests?${query.toString()}` : null,
  );
  useEffect(() => {
    if (!list.data || restoreScroll.current === undefined) return;
    const y = restoreScroll.current;
    const frame = window.requestAnimationFrame(() => {
      window.scrollTo(0, y);
      restoreScroll.current = undefined;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [list.data]);
  const changed = JSON.stringify(filters) !== JSON.stringify(saved || EMPTY);
  async function saveFilters() {
    try {
      await command.run(PREFERENCE, { value: filters }, 'PUT');
      setSaved(filters);
      setNotice('Фильтры сохранены: список заявок будет открываться с ними.');
    } catch {
      /* ErrorBox shows the failure. */
    }
  }
  async function forgetFilters() {
    if (!window.confirm('Удалить сохранённые фильтры? Список заявок будет открываться без них.'))
      return;
    try {
      await command.run(PREFERENCE, {}, 'DELETE');
      setSaved(null);
      setFilters(EMPTY);
      setPage(1);
      setNotice('Сохранённые фильтры удалены.');
    } catch {
      /* ErrorBox shows the failure. */
    }
  }
  const filterControls = (
    <>
      <label className="request-filter-control">
        <span>Коммерческий этап</span>
        <select
          aria-label="Коммерческий этап"
          value={stage}
          onChange={(e) => change({ stage: e.target.value })}
        >
          <option value="">Все этапы</option>
          {stages.map((s) => (
            <option key={s} value={s}>
              {stageLabels[s]}
            </option>
          ))}
        </select>
      </label>
      <label className="request-filter-control">
        <span>Менеджер</span>
        <select
          aria-label="Менеджер"
          value={filters.owner_id}
          onChange={(e) => change({ owner_id: e.target.value })}
        >
          <option value="">Все менеджеры</option>
          {(users.data?.items || []).map((user) => (
            <option key={user.id} value={user.id}>
              {user.name}
            </option>
          ))}
        </select>
      </label>
      <label className="request-filter-control">
        <span>Ожидание квоты</span>
        <select
          aria-label="Ожидание квоты"
          value={filters.quote_wait_min_days}
          onChange={(e) => changeQuoteWait(e.target.value)}
        >
          <option value="">Любое ожидание</option>
          <option value="0">Ждём квоту</option>
          <option value="1">От 1 рабочего дня</option>
          <option value="3">От 3 рабочих дней</option>
          <option value={OVERDUE_QUOTE_DAYS}>Более 4 рабочих дней</option>
          <option value="10">От 10 рабочих дней</option>
        </select>
      </label>
      <ClientFilter value={filters.client_ids} onChange={(client_ids) => change({ client_ids })} />
    </>
  );
  const proposalFilters = (
    <div className="filter-bar requests-filter-bar">
      <span className="filter-label">Последнее КП выпущено</span>
      <label>
        с
        <input
          type="date"
          aria-label="Последнее КП: с даты"
          value={filters.proposal_from}
          max={filters.proposal_to || undefined}
          onChange={(e) => change({ proposal_from: e.target.value, quote_wait_min_days: '' })}
        />
      </label>
      <label>
        по
        <input
          type="date"
          aria-label="Последнее КП: по дату"
          value={filters.proposal_to}
          min={filters.proposal_from || undefined}
          onChange={(e) => change({ proposal_to: e.target.value, quote_wait_min_days: '' })}
        />
      </label>
      <button
        type="button"
        className="chip-button"
        onClick={() =>
          change({
            proposal_from: localDay(),
            proposal_to: localDay(),
            quote_wait_min_days: '',
            sort: 'last_proposal_at',
            direction: 'desc',
          })
        }
      >
        Сегодня
      </button>
      <button
        type="button"
        className="chip-button"
        onClick={() =>
          change({
            proposal_from: localDay(-6),
            proposal_to: localDay(),
            quote_wait_min_days: '',
            sort: 'last_proposal_at',
            direction: 'desc',
          })
        }
      >
        7 дней
      </button>
      {(filters.proposal_from || filters.proposal_to) && (
        <button
          type="button"
          className="chip-button"
          onClick={() => change({ proposal_from: '', proposal_to: '' })}
        >
          Любая дата
        </button>
      )}
      <span className="filter-spacer" />
      <Button
        variant="secondary"
        busy={command.busy}
        disabled={!changed && Boolean(saved)}
        onClick={() => void saveFilters()}
      >
        Сохранить фильтры
      </Button>
      {saved && (
        <Button variant="ghost" busy={command.busy} onClick={() => void forgetFilters()}>
          Удалить сохранённые
        </Button>
      )}
    </div>
  );
  if (!canRead)
    return (
      <p className="info-note" role="status">
        Нет доступа к заявкам.
      </p>
    );
  return (
    <>
      <PageHeading
        title="Заявки"
        description="От первого запроса клиента до исполнения каждой позиции."
        actions={
          canWrite && (
            <Button onClick={() => setCreating(true)}>
              <Plus size={17} />
              Новая заявка
            </Button>
          )
        }
      />
      <div className="panel request-list">
        <div className="request-toolbar">
          <div className="search-input">
            <Search size={17} />
            <input
              aria-label="Поиск по заявкам"
              placeholder="Найти заявку, номер или наименование…"
              value={q}
              onChange={(e) => change({ q: e.target.value })}
            />
          </div>
          {mobile ? (
            <Button type="button" variant="secondary" onClick={() => setFiltersOpen(true)}>
              <SlidersHorizontal size={17} /> Фильтры
            </Button>
          ) : (
            filterControls
          )}
          {!mobile && view === 'table' && (
            <ColumnPicker
              columns={selectedColumns}
              options={availableColumns}
              onChange={changeColumns}
              onReset={() => changeColumns(DEFAULT_COLUMNS)}
              status={columnsStatus}
            />
          )}
          {!mobile && (
            <div className="segmented">
              <button
                className={view === 'table' ? 'active' : ''}
                onClick={() => setView('table')}
                aria-label="Таблица"
              >
                <List size={18} />
              </button>
              <button
                className={view === 'board' ? 'active' : ''}
                onClick={() => setView('board')}
                aria-label="Доска этапов"
              >
                <Columns3 size={18} />
              </button>
            </div>
          )}
        </div>
        {!mobile && proposalFilters}
        {mobile && filtersOpen && (
          <Modal title="Фильтры заявок" onClose={() => setFiltersOpen(false)}>
            <div className="form-body mobile-request-filters">
              {filterControls}
              {proposalFilters}
              <Button onClick={() => setFiltersOpen(false)}>Показать заявки</Button>
            </div>
          </Modal>
        )}
        {(notice || (saved && !changed)) && (
          <p className="filter-notice">{notice || 'Список открыт с сохранёнными фильтрами.'}</p>
        )}
        <ErrorBox error={command.error || columnsError} />
        {list.loading || !ready ? (
          <Loading />
        ) : list.error ? (
          <ErrorBox error={list.error} retry={list.refresh} />
        ) : view === 'table' ? (
          <DataTable
            rows={list.data?.items || []}
            onRow={(row) => openRequest(row.id)}
            className="requests-table"
            rowClassName={quoteWaitClass}
            cardsOnMobile
            cardColumns={[
              {
                key: 'number',
                label: 'Заявка',
                render: (row) => <RequestIdentity request={row} showClient />,
              },
              ...REQUEST_COLUMNS.filter((column) =>
                ['commercial_stage', 'owner_name'].includes(column.key),
              ),
              {
                key: 'due_at',
                label: 'Срок',
                render: (row) => (row.due_at ? date(row.due_at) : '—'),
              },
            ]}
            sort={sort}
            direction={direction}
            onSort={(key) =>
              change({
                sort: key,
                direction: sort === key && direction === 'desc' ? 'asc' : 'desc',
              })
            }
            columns={
              mobile
                ? availableColumns
                : selectedColumns
                    .map((key) => availableColumns.find((column) => column.key === key))
                    .filter((column): column is RequestColumn => Boolean(column))
            }
          />
        ) : (
          <div className="kanban">
            {stages
              .filter((s) => !stage || s === stage)
              .map((s) => (
                <section key={s}>
                  <header>
                    <i />
                    <strong>{stageLabels[s]}</strong>
                    <span>
                      {list.data?.items.filter((r) => r.commercial_stage === s).length || 0}
                    </span>
                  </header>
                  {list.data?.items
                    .filter((r) => r.commercial_stage === s)
                    .map((r) => (
                      <Link
                        to={`/requests/${r.id}`}
                        state={{ returnToRequests: true }}
                        onClick={rememberList}
                        className={`kanban-card ${quoteWaitClass(r)}`}
                        key={r.id}
                      >
                        <RequestIdentity request={r} showClient />
                        <footer>
                          <span>{date(r.due_at)}</span>
                          <span className="mini-avatar">{String(r.owner_name || '?')[0]}</span>
                        </footer>
                      </Link>
                    ))}
                  {!list.data?.items.some((r) => r.commercial_stage === s) && (
                    <Empty
                      compact
                      title="Пока пусто"
                      description="Заявки появятся при переходе на этот этап."
                    />
                  )}
                </section>
              ))}
          </div>
        )}
        <Pagination
          page={page}
          total={list.data?.total || 0}
          pageSize={view === 'board' ? 100 : 25}
          onChange={setPage}
        />
      </div>
      {creating && canWrite && (
        <RecordForm
          title="Новая заявка"
          endpoint="/requests"
          fields={requestFields}
          initial={{ client_id: params.get('client_id') || '' }}
          extra={
            params.get('source_call_id')
              ? { source_call_id: params.get('source_call_id') }
              : undefined
          }
          onClose={() => {
            setCreating(false);
            if (params.has('new')) {
              const next = new URLSearchParams(params);
              next.delete('new');
              setParams(next, { replace: true });
            }
          }}
          onSuccess={(row) => openRequest(row.id, true)}
        />
      )}
    </>
  );
}
