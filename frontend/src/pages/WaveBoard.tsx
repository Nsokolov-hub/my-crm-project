import { ArrowUpRight, ChevronDown, ChevronRight, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { SearchSelect } from '../components/SearchSelect';
import { Badge, Empty, ErrorBox, Loading } from '../components/ui';
import { decimal, metric } from '../lib/format';
import { useApi } from '../lib/hooks';
import type { Entity } from '../lib/types';
import { useMobileViewport } from '../lib/useMobileViewport';
import { waveKindLabel } from '../lib/waves';
import '../styles/waves.scss';

type Summary = {
  sales: string;
  sale_net: string;
  logistics: string;
  logistics_per_unit: string | null;
  accepted_quantity: string;
  accepted_sales: string;
  purchase?: string | null;
  offered_quantity: string;
  offered_sales: string;
  offered_purchase?: string | null;
  potential_sales?: string;
  incomplete: boolean;
  profit: string | null;
  profitability_percent: string | null;
  offered_profitability_percent?: string | null;
  /** Planned pieces not ordered yet that share the costs of an assembling wave, as in its proposals. */
  planned_rest_quantity?: string | null;
  /** Profitability of the accepted positions if the wave shipped with them alone. */
  accepted_only_profitability_percent?: string | null;
};
export type BoardWave = Entity & {
  number: string;
  kind: 'plan' | 'work';
  status: string;
  route: string;
  supplier_name: string | null;
  plan_number: string | null;
  planned_quantity: string | null;
  requests: number;
  hidden_requests: number;
  requests_without_proposal: number;
  proposals: number;
  /** Real pieces: positions accepted by clients. */
  quantity: string | null;
  /** Pieces of proposals not accepted yet, shown apart from the sales. */
  offered_quantity?: string;
  summary: Summary | null;
  close_date: string;
  departure_date: string;
  arrival_date: string;
  close_week: number;
  departure_week: number;
  arrival_week: number;
};
type Board = { items: BoardWave[]; basis: string; amounts: boolean; profitability: boolean };
type Lane = 'plan' | 'work';
type DateKey = 'arrival' | 'departure' | 'close';
type Column = { type: 'month'; index: number } | { type: 'gap'; from: number; to: number };

const MONTHS = [
  'Январь',
  'Февраль',
  'Март',
  'Апрель',
  'Май',
  'Июнь',
  'Июль',
  'Август',
  'Сентябрь',
  'Октябрь',
  'Ноябрь',
  'Декабрь',
];
const OF_MONTHS = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря',
];
const LANES: { kind: Lane; title: string; note: string }[] = [
  { kind: 'plan', title: 'Плановые', note: 'План поставщика и КП по заявкам' },
  { kind: 'work', title: 'Рабочие', note: 'Подтверждённые заказы' },
];
const DATES: Record<DateKey, { option: string; title: string }> = {
  arrival: { option: 'Прибытию', title: 'Прибытие' },
  departure: { option: 'Отправке', title: 'Отправка' },
  close: { option: 'Приёму заказов', title: 'Приём до' },
};

/** Months since the start of the era, so that neighbouring months differ by one. */
function monthOf(day: string): number {
  const [year, month] = day.split('-').map(Number);
  return year * 12 + month - 1;
}
function monthName(index: number): string {
  return `${MONTHS[index % 12]} ${Math.floor(index / 12)}`;
}
function isoWeek(day: Date): number {
  const thursday = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()));
  thursday.setUTCDate(thursday.getUTCDate() + 3 - ((thursday.getUTCDay() + 6) % 7));
  const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  return 1 + Math.round((thursday.getTime() - firstThursday.getTime()) / 604800000);
}
function monthWeeks(index: number): string {
  const year = Math.floor(index / 12);
  const month = index % 12;
  const first = isoWeek(new Date(Date.UTC(year, month, 1)));
  const last = isoWeek(new Date(Date.UTC(year, month + 1, 0)));
  return first < last ? `нед. ${first}–${last}` : `нед. ${first}, ${last}`;
}
function gapName(column: { from: number; to: number }): string {
  return column.from === column.to
    ? `${monthName(column.from)}: волн нет`
    : `${monthName(column.from)} — ${monthName(column.to)}: волн нет`;
}
function dateOf(wave: BoardWave, by: DateKey): string {
  return by === 'arrival'
    ? wave.arrival_date
    : by === 'departure'
      ? wave.departure_date
      : wave.close_date;
}
function weekOf(wave: BoardWave, by: DateKey): number {
  return by === 'arrival'
    ? wave.arrival_week
    : by === 'departure'
      ? wave.departure_week
      : wave.close_week;
}
function dayName(day: string): string {
  const [, month, date] = day.split('-').map(Number);
  return `${date} ${OF_MONTHS[month - 1]}`;
}
/** Large amounts in millions, the rest in whole rubles: a card is read at a glance. */
export function rubles(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '—';
  if (Math.abs(amount) >= 1_000_000)
    return `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(amount / 1_000_000)} млн ₽`;
  return `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(amount)} ₽`;
}
function percent(value: string | null | undefined): string {
  return value === null || value === undefined ? '—' : `${metric(value)} %`;
}
function requestsNote(wave: BoardWave): string {
  if (!wave.requests && !wave.hidden_requests) return 'Заявок нет';
  const parts = [`Заявок: ${wave.requests + wave.hidden_requests}`];
  if (wave.requests_without_proposal) parts.push(`без КП: ${wave.requests_without_proposal}`);
  if (wave.hidden_requests) parts.push(`недоступно вам: ${wave.hidden_requests}`);
  return parts.join(' · ');
}

function WaveCard({
  wave,
  by,
  detailed,
  compact = false,
  board,
  onOpen,
}: {
  wave: BoardWave;
  by: DateKey;
  detailed: boolean;
  compact?: boolean;
  board: Board;
  onOpen: (id: string) => void;
}) {
  const summary = wave.summary;
  const loss =
    summary?.profit !== null && summary?.profit !== undefined && Number(summary.profit) < 0;
  const alone = summary?.accepted_only_profitability_percent;
  // A wave without requests has nothing to sum up yet: only its plan is worth showing.
  const empty = !wave.requests && !wave.hidden_requests;
  if (compact) {
    return (
      <article className={`wave-card compact ${wave.kind}`} onClick={() => onOpen(wave.id)}>
        <header>
          <div className="wave-card-compact-top">
            <button type="button" className="wave-card-title">
              {wave.supplier_name || 'Поставщик не указан'}
            </button>
            {wave.kind === 'work' && <Badge value={wave.status} />}
          </div>
          <span className="wave-card-number">
            {wave.number} · {DATES[by].title}: {dayName(dateOf(wave, by))} (нед. {weekOf(wave, by)})
          </span>
        </header>
        <div className="wave-card-compact-metrics">
          {!empty && board.amounts && summary && <strong>{rubles(summary.sales)}</strong>}
          {!empty && Number(wave.offered_quantity || 0) > 0 && summary && (
            <span>КП: {rubles(summary.offered_sales)}</span>
          )}
          {!empty && board.profitability && summary?.profitability_percent != null && (
            <span className={loss ? 'loss-text' : ''}>
              {percent(summary.profitability_percent)}
            </span>
          )}
          <span>{requestsNote(wave)}</span>
        </div>
      </article>
    );
  }
  return (
    // The title button takes the keyboard; a click anywhere on the card opens the wave as well.
    <article className={`wave-card ${wave.kind}`} onClick={() => onOpen(wave.id)}>
      <header>
        <button type="button" className="wave-card-title">
          {wave.supplier_name || 'Поставщик не указан'}
        </button>
        <span className="wave-card-number">{wave.number}</span>
        <span className="wave-card-date">
          {DATES[by].title}: {dayName(dateOf(wave, by))} · нед. {weekOf(wave, by)}
        </span>
        {wave.kind === 'work' && <Badge value={wave.status} />}
      </header>
      <dl>
        {empty && wave.planned_quantity && (
          <div>
            <dt>План, шт.</dt>
            <dd>{decimal(wave.planned_quantity)}</dd>
          </div>
        )}
        {!empty && board.amounts && (
          <div className="wave-card-sales">
            <dt>Продажи</dt>
            <dd>{summary ? rubles(summary.sales) : '—'}</dd>
          </div>
        )}
        {!empty && board.amounts && (
          <div>
            <dt>Закупка</dt>
            <dd>{rubles(summary?.purchase)}</dd>
          </div>
        )}
        {/* Business remark of 19 October 2026: proposals not accepted yet are not sales. */}
        {!empty && Number(wave.offered_quantity || 0) > 0 && (
          <div className="wave-card-offered">
            <dt>В КП, не приняты</dt>
            <dd>
              {summary ? rubles(summary.offered_sales) : '—'}
              <small> · {decimal(wave.offered_quantity)} шт.</small>
            </dd>
          </div>
        )}
        {!empty && board.amounts && Number(wave.offered_quantity || 0) > 0 && (
          <div className="wave-card-offered">
            <dt>Закупка по КП</dt>
            <dd>{rubles(summary?.offered_purchase)}</dd>
          </div>
        )}
        {!empty && board.profitability && (
          <div className={loss ? 'loss' : undefined}>
            <dt>Рентабельность</dt>
            <dd>{summary ? percent(summary.profitability_percent) : '—'}</dd>
          </div>
        )}
        {/* Business remark of 19 October 2026: the result counts the planned rest, as the proposals did. */}
        {!empty && board.profitability && alone !== null && alone !== undefined && (
          <div className={`wave-card-offered${Number(alone) < 0 ? ' loss' : ''}`}>
            <dt>Если отправить только принятые</dt>
            <dd>{percent(alone)}</dd>
          </div>
        )}
        {!empty && (
          <div>
            <dt>Штук</dt>
            <dd>
              {wave.quantity === null ? '—' : decimal(wave.quantity)}
              {wave.planned_quantity && <small> из плана {decimal(wave.planned_quantity)}</small>}
              {summary?.planned_rest_quantity && (
                <small> + {decimal(summary.planned_rest_quantity)} по плану</small>
              )}
            </dd>
          </div>
        )}
        {!empty && board.amounts && (
          <div>
            <dt>Логистика на шт.</dt>
            <dd>{summary ? rubles(summary.logistics_per_unit) : '—'}</dd>
          </div>
        )}
        {detailed && !empty && summary && (
          <>
            {summary.offered_profitability_percent !== null &&
              summary.offered_profitability_percent !== undefined && (
                <div>
                  <dt>Рентабельность КП</dt>
                  <dd>{percent(summary.offered_profitability_percent)}</dd>
                </div>
              )}
            {summary.profit !== null && (
              <div>
                <dt>Прибыль</dt>
                <dd>{rubles(summary.profit)}</dd>
              </div>
            )}
            <div>
              <dt>Логистика всего</dt>
              <dd>{rubles(summary.logistics)}</dd>
            </div>
          </>
        )}
        {detailed && (
          <>
            <div>
              <dt>Маршрут</dt>
              <dd>{wave.route || '—'}</dd>
            </div>
            <div>
              <dt>Сроки</dt>
              <dd>
                приём до нед. {wave.close_week} · отправка нед. {wave.departure_week} · прибытие
                нед. {wave.arrival_week}
              </dd>
            </div>
            {wave.plan_number && (
              <div>
                <dt>Плановая</dt>
                <dd>{wave.plan_number}</dd>
              </div>
            )}
          </>
        )}
      </dl>
      <footer>
        {requestsNote(wave)}
        {board.amounts && !summary && wave.requests + wave.hidden_requests > 0 && (
          <span className="wave-card-warning">
            Суммы скрыты: в волне есть заявки, к которым у вас нет доступа.
          </span>
        )}
        {summary?.incomplete && (
          <span className="wave-card-warning">Часть позиций без расчёта в рублях.</span>
        )}
      </footer>
    </article>
  );
}

function compareWaves(left: BoardWave, right: BoardWave, by: DateKey) {
  return (
    dateOf(left, by).localeCompare(dateOf(right, by)) ||
    left.number.localeCompare(right.number, 'ru')
  );
}

function MobileWaveList({
  waves,
  by,
  onOpen,
}: {
  waves: BoardWave[];
  by: DateKey;
  onOpen: (id: string) => void;
}) {
  return (
    <ul className="wave-list">
      {[...waves]
        .sort((left, right) => compareWaves(left, right, by))
        .map((wave) => {
          const day = dateOf(wave, by);
          return (
            <li key={wave.id}>
              <button type="button" className="wave-list-entry" onClick={() => onOpen(wave.id)}>
                <span className="wave-list-info">
                  <strong>{wave.number}</strong>
                  {wave.supplier_name && <span>{wave.supplier_name}</span>}
                  <span>
                    {DATES[by].title}: {dayName(day)} {day.slice(0, 4)}
                  </span>
                  <span className="wave-list-labels">
                    <Badge
                      value={waveKindLabel(wave)}
                      tone={wave.kind === 'plan' ? 'gray' : 'purple'}
                    />
                    <Badge value={wave.status} />
                  </span>
                </span>
                <ArrowUpRight size={18} aria-hidden="true" />
              </button>
            </li>
          );
        })}
    </ul>
  );
}

const BOARD_LAYOUT_KEY = 'waves:board-layout';
type BoardLayout = 'months' | 'suppliers';

function savedBoardLayout(): BoardLayout {
  try {
    return localStorage.getItem(BOARD_LAYOUT_KEY) === 'suppliers' ? 'suppliers' : 'months';
  } catch {
    return 'months';
  }
}

function SupplierGroupedWaves({
  board,
  waves,
  by,
  compact,
  onOpen,
}: {
  board: Board;
  waves: BoardWave[];
  by: DateKey;
  compact: boolean;
  onOpen: (id: string) => void;
}) {
  const groups = useMemo(() => {
    const bySupplier = new Map<string, BoardWave[]>();
    for (const wave of waves) {
      const key = wave.supplier_name || 'Поставщик не указан';
      const current = bySupplier.get(key) || [];
      current.push(wave);
      bySupplier.set(key, current);
    }
    return [...bySupplier.entries()]
      .map(([supplierName, items]) => {
        const sorted = [...items].sort((a, b) => compareWaves(a, b, by));
        const workCount = sorted.filter((w) => w.kind === 'work').length;
        const planCount = sorted.filter((w) => w.kind === 'plan').length;
        const requestsCount = sorted.reduce((s, w) => s + w.requests + w.hidden_requests, 0);
        const sales = sorted.every((w) => w.summary || (!w.requests && !w.hidden_requests))
          ? sorted.reduce((s, w) => s + Number(w.summary?.sales || 0), 0)
          : null;
        const offered = sorted.reduce((s, w) => s + Number(w.summary?.offered_sales || 0), 0);
        const nearest = sorted[0] ? dateOf(sorted[0], by) : '';
        return {
          supplierName,
          items: sorted,
          workCount,
          planCount,
          requestsCount,
          sales,
          offered,
          nearest,
        };
      })
      .sort(
        (a, b) =>
          Number(b.workCount > 0) - Number(a.workCount > 0) ||
          Number(b.requestsCount > 0) - Number(a.requestsCount > 0) ||
          a.supplierName.localeCompare(b.supplierName, 'ru'),
      );
  }, [waves, by]);

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const isOpen = (name: string, hasWork: boolean) =>
    Object.prototype.hasOwnProperty.call(expanded, name) ? expanded[name] : hasWork;

  function setAll(open: boolean) {
    setExpanded(Object.fromEntries(groups.map((g) => [g.supplierName, open])));
  }

  return (
    <div className="wave-supplier-groups">
      <div className="wave-supplier-groups-bar">
        <span className="muted">
          Поставщиков: <strong>{groups.length}</strong> · Волн: <strong>{waves.length}</strong>
        </span>
        <div className="inline-actions compact">
          <button type="button" className="chip-button" onClick={() => setAll(true)}>
            Развернуть все
          </button>
          <button type="button" className="chip-button" onClick={() => setAll(false)}>
            Свернуть все
          </button>
        </div>
      </div>
      {groups.map((group) => {
        const open = isOpen(group.supplierName, group.workCount > 0 || group.requestsCount > 0);
        return (
          <section key={group.supplierName} className="wave-supplier-group">
            <button
              type="button"
              className="wave-supplier-group-header"
              aria-expanded={open}
              onClick={() =>
                setExpanded((current) => ({ ...current, [group.supplierName]: !open }))
              }
            >
              <span className="wave-supplier-group-title">
                {open ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
                <strong>{group.supplierName}</strong>
                {group.workCount > 0 && (
                  <Badge value={`Рабочих: ${group.workCount}`} tone="purple" />
                )}
                {group.planCount > 0 && (
                  <Badge value={`Плановых: ${group.planCount}`} tone="gray" />
                )}
              </span>
              <span className="wave-supplier-group-stats">
                {group.nearest && (
                  <span>
                    {DATES[by].title}: {dayName(group.nearest)}
                  </span>
                )}
                <span>Заявок: {group.requestsCount}</span>
                {board.amounts && group.sales !== null && group.sales > 0 && (
                  <strong>Продажи: {rubles(String(group.sales))}</strong>
                )}
                {board.amounts && group.offered > 0 && (
                  <span>В КП: {rubles(String(group.offered))}</span>
                )}
              </span>
            </button>
            {open && (
              <div className="wave-supplier-group-cards">
                {group.items.map((wave) => (
                  <WaveCard
                    key={wave.id}
                    wave={wave}
                    by={by}
                    detailed={false}
                    compact={compact}
                    board={board}
                    onOpen={onOpen}
                  />
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

export function WaveBoard({
  refreshKey,
  onOpen,
  canCreate = false,
}: {
  refreshKey?: number;
  onOpen: (id: string) => void;
  canCreate?: boolean;
}) {
  const mobile = useMobileViewport();
  const [lanes, setLanes] = useState<'both' | Lane>('both');
  const [by, setBy] = useState<DateKey>('arrival');
  const [layout, setLayout] = useState<BoardLayout>(savedBoardLayout);
  const [q, setQ] = useState('');
  const [supplier, setSupplier] = useState('');
  const [onlyWithRequests, setOnlyWithRequests] = useState(false);
  const [compact, setCompact] = useState(false);
  const board = useApi<Board>(`/waves/board?ui_revision=${refreshKey || 0}`);
  const allItems = useMemo(() => board.data?.items || [], [board.data]);
  const supplierOptions = useMemo(
    () =>
      [...new Set(allItems.map((w) => w.supplier_name || '').filter(Boolean))].sort((a, b) =>
        a.localeCompare(b, 'ru'),
      ),
    [allItems],
  );
  if (board.loading && !board.data) return <Loading />;
  if (board.error) return <ErrorBox error={board.error} retry={board.refresh} />;
  const data = board.data;
  if (!data) return null;
  const shown = LANES.filter((lane) => lanes === 'both' || lane.kind === lanes);
  const needle = q.trim().toLocaleLowerCase('ru');
  const waves = data.items.filter((wave) => {
    if (lanes !== 'both' && wave.kind !== lanes) return false;
    if (supplier && (wave.supplier_name || '') !== supplier) return false;
    if (
      onlyWithRequests &&
      !wave.requests &&
      !wave.hidden_requests &&
      Number(wave.quantity || 0) <= 0 &&
      Number(wave.offered_quantity || 0) <= 0
    )
      return false;
    if (
      needle &&
      ![wave.number, wave.supplier_name, wave.route, wave.plan_number].some((val) =>
        String(val || '')
          .toLocaleLowerCase('ru')
          .includes(needle),
      )
    )
      return false;
    return true;
  });
  const hasFilters = Boolean(q.trim() || supplier || onlyWithRequests);
  function chooseLayout(next: BoardLayout) {
    setLayout(next);
    try {
      localStorage.setItem(BOARD_LAYOUT_KEY, next);
    } catch {
      /* optional persistence */
    }
  }
  return (
    <section
      className={mobile ? 'wave-mobile-panel' : 'wave-board'}
      aria-label={mobile ? 'Список волн' : 'Доска волн'}
    >
      <div className="wave-board-toolbar">
        <div className="wave-board-lanes" role="group" aria-label={mobile ? 'Вид волны' : 'Ленты'}>
          {(
            [
              ['both', mobile ? 'Все' : 'Обе ленты'],
              ['plan', mobile ? 'Плановые' : 'Плановые подробно'],
              ['work', mobile ? 'Рабочие' : 'Рабочие подробно'],
            ] as const
          ).map(([value, title]) => (
            <button
              key={value}
              type="button"
              className={lanes === value ? 'active' : ''}
              aria-pressed={lanes === value}
              onClick={() => setLanes(value)}
            >
              {title}
            </button>
          ))}
        </div>
        <div className="wave-board-lanes" role="group" aria-label="Группировка доски">
          <button
            type="button"
            className={layout === 'months' ? 'active' : ''}
            aria-pressed={layout === 'months'}
            onClick={() => chooseLayout('months')}
          >
            {mobile ? 'Список' : 'По месяцам'}
          </button>
          <button
            type="button"
            className={layout === 'suppliers' ? 'active' : ''}
            aria-pressed={layout === 'suppliers'}
            onClick={() => chooseLayout('suppliers')}
          >
            По поставщикам
          </button>
        </div>
        <label>
          {mobile ? 'Сортировать по' : 'Расставить по'}{' '}
          <select value={by} onChange={(event) => setBy(event.target.value as DateKey)}>
            {(Object.keys(DATES) as DateKey[]).map((key) => (
              <option key={key} value={key}>
                {DATES[key].option}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="wave-board-filters">
        <div className="search-input">
          <Search size={16} />
          <input
            aria-label="Поиск по доске волн"
            placeholder="Поставщик, волна, маршрут…"
            value={q}
            onChange={(event) => setQ(event.target.value)}
          />
        </div>
        <SearchSelect
          label="Фильтр доски: поставщик"
          allLabel="Все поставщики"
          value={supplier}
          options={supplierOptions}
          onChange={setSupplier}
        />
        <button
          type="button"
          className={`chip-button ${onlyWithRequests ? 'active' : ''}`}
          aria-pressed={onlyWithRequests}
          onClick={() => setOnlyWithRequests((current) => !current)}
        >
          Только с заявками
        </button>
        {!mobile && (
          <button
            type="button"
            className={`chip-button ${compact ? 'active' : ''}`}
            aria-pressed={compact}
            onClick={() => setCompact((current) => !current)}
          >
            Компактно
          </button>
        )}
        {hasFilters && (
          <button
            type="button"
            className="chip-button"
            onClick={() => {
              setQ('');
              setSupplier('');
              setOnlyWithRequests(false);
            }}
          >
            Сбросить ({waves.length} из {data.items.length})
          </button>
        )}
      </div>
      {!mobile && <p className="wave-board-basis">{data.basis}</p>}
      {!waves.length ? (
        <Empty
          title={
            hasFilters
              ? 'Под выбранные фильтры волн нет'
              : lanes === 'both'
                ? 'Действующих волн нет'
                : 'Волн этого вида нет'
          }
          description={
            hasFilters
              ? 'Сбросьте поиск или выберите другого поставщика.'
              : lanes !== 'both'
                ? 'Выберите другой вид волн.'
                : canCreate
                  ? 'Создайте волну кнопкой «Новая волна».'
                  : ''
          }
        />
      ) : layout === 'suppliers' ? (
        <SupplierGroupedWaves
          board={data}
          waves={waves}
          by={by}
          compact={compact}
          onOpen={onOpen}
        />
      ) : mobile ? (
        <MobileWaveList waves={waves} by={by} onOpen={onOpen} />
      ) : (
        <WaveTimeline
          board={data}
          waves={waves}
          shown={shown}
          by={by}
          compact={compact}
          onOpen={onOpen}
        />
      )}
    </section>
  );
}

function WaveTimeline({
  board,
  waves,
  shown,
  by,
  compact = false,
  onOpen,
}: {
  board: Board;
  waves: BoardWave[];
  shown: typeof LANES;
  by: DateKey;
  compact?: boolean;
  onOpen: (id: string) => void;
}) {
  const months = [...new Set(waves.map((wave) => monthOf(dateOf(wave, by))))].sort((a, b) => a - b);
  const columns: Column[] = [];
  months.forEach((month, index) => {
    if (index && month - months[index - 1] > 1)
      columns.push({ type: 'gap', from: months[index - 1] + 1, to: month - 1 });
    columns.push({ type: 'month', index: month });
  });
  const detailed = shown.length === 1;
  const inMonth = (lane: Lane, month: number) =>
    waves
      .filter((wave) => wave.kind === lane && monthOf(dateOf(wave, by)) === month)
      .sort((left, right) => compareWaves(left, right, by));
  // A busy month gets up to three cards side by side instead of a long column.
  const spans = new Map(
    months.map((month) => {
      const most = Math.max(...shown.map((lane) => inMonth(lane.kind, month).length));
      return [month, Math.min(3, Math.max(1, Math.ceil(most / 2)))];
    }),
  );
  const template = [
    'minmax(112px, 136px)',
    ...columns.map((column) => {
      if (column.type === 'gap') return '44px';
      const span = spans.get(column.index) || 1;
      return `minmax(${span * (detailed ? 340 : 270)}px, ${span}fr)`;
    }),
  ].join(' ');
  const now = monthOf(new Date().toISOString().slice(0, 10));
  return (
    <div className="wave-board-scroll">
      <div className="wave-board-grid" style={{ gridTemplateColumns: template }}>
        <div className="wave-board-corner" />
        {columns.map((column) =>
          column.type === 'month' ? (
            <div
              key={`month-${column.index}`}
              className={`wave-board-month ${column.index === now ? 'current' : ''}`}
            >
              <strong>{monthName(column.index)}</strong>
              <span>
                {monthWeeks(column.index)}
                {column.index === now && ' · сейчас'}
              </span>
            </div>
          ) : (
            <div
              key={`gap-${column.from}`}
              className="wave-board-gap"
              title={gapName(column)}
              aria-label={gapName(column)}
            >
              ···
            </div>
          ),
        )}
        {shown.map((lane) => {
          const laneWaves = waves.filter((wave) => wave.kind === lane.kind);
          const sales = laneWaves.every((wave) => wave.summary)
            ? laneWaves.reduce((sum, wave) => sum + Number(wave.summary?.sales || 0), 0)
            : null;
          return [
            <div key={`lane-${lane.kind}`} className={`wave-board-lane ${lane.kind}`}>
              <strong>{lane.title}</strong>
              <span>{laneWaves.length ? `Волн: ${laneWaves.length}` : 'Волн нет'}</span>
              {board.amounts && sales !== null && laneWaves.length > 0 && (
                <span>
                  Продажи
                  <b>{rubles(String(sales))}</b>
                </span>
              )}
              <small>{lane.note}</small>
            </div>,
            ...columns.map((column) =>
              column.type === 'month' ? (
                <div
                  key={`${lane.kind}-${column.index}`}
                  className={`wave-board-cell ${column.index === now ? 'current' : ''}`}
                  style={{
                    gridTemplateColumns: `repeat(${spans.get(column.index) || 1}, minmax(0, 1fr))`,
                  }}
                >
                  {inMonth(lane.kind, column.index).map((wave) => (
                    <WaveCard
                      key={wave.id}
                      wave={wave}
                      by={by}
                      detailed={detailed}
                      compact={compact}
                      board={board}
                      onOpen={onOpen}
                    />
                  ))}
                </div>
              ) : (
                <div key={`${lane.kind}-gap-${column.from}`} className="wave-board-gap-cell" />
              ),
            ),
          ];
        })}
      </div>
    </div>
  );
}
