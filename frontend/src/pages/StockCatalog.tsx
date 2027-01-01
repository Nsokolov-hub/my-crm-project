import { CircleHelp, Download, ExternalLink, RefreshCw, Search } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../app/Auth';
import { Badge, Button, DataTable, Empty, ErrorBox, Loading, Modal } from '../components/ui';
import { api, download } from '../lib/api';
import { date } from '../lib/format';
import { useApi, useDebounced } from '../lib/hooks';
import { queryClient } from '../lib/queryClient';
import { createRequestKey } from '../lib/requestKey';
import type { Column, Entity } from '../lib/types';
import { useMobileViewport } from '../lib/useMobileViewport';
import '../styles/stock-catalog.scss';
import { StockSourceManagement } from './StockSourceManagement';

type Offer = {
  source: string;
  source_name: string;
  offer_id: string;
  catalog_number?: string | null;
  pack?: string | null;
  quantity?: number | string | null;
  last_quantity?: number | null;
  last_quantity_at?: string | null;
  price_amount?: string | number | null;
  price_currency?: string | null;
  price_label?: string | null;
  price_at?: string | null;
  seen_at?: string | null;
  valid_until?: string | null;
  url?: string | null;
  match: string;
};
type StockRow = Entity & {
  name: string;
  article?: string | null;
  cas?: string | null;
  manufacturer?: string | null;
  purity?: string | null;
  packaging: string;
  availability: string;
  checked_at?: string | null;
  product_url?: string | null;
  origin?: string | null;
  offers: Offer[];
  fresh?: boolean;
  reason?: string | null;
};
type Source = {
  id: string;
  name: string;
  status: string;
  reason: string;
  stock_mode?: 'active' | 'review_only' | 'catalog_only' | 'paused' | 'disabled';
  stock_enabled?: boolean;
  url?: string;
  integration?: string;
  feed_enabled?: boolean;
  schedule?: {
    manual_required?: boolean;
    retry_at?: string;
    reason?: string;
    next_discovery_at?: string;
    next_refresh_at?: string;
  };
  last_check?: {
    checked_at?: string | null;
    stock_data_as_of?: string | null;
    last_seen_at?: string;
    running?: boolean;
    started_at?: string;
    pending_pages?: number;
    stored_offers?: number;
    fresh_offers?: number;
    exact_packagings?: number;
    pending_review?: number;
    error?: string;
    errors?: number;
    refused?: string | null;
    incomplete?: string | null;
    complete?: boolean;
    offers?: number;
    matched?: number;
    refresh?: {
      running?: boolean;
      started_at?: string | null;
      checked_at?: string | null;
      pending_pages?: number;
      pages?: number;
      offers?: number;
      withdrawn?: number;
      broken_links?: number;
      deferred_pages?: number;
      resumed_pages?: number;
      errors?: number;
      refused?: string | null;
      incomplete?: string | null;
      complete?: boolean;
      interval_hours?: number;
      fresh_hours?: number;
      scope?: string;
    };
  } | null;
};
type StockPage = {
  as_of: string;
  items: StockRow[];
  next_cursor?: string | null;
  has_more: boolean;
  total?: number;
  sources: Source[];
  can_review: boolean;
};
type StockMode = 'catalog' | 'review' | 'recheck';
type Selection = { all: boolean; ids: Set<string> };
type ImportScope = {
  mode: StockMode;
  q: string;
  source: string;
  brand: string;
  as_of: string;
  selection: 'selected' | 'all';
  ids: string[];
  excluded_ids: string[];
};
type ImportResult = {
  selected: number;
  eligible: number;
  skipped: number;
  created: number;
  existing: number;
  queued: number;
  issues: { id: string; article?: string; reason: string }[];
  preview_token?: string;
  batch_id?: string;
};
type ImportDialog = {
  scope: ImportScope;
  key: string;
  preview?: ImportResult;
  result?: ImportResult;
  error?: unknown;
};

const EMPTY_SELECTION: Selection = { all: false, ids: new Set<string>() };

const SOURCE_STATUS: Record<string, string> = {
  active: 'Подключён',
  supported: 'Подключён',
  enabled: 'Подключён',
  configured: 'Настроен',
  needs_verification: 'Требует проверки',
  refused: 'Доступ ограничен',
  unsupported: 'Не подключён',
  review_only: 'Проверка менеджером',
  catalog_only: 'Только ассортимент',
  paused: 'Приостановлен',
  disabled: 'Отключён',
  temporarily_unavailable: 'Временно недоступен',
};

const SUPPLIER_UPDATE_REQUIRED = 'Нужно обновить данные позиции у поставщика перед публикацией';

const SOURCE_REASON: Record<string, string> = {
  no_stock_evidence: 'Нет подтверждения наличия на открытых страницах',
  no_verified_public_stock_evidence: 'Нет подтверждения наличия на открытых страницах',
  manufacturer_and_article_require_manager_review:
    'Производитель и артикул требуют проверки менеджером',
  robots: 'Автоматическая проверка запрещена источником',
  robots_disallow: 'Автоматическая проверка запрещена источником',
  robots_unavailable: 'Не удалось проверить правила доступа источника',
  captcha: 'Источник запросил проверку CAPTCHA',
  detail_http_404: 'Поставщик убрал карточку. Ссылка скрыта',
  detail_http_410: 'Поставщик убрал карточку. Ссылка скрыта',
  stock_marker_changed: 'Для части фасовок поставщик не указал однозначный остаток',
  invalid_supplier_row: 'Часть строк поставщика не прошла проверку',
  empty_warehouse_page: 'Пустая страница склада. Предыдущие данные сохранены',
  no_positive_stock_evidence: 'Источник не подтвердил наличие товаров',
  redirect_requires_review: 'Адрес страницы изменился. Требуется проверка менеджера',
  origin_not_allowed: 'Источник ведёт на неподтверждённый адрес',
  path_not_allowed: 'Источник ведёт на неподтверждённую страницу',
  missing_manufacturer_article: 'Не указан производитель или артикул',
  manufacturer_brand_missing: 'Не указан производитель',
  manufacturer_identity_missing: 'Не удалось подтвердить производителя',
  requested_category_empty_using_public_navigation:
    'Выбранный раздел пуст. Проверяется открытый каталог',
};

function sourceReason(value: string) {
  if (SOURCE_REASON[value]) return SOURCE_REASON[value];
  if (/^(401|403|429|451)$/.test(value)) return `Источник ограничил доступ (HTTP ${value})`;
  if (/^[a-z][a-z_]+_(changed|missing|invalid)$/.test(value))
    return 'Структура страницы изменилась. Требуется проверка';
  return value;
}

function SourceCheck({ source }: { source: Source }) {
  const check = source.last_check;
  const refresh = check?.refresh;
  const reason = sourceReason(source.reason);
  const active = source.stock_enabled !== false;
  return (
    <li>
      <strong>{source.name}</strong>
      <span>{SOURCE_STATUS[source.stock_mode || source.status] || 'Статус уточняется'}</span>
      {reason && <span>{reason}</span>}
      {source.integration && (
        <span>{source.integration === 'pdf' ? 'Публичный PDF' : 'Публичный веб-источник'}</span>
      )}
      {source.feed_enabled && <span>Разрешён импорт авторизованных выгрузок</span>}
      {safeUrl(source.url) && (
        <a href={safeUrl(source.url)} target="_blank" rel="noreferrer">
          Открыть источник
        </a>
      )}
      {source.schedule?.manual_required && (
        <span className="stock-source-warning">Требуется ручная проверка доступа</span>
      )}
      {source.schedule?.retry_at && (
        <span>Повтор после {date(source.schedule.retry_at, true)}</span>
      )}
      {source.schedule?.next_discovery_at && (
        <span>Следующий обход: {date(source.schedule.next_discovery_at, true)}</span>
      )}
      {active && check?.refused && (
        <span className="stock-source-warning">
          Доступ ограничен: {sourceReason(check.refused)}
        </span>
      )}
      {active && check?.incomplete && (
        <span className="stock-source-warning">
          Проверка не завершена: {sourceReason(check.incomplete)}
        </span>
      )}
      {active && Boolean(check?.errors) && (
        <span className="stock-source-warning">Ошибок: {check!.errors}</span>
      )}
      {active && check?.error && (
        <span className="stock-source-warning">{sourceReason(check.error)}</span>
      )}
      {active && check?.running && (
        <span>Идёт обход источников. В очереди страниц: {check.pending_pages ?? 0}</span>
      )}
      {active &&
        check?.complete === false &&
        !check.running &&
        !check.refused &&
        !check.incomplete &&
        !check.errors && <span className="stock-source-warning">Проверка не завершена</span>}
      {active && check?.complete === true && <span>Проверка завершена</span>}
      {active && check?.offers !== undefined && (
        <span>
          Предложений: {check.offers}
          {check.matched !== undefined ? `. Сопоставлено: ${check.matched}` : ''}
        </span>
      )}
      {active && check?.stored_offers !== undefined && (
        <span>
          Сохранено предложений: {check.stored_offers}
          {check.fresh_offers !== undefined ? `. Свежих: ${check.fresh_offers}` : ''}
          {check.exact_packagings !== undefined
            ? `. Точных фасовок: ${check.exact_packagings}`
            : ''}
          {check.pending_review !== undefined ? `. На проверке: ${check.pending_review}` : ''}
        </span>
      )}
      {check?.last_seen_at && (
        <span>Последнее предложение получено {date(check.last_seen_at, true)}</span>
      )}
      {Boolean(refresh?.broken_links) && (
        <span className="stock-source-warning">
          Скрыто недоступных ссылок: {refresh?.broken_links}
        </span>
      )}
      {check?.stock_data_as_of && (
        <span>Дата данных поставщика: {date(check.stock_data_as_of, true)}</span>
      )}
      {active && refresh && (
        <>
          <span>
            Перепроверка известного наличия — каждые {refresh.interval_hours ?? 2} ч. Подтверждение
            действует не более {refresh.fresh_hours ?? 6} ч.
          </span>
          <span>
            {refresh.running
              ? `Идёт перепроверка остатков. В очереди страниц: ${refresh.pending_pages ?? 0}`
              : refresh.checked_at
                ? `Последняя перепроверка остатков: ${date(refresh.checked_at, true)}`
                : 'Перепроверка остатков запланирована'}
          </span>
          {refresh.pages !== undefined && (
            <span>
              Перепроверено страниц: {refresh.pages}. Подтверждено предложений:{' '}
              {refresh.offers ?? 0}. Снято подтверждений: {refresh.withdrawn ?? 0}
            </span>
          )}
          {Boolean(refresh.deferred_pages) && (
            <span>На следующую плановую проверку отложено страниц: {refresh.deferred_pages}</span>
          )}
          {Boolean(refresh.resumed_pages) && (
            <span>Возвращено в очередь после восстановления доступа: {refresh.resumed_pages}</span>
          )}
          {(refresh.refused ||
            refresh.incomplete ||
            refresh.errors ||
            (refresh.complete === false && !refresh.running)) && (
            <span className="stock-source-warning">
              Перепроверка остатков ограничена
              {refresh.refused
                ? `: ${sourceReason(refresh.refused)}`
                : refresh.incomplete
                  ? `: ${sourceReason(refresh.incomplete)}`
                  : refresh.errors
                    ? `. Ошибок: ${refresh.errors}`
                    : ''}
            </span>
          )}
        </>
      )}
      <small>
        {active && check?.running && check.started_at
          ? `Текущий обход начат: ${date(check.started_at, true)}`
          : check?.checked_at
            ? `${active ? 'Последняя проверка' : 'Предыдущая проверка'}: ${date(check.checked_at, true)}`
            : 'Проверка ещё не выполнялась'}
      </small>
    </li>
  );
}

const SUPPLIER_CATALOGS: Record<string, string> = {
  chimmed: 'https://chimmed-new.ru/products/storage',
  diam: 'https://www.dia-m.ru/catalog/reactive/',
  labteh: 'https://labteh.com/catalog/khimicheskie-reaktivy/',
  vilax: 'https://vilax.ru/catalog/',
};

function safeUrl(value?: string | null) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !/[\s\\]/.test(value)
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function Evidence({ row, asOf }: { row: StockRow; asOf: string }) {
  const [openedAt] = useState(() => Date.now());
  return (
    <section className="stock-evidence" aria-label="Подтверждение наличия">
      <h3>{row.offers.length ? `Источников: ${row.offers.length}` : 'Данные каталога'}</h3>
      {row.offers.length === 0 ? (
        <p className="muted">Наличие указано в каталоге. Количество уточните перед заказом.</p>
      ) : (
        row.offers.map((offer) => {
          const fresh =
            row.fresh !== false &&
            offer.valid_until &&
            new Date(offer.valid_until).getTime() > Math.max(new Date(asOf).getTime(), openedAt);
          const href = safeUrl(offer.url);
          const catalog = SUPPLIER_CATALOGS[offer.source];
          const direct =
            href &&
            href !== catalog &&
            (!catalog || new URL(href).origin === new URL(catalog).origin);
          return (
            <div className="stock-offer" key={offer.offer_id}>
              <strong>{offer.source_name}</strong>
              <span>
                {offer.catalog_number || 'Артикул не указан'} · {offer.pack || 'Фасовка не указана'}
              </span>
              <span>Остаток источника: {offer.quantity ?? 'не указан'}</span>
              {offer.quantity == null && offer.last_quantity != null && (
                <span>
                  Последнее точное количество: {offer.last_quantity} (
                  {date(offer.last_quantity_at, true)})
                </span>
              )}
              {(offer.price_amount != null || offer.price_label) && (
                <span>
                  Закупочная цена источника: {offer.price_amount ?? offer.price_label}{' '}
                  {offer.price_currency || ''} · получена {date(offer.price_at, true)}
                </span>
              )}
              <span>Получено: {date(offer.seen_at, true)}</span>
              <span>
                {fresh ? 'Актуально до' : 'Срок актуальности истёк'}:{' '}
                {date(offer.valid_until, true)}
              </span>
              <span>
                {offer.match === 'exact_pack' ? 'Фасовка сопоставлена' : 'Фасовку нужно проверить'}
              </span>
              {direct && (
                <a href={href} target="_blank" rel="noopener noreferrer">
                  Открыть источник <ExternalLink size={13} />
                </a>
              )}
              {catalog && (
                <div>
                  {!direct && <span>Прямая ссылка недоступна. </span>}
                  <a href={catalog} target="_blank" rel="noopener noreferrer">
                    Каталог поставщика <ExternalLink size={13} />
                  </a>
                  {offer.catalog_number && (
                    <span>
                      {' '}
                      · Найти по артикулу <b>{offer.catalog_number}</b>
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })
      )}
    </section>
  );
}

type StockMatchSuggestion = {
  product_id: string;
  article: string;
  name: string;
  score: number;
  pack_match: boolean;
  packaging: string[];
};

function MatchSuggestionList({ id }: { id: string }) {
  const result = useApi<{ items: StockMatchSuggestion[] }>(
    `/stock-catalog/match-suggestions?offer_id=${encodeURIComponent(id)}`,
  );
  return (
    <section className="stock-evidence" aria-label="Возможные совпадения">
      <ErrorBox error={result.error} retry={result.refresh} />
      {result.loading && <Loading />}
      {result.data && (
        <>
          <p className="muted">
            Баллы сходства помогают провести ручную проверку артикула и фасовки.
          </p>
          {!result.data.items?.length && <p>Подходящих кандидатов не найдено.</p>}
          {result.data.items?.map((item) => (
            <div className="stock-offer" key={item.product_id}>
              <strong>{item.name}</strong>
              <span>
                {item.article} · сходство {Math.round(item.score * 100)}%
              </span>
              <span>{item.pack_match ? item.packaging.join(', ') : 'Фасовку нужно проверить'}</span>
            </div>
          ))}
        </>
      )}
    </section>
  );
}

function MatchReview({ id }: { id: string }) {
  const [requested, setRequested] = useState(false);
  return requested ? (
    <MatchSuggestionList id={id} />
  ) : (
    <Button variant="secondary" onClick={() => setRequested(true)}>
      Найти похожие карточки
    </Button>
  );
}

function StockDetails({ row, asOf, internal }: { row: StockRow; asOf: string; internal: boolean }) {
  const product = safeUrl(row.product_url);
  return (
    <div className="stock-dialog-content">
      <dl className="stock-detail-grid">
        <div>
          <dt>Артикул</dt>
          <dd>{row.article || '—'}</dd>
        </div>
        <div>
          <dt>Производитель</dt>
          <dd>{row.manufacturer || '—'}</dd>
        </div>
        <div>
          <dt>CAS</dt>
          <dd>{row.cas || '—'}</dd>
        </div>
        <div>
          <dt>Чистота</dt>
          <dd>{row.purity || '—'}</dd>
        </div>
        <div>
          <dt>Фасовка</dt>
          <dd>{row.packaging || '—'}</dd>
        </div>
        <div>
          <dt>Обновлено</dt>
          <dd>{date(row.checked_at, true)}</dd>
        </div>
      </dl>
      {product && (
        <a className="stock-external" href={product} target="_blank" rel="noopener noreferrer">
          Карточка на сайте <ExternalLink size={14} />
        </a>
      )}
      {internal && <Evidence row={row} asOf={asOf} />}
      {internal && row.availability === 'unknown' && !row.id.includes(':') && (
        <MatchReview id={row.id} />
      )}
    </div>
  );
}

function ReviewHelp() {
  return (
    <div className="stock-dialog-content stock-review-note">
      <p>
        Проверьте производителя, артикул, CAS и фасовку. Карточку можно сверить или изменить через{' '}
        <Link to="/catalog">Номенклатуру</Link>.
      </p>
      <p>
        Строки «Химические решения (ЦСДБ)» и другие позиции без подтверждённых производителя и
        артикула требуют ручной проверки. Создание карточки само не свяжет предложение и не
        подтвердит наличие.
      </p>
    </div>
  );
}

function SupplierUpdateHelp() {
  return (
    <div className="stock-review-note">
      <p>
        Откройте источник из отчёта или из деталей позиции и сверьте производителя, артикул, CAS и
        фасовку.
      </p>
      <p>
        Для обновления данных администратор сайта может начать обход в разделе «Аналитика» →
        «Наличие на складах поставщиков» → «Проверить сейчас». После обхода нажмите «Обновить
        список» в CRM и повторите добавление. Эта кнопка загружает текущий срез данных сайта.
      </p>
    </div>
  );
}

function ImportStatus({ batch }: { batch: string }) {
  const { data, error, loading, refresh } = useApi<{
    pending: number;
    published: number;
    failed: number;
  }>(`/stock-catalog/import/${encodeURIComponent(batch)}`);

  useEffect(() => {
    if (!data?.pending || error) return;
    const timer = window.setInterval(refresh, 3500);
    return () => window.clearInterval(timer);
  }, [data?.pending, error, refresh]);

  if (error) return <ErrorBox error={error} retry={refresh} />;
  if (loading)
    return (
      <p className="muted" role="status">
        Проверяем отправку на сайт…
      </p>
    );
  if (!data) return null;
  return (
    <dl className="stock-detail-grid stock-batch-status" aria-live="polite">
      <div>
        <dt>В очереди</dt>
        <dd>{data.pending}</dd>
      </div>
      <div>
        <dt>Опубликовано на сайте</dt>
        <dd>{data.published}</dd>
      </div>
      <div className={data.failed > 0 ? 'stock-source-warning' : undefined}>
        <dt>Ошибок отправки</dt>
        <dd>{data.failed}</dd>
      </div>
    </dl>
  );
}

function desktopPageSize(results?: HTMLElement | null) {
  // The toolbar can wrap at narrower widths, and source warnings can take extra space.
  // Measure the available table viewport once the desktop grid has laid out.
  if (results?.clientHeight && window.innerHeight >= 540) {
    const style = window.getComputedStyle(results);
    const rowHeight = Number.parseFloat(style.getPropertyValue('--stock-row-height')) || 36;
    const headerHeight = Number.parseFloat(style.getPropertyValue('--stock-header-height')) || 33;
    const rows = Math.floor((results.clientHeight - headerHeight) / rowHeight);
    return Math.max(1, Math.min(50, rows));
  }
  return Math.max(8, Math.min(50, Math.floor((window.innerHeight - 310) / 36)));
}

export function StockCatalog() {
  const auth = useAuth();
  const allowed = auth.can('catalog.read');
  const internal = auth.can('clients.read');
  const managementAllowed = internal && auth.can('admin.settings');
  const exportAllowed = auth.can('exports.download');
  const mobile = useMobileViewport();
  const [mode, setMode] = useState<StockMode>('catalog');
  const importAllowed = internal && mode !== 'recheck' && auth.can('catalog.write');
  const [q, setQ] = useState('');
  const [brand, setBrand] = useState('');
  const [source, setSource] = useState('');
  const [page, setPage] = useState(() => ({ size: desktopPageSize(), cursors: [] as string[] }));
  const [asOf, setAsOf] = useState<string>();
  const [exporting, setExporting] = useState<'client' | 'internal'>();
  const [exportError, setExportError] = useState<unknown>();
  const [selection, setSelection] = useState(EMPTY_SELECTION);
  const [importDialog, setImportDialog] = useState<ImportDialog>();
  const [importBusy, setImportBusy] = useState(false);
  const importLock = useRef(false);
  const resultsRef = useRef<HTMLDivElement>(null);
  const [dialog, setDialog] = useState<
    'sources' | 'guide' | 'management' | { row: StockRow; asOf: string }
  >();
  const debounced = useDebounced(q);
  const debouncedBrand = useDebounced(brand);
  const filtersPending = q !== debounced || brand !== debouncedBrand;
  const params = new URLSearchParams({
    mode,
    audience: internal ? 'internal' : 'client',
    q: debounced,
    brand: debouncedBrand,
    source: internal ? source : '',
    limit: String(mobile ? 12 : page.size),
  });
  const cursor = page.cursors.at(-1);
  if (cursor) params.set('cursor', cursor);
  if (asOf) params.set('as_of', asOf);
  const list = useApi<StockPage>(allowed ? `/stock-catalog?${params}` : null);
  const canImport = importAllowed && Boolean(list.data?.can_review);
  const dataReady = !filtersPending && !list.loading && !list.error && Boolean(list.data);
  const affected =
    internal && dataReady
      ? (list.data?.sources.filter((item) => {
          const check = item.last_check;
          const latest =
            check?.refresh &&
            (check.refresh.checked_at ?? check.refresh.started_at ?? '') >=
              (check.checked_at ?? check.started_at ?? '')
              ? check.refresh
              : check;
          return (
            item.stock_enabled !== false &&
            (!source || item.id === source) &&
            (latest?.refused ||
              latest?.errors ||
              (check?.fresh_offers === 0 &&
                (check?.refused ||
                  check?.errors ||
                  latest?.incomplete === 'no_positive_stock_evidence')))
          );
        }) ?? [])
      : [];
  const actionable = dataReady && Boolean(list.data?.items.length);
  const hasSelection = selection.all || selection.ids.size > 0;

  useEffect(() => {
    if (mobile) return;
    let timer: number | undefined;
    const resize = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const size = desktopPageSize(resultsRef.current);
        setPage((current) => (current.size === size ? current : { size, cursors: [] }));
      }, 250);
    };
    resize();
    window.addEventListener('resize', resize);
    const results = resultsRef.current;
    const observer =
      results && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    if (results) observer?.observe(results);
    return () => {
      observer?.disconnect();
      window.clearTimeout(timer);
      window.removeEventListener('resize', resize);
    };
  }, [mobile]);

  function firstPage() {
    setPage((current) => (current.cursors.length ? { ...current, cursors: [] } : current));
    setAsOf(undefined);
    setSelection(EMPTY_SELECTION);
    setExportError(undefined);
  }

  function refresh() {
    firstPage();
    if (!cursor && !asOf) list.refresh();
  }

  function pinSnapshot() {
    if (asOf || !list.data) return;
    const pinned = new URLSearchParams(params);
    pinned.set('as_of', list.data.as_of);
    // Keep the focused row mounted as its query switches to the same fixed snapshot.
    queryClient.setQueryData(['api', `/stock-catalog?${pinned}`], list.data);
    setAsOf(list.data.as_of);
  }

  function toggleRow(id: string) {
    pinSnapshot();
    setSelection((selected) => {
      const ids = new Set(selected.ids);
      if (ids.has(id)) ids.delete(id);
      else ids.add(id);
      return { ...selected, ids };
    });
  }

  async function exportFile(audience: 'client' | 'internal') {
    setExporting(audience);
    setExportError(undefined);
    const exportParams = new URLSearchParams({
      audience,
      mode,
      q: debounced,
      brand: debouncedBrand,
      source: internal ? source : '',
    });
    if (list.data?.as_of) exportParams.set('as_of', list.data.as_of);
    try {
      await download(
        `/stock-catalog/export.xlsx?${exportParams}`,
        audience === 'client'
          ? 'ОГК-ХИМ Каталог наличия.xlsx'
          : mode === 'recheck'
            ? 'ОГК-ХИМ Перепроверить наличие.xlsx'
            : 'ОГК-ХИМ Внутренний каталог.xlsx',
      );
    } catch (error) {
      setExportError(error);
    } finally {
      setExporting(undefined);
    }
  }

  async function requestImport(current: ImportDialog, confirmed: boolean) {
    if (importLock.current) return;
    importLock.current = true;
    setImportBusy(true);
    setImportDialog({ ...current, error: undefined });
    try {
      const report = await api<ImportResult>(
        confirmed ? '/stock-catalog/import' : '/stock-catalog/import/preview',
        {
          method: 'POST',
          ...(confirmed ? { key: current.key } : {}),
          body: confirmed
            ? { ...current.scope, preview_token: current.preview?.preview_token }
            : current.scope,
        },
      );
      if (confirmed) {
        setImportDialog({ ...current, result: report });
        setSelection(EMPTY_SELECTION);
        list.refresh();
      } else setImportDialog({ ...current, preview: report });
    } catch (error) {
      setImportDialog({ ...current, error });
    } finally {
      importLock.current = false;
      setImportBusy(false);
    }
  }

  function previewImport() {
    const snapshot = list.data?.as_of;
    if (!canImport || !dataReady || !snapshot || !hasSelection) return;
    const ids = [...selection.ids].sort();
    void requestImport(
      {
        scope: {
          mode,
          q: debounced,
          source,
          brand: debouncedBrand,
          as_of: snapshot,
          selection: selection.all ? 'all' : 'selected',
          ids: selection.all ? [] : ids,
          excluded_ids: selection.all ? ids : [],
        },
        key: createRequestKey(),
      },
      false,
    );
  }

  if (!allowed)
    return (
      <Empty
        title="Каталог недоступен"
        description="Для этого раздела требуется право просмотра каталога."
      />
    );

  const columns: Column<StockRow>[] = [
    ...(canImport
      ? [
          {
            key: '__selection',
            label: <span className="stock-sr-only">Выбор позиции</span>,
            render: (row: StockRow) => (
              <input
                type="checkbox"
                aria-label={`Выбрать: ${row.name}, ${row.packaging}`}
                checked={selection.all ? !selection.ids.has(row.id) : selection.ids.has(row.id)}
                disabled={!dataReady}
                onChange={() => toggleRow(row.id)}
              />
            ),
          },
        ]
      : []),
    {
      key: 'name',
      label: 'Наименование',
      render: (row) => <span title={row.name}>{row.name}</span>,
    },
    {
      key: 'article',
      label: 'Артикул',
      render: (row) => <span title={row.article || undefined}>{row.article || '—'}</span>,
    },
    { key: 'cas', label: 'CAS' },
    {
      key: 'manufacturer',
      label: 'Производитель',
      render: (row) => <span title={row.manufacturer || undefined}>{row.manufacturer || '—'}</span>,
    },
    { key: 'packaging', label: 'Фасовка' },
    {
      key: 'availability',
      label: 'Наличие',
      render: (row) => (
        <Badge
          value={
            row.availability === 'in_stock'
              ? 'В наличии'
              : mode === 'recheck'
                ? 'Срок истёк'
                : 'Требует проверки'
          }
          tone={row.availability === 'in_stock' ? 'green' : 'amber'}
        />
      ),
    },
  ];
  const review = importDialog?.result || importDialog?.preview;
  const staleImport =
    importDialog?.error instanceof Error &&
    'status' in importDialog.error &&
    importDialog.error.status === 409;

  return (
    <section className="stock-page" aria-labelledby="stock-page-title">
      <header className="stock-heading">
        <h1 id="stock-page-title">Каталог наличия</h1>
        <div className="stock-heading-actions">
          {internal && !list.error && !list.loading && Boolean(list.data?.sources.length) && (
            <Button variant="ghost" onClick={() => setDialog('sources')}>
              Состояние источников
            </Button>
          )}
          {managementAllowed && (
            <Button variant="ghost" onClick={() => setDialog('management')}>
              Управление поставщиками
            </Button>
          )}
          <Button variant="secondary" onClick={refresh}>
            <RefreshCw size={15} /> Обновить список
          </Button>
        </div>
      </header>
      <div className="panel stock-catalog">
        <div className="stock-filters">
          <label className="search-input">
            <Search size={17} />
            <input
              aria-label="Поиск по наличию"
              placeholder="Название, артикул или CAS…"
              value={q}
              maxLength={200}
              onChange={(event) => {
                setQ(event.target.value);
                firstPage();
              }}
            />
          </label>
          <input
            aria-label="Производитель"
            placeholder="Производитель"
            value={brand}
            maxLength={200}
            onChange={(event) => {
              setBrand(event.target.value);
              firstPage();
            }}
          />
          {internal && (
            <select
              aria-label="Источник наличия"
              value={source}
              onChange={(event) => {
                setSource(event.target.value);
                firstPage();
              }}
            >
              <option value="">Все источники</option>
              {(list.data?.sources || []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="stock-toolbar">
          {internal && (
            <div className="stock-views" role="group" aria-label="Раздел каталога">
              {(
                [
                  ['catalog', 'В наличии'],
                  ['recheck', 'Перепроверить наличие'],
                  ['review', 'На проверке менеджера'],
                ] as const
              ).map(([key, label]) => (
                <Button
                  key={key}
                  variant={mode === key ? 'secondary' : 'ghost'}
                  aria-pressed={mode === key}
                  onClick={() => {
                    if (mode !== key) {
                      setMode(key);
                      firstPage();
                    }
                  }}
                >
                  {label}
                </Button>
              ))}
              {mode === 'review' && (
                <Button
                  variant="ghost"
                  aria-label="Как проверить"
                  title="Как проверить"
                  onClick={() => setDialog('guide')}
                >
                  <CircleHelp size={17} />
                </Button>
              )}
            </div>
          )}
          {exportAllowed && (
            <div className="stock-exports">
              {mode === 'catalog' && (
                <Button
                  variant="secondary"
                  disabled={Boolean(exporting) || !dataReady}
                  busy={exporting === 'client'}
                  title="Весь список по фильтрам без поставщиков и закупочных данных"
                  onClick={() => void exportFile('client')}
                >
                  <Download size={15} /> Excel для клиента
                </Button>
              )}
              {internal && (
                <Button
                  variant="secondary"
                  disabled={Boolean(exporting) || !dataReady}
                  busy={exporting === 'internal'}
                  title="Весь список по текущим фильтрам"
                  onClick={() => void exportFile('internal')}
                >
                  <Download size={15} /> Внутренний Excel
                </Button>
              )}
            </div>
          )}
        </div>
        {mode === 'recheck' && internal && (
          <div className="stock-alert" role="status">
            Срок подтверждения истёк. Уточните остаток у поставщика перед закупкой. В клиентский
            Excel эти позиции не входят.
          </div>
        )}
        {mode === 'catalog' && affected.length > 0 && (
          <div className="stock-alert" role="status">
            <span>
              <strong>Неполные данные. </strong>
              {affected.map((item) => item.name).join(', ')} —{' '}
              {affected.every((item) => item.last_check?.fresh_offers === 0)
                ? 'нет свежих подтверждений.'
                : 'проверка прошла не полностью. Показаны только подтверждённые фасовки.'}
              {affected.length === 1 && affected[0].last_check?.last_seen_at && (
                <> Последние данные от {date(affected[0].last_check.last_seen_at, true)}.</>
              )}
            </span>
            <Button
              variant="ghost"
              onClick={() => {
                setMode('recheck');
                firstPage();
              }}
            >
              Показать прежние предложения
            </Button>
          </div>
        )}
        {importAllowed && (
          <div className="stock-selection">
            {canImport && (
              <>
                <div className="stock-selection-options">
                  <Button
                    variant="ghost"
                    disabled={!actionable || (selection.all && !selection.ids.size)}
                    onClick={() => {
                      pinSnapshot();
                      setSelection({ all: true, ids: new Set<string>() });
                    }}
                  >
                    Выбрать все
                  </Button>
                  <span className="muted" aria-live="polite">
                    {selection.all
                      ? `Все по фильтрам${selection.ids.size ? ` · исключено ${selection.ids.size}` : ''}`
                      : `Выбрано: ${selection.ids.size}`}
                  </span>
                  {hasSelection && (
                    <Button variant="ghost" onClick={() => setSelection(EMPTY_SELECTION)}>
                      Снять выделение
                    </Button>
                  )}
                </div>
                <Button
                  variant="primary"
                  disabled={!dataReady || !hasSelection}
                  onClick={previewImport}
                >
                  Добавить в каталог сайта
                </Button>
              </>
            )}
          </div>
        )}
        <div ref={resultsRef} className="stock-results">
          <ErrorBox
            error={list.error || exportError}
            retry={list.error ? list.refresh : undefined}
          />
          {!list.error &&
            (list.loading ? (
              <Loading />
            ) : (
              list.data && (
                <DataTable
                  rows={list.data.items}
                  className="stock-table"
                  cardsOnMobile
                  columns={columns}
                  onRow={(row) => setDialog({ row, asOf: list.data?.as_of || '' })}
                  empty={
                    <Empty
                      compact
                      title={
                        mode === 'catalog'
                          ? 'Позиций в наличии нет'
                          : mode === 'recheck'
                            ? 'Нет фасовок для перепроверки'
                            : 'Предложений на проверке нет'
                      }
                      description="Уточните фильтры или обновите список после проверки источников."
                    />
                  }
                />
              )
            ))}
        </div>
        <footer className="stock-pagination">
          <span className="muted">
            {list.error
              ? 'Не удалось загрузить наличие'
              : list.loading
                ? 'Загрузка наличия'
                : list.data?.as_of
                  ? `${list.data.total !== undefined ? 'Фасовок: ' + list.data.total + ' · ' : ''}Срез: ${date(list.data.as_of, true)} · Москва`
                  : 'Наличие не загружено'}
          </span>
          {!list.error && !list.loading && list.data && (
            <nav className="stock-page-controls" aria-label="Страницы каталога">
              <Button
                variant="ghost"
                disabled={!cursor || filtersPending}
                onClick={() =>
                  setPage((current) => ({ ...current, cursors: current.cursors.slice(0, -1) }))
                }
              >
                Назад
              </Button>
              <span className="muted">Страница {page.cursors.length + 1}</span>
              <Button
                variant="ghost"
                disabled={filtersPending || !list.data.has_more || !list.data.next_cursor}
                onClick={() => {
                  const next = list.data?.next_cursor;
                  if (!next) return;
                  setAsOf(list.data?.as_of);
                  setPage((current) => ({ ...current, cursors: [...current.cursors, next] }));
                }}
              >
                Далее
              </Button>
            </nav>
          )}
        </footer>
      </div>
      {dialog === 'sources' && internal && (
        <Modal title="Состояние источников" wide onClose={() => setDialog(undefined)}>
          <div className="stock-dialog-content stock-source-status">
            <ul>
              {list.data?.sources.map((item) => (
                <SourceCheck key={item.id} source={item} />
              ))}
            </ul>
          </div>
        </Modal>
      )}
      {dialog === 'management' && managementAllowed && (
        <Modal title="Управление проверками поставщиков" wide onClose={() => setDialog(undefined)}>
          <div className="stock-dialog-content">
            <StockSourceManagement onChange={list.refresh} />
          </div>
        </Modal>
      )}
      {dialog === 'guide' && (
        <Modal title="Сначала проверьте товар и фасовку" onClose={() => setDialog(undefined)}>
          <ReviewHelp />
        </Modal>
      )}
      {typeof dialog === 'object' && (
        <Modal title={dialog.row.name} onClose={() => setDialog(undefined)}>
          <StockDetails row={dialog.row} asOf={dialog.asOf} internal={internal} />
        </Modal>
      )}
      {importDialog && (
        <Modal
          title={importDialog.result ? 'Результат добавления' : 'Добавить в каталог сайта'}
          onClose={() => {
            if (!importBusy) setImportDialog(undefined);
          }}
        >
          <div className="stock-dialog-content stock-import-report">
            {importBusy && !review && <Loading />}
            {review && (
              <>
                <dl className="stock-detail-grid">
                  <div>
                    <dt>Выбрано</dt>
                    <dd>{review.selected}</dd>
                  </div>
                  <div>
                    <dt>Подходят для добавления</dt>
                    <dd>{review.eligible}</dd>
                  </div>
                  <div>
                    <dt>Пропущено</dt>
                    <dd>{review.skipped}</dd>
                  </div>
                  <div>
                    <dt>{importDialog.result ? 'Создано' : 'Будет создано'}</dt>
                    <dd>{review.created}</dd>
                  </div>
                  <div>
                    <dt>Уже в каталоге</dt>
                    <dd>{review.existing}</dd>
                  </div>
                  {importDialog.result && !importDialog.result.batch_id && (
                    <div>
                      <dt>В очереди отправки на сайт</dt>
                      <dd>{review.queued}</dd>
                    </div>
                  )}
                </dl>
                {importDialog.result?.batch_id && (
                  <ImportStatus batch={importDialog.result.batch_id} />
                )}
                {review.issues.length > 0 && (
                  <ul className="stock-import-issues">
                    {review.issues.map((issue) => {
                      const row = list.data?.items.find((item) => item.id === issue.id);
                      const source =
                        issue.reason === SUPPLIER_UPDATE_REQUIRED
                          ? safeUrl(row?.offers[0]?.url)
                          : undefined;
                      return (
                        <li key={issue.id}>
                          {issue.article && <strong>{issue.article} · </strong>}
                          {issue.reason}
                          {source && (
                            <>
                              {' · '}
                              <a href={source} target="_blank" rel="noopener noreferrer">
                                Открыть источник
                              </a>
                            </>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
                {review.issues.some((issue) => issue.reason === SUPPLIER_UPDATE_REQUIRED) && (
                  <SupplierUpdateHelp />
                )}
              </>
            )}
            <ErrorBox error={importDialog.error} />
          </div>
          <div className="modal-footer">
            <Button
              variant="secondary"
              disabled={importBusy}
              onClick={() => setImportDialog(undefined)}
            >
              {importDialog.result ? 'Закрыть' : 'Отмена'}
            </Button>
            {staleImport ? (
              <Button
                onClick={() => {
                  setImportDialog(undefined);
                  refresh();
                }}
              >
                Обновить список
              </Button>
            ) : !importDialog.result &&
              importDialog.preview?.eligible &&
              importDialog.preview.preview_token ? (
              <Button
                busy={importBusy}
                disabled={!canImport}
                onClick={() => void requestImport(importDialog, true)}
              >
                Подтвердить добавление
              </Button>
            ) : (
              !importDialog.preview &&
              !importBusy && (
                <Button
                  disabled={!canImport}
                  onClick={() => void requestImport(importDialog, false)}
                >
                  Повторить проверку
                </Button>
              )
            )}
          </div>
        </Modal>
      )}
    </section>
  );
}
