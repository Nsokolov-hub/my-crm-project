import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../app/Auth';
import { BarChart } from '../components/BarChart';
import { DirectorySelect } from '../components/Form';
import { Button, DataTable, ErrorBox, Loading, Section } from '../components/ui';
import { download } from '../lib/api';
import { date, decimal } from '../lib/format';
import { useApi, useCommand } from '../lib/hooks';
import type { Entity, Field, Page } from '../lib/types';

const STATUS: Record<string, string> = {
  sold: 'Продано полностью',
  partial: 'Частично',
  lost: 'Отказ',
  open: 'Открыто',
  unknown: 'Не определено',
};
const GROUPS: Record<string, string> = {
  product: 'Товар',
  group: 'Товарная группа',
  substance: 'Вещество / CAS',
  manufacturer: 'Производитель',
  article: 'Артикул',
  packing: 'Фасовка',
  supplier: 'Поставщик',
  client: 'Клиент',
  owner: 'Ответственный',
};
const DIRECTORIES: Field[] = [
  { name: 'group_id', label: 'Товарная группа', source: '/product-groups' },
  { name: 'nomenclature_id', label: 'Товар', source: '/nomenclatures' },
  { name: 'manufacturer_id', label: 'Производитель', source: '/manufacturers' },
  { name: 'supplier_id', label: 'Поставщик', source: '/counterparties?kind=supplier' },
  { name: 'client_id', label: 'Клиент', source: '/counterparties?kind=client' },
  { name: 'owner_id', label: 'Сотрудник', source: '/users' },
];
const METRICS: Record<string, string> = {
  positions: 'Потребности',
  requests: 'Уникальные заявки',
  clients: 'Клиенты',
  offered: 'Предложено клиентам',
  sold: 'Продано полностью',
  partial: 'Частично',
  lost: 'Подтверждённые отказы',
  open: 'Открытые потребности',
  unknown: 'Неопределённый результат',
  conversion_closed: 'Конверсия завершённых, %',
  conversion_all: 'Конверсия всех, %',
  mean_processing_hours: 'Среднее время обработки, ч',
  known_loss_percent: 'Доля известных причин, %',
};
type Summary = Record<string, unknown> & { financials: Entity[] };
type MetricGroup = Entity & {
  name: string;
  positions: number;
  sold: number;
  lost: number;
  item_ids: string[];
};
type Report = {
  date_from: string;
  date_to: string;
  generated_at: string;
  basis: string;
  methodology: string;
  summary: Summary;
  previous: Summary | null;
  groups: MetricGroup[];
  rows: Entity[];
  reasons: MetricGroup[];
  trends: Entity[];
  suppliers: Entity[];
  price_ranges: Entity[];
  prices: Entity[];
  recommendations: Entity[];
  quality: Record<string, number>;
};
type Outcome = { decision: Entity | null; reasons: Record<string, string>; outdated: boolean };
const LOSS_REASONS: Record<string, string> = {
  budget: 'Цена выше бюджета клиента',
  competitor: 'Более выгодное предложение конкурента',
  delivery: 'Слишком большой срок поставки',
  supplier_no_answer: 'Нет ответа поставщика',
  supplier_unavailable: 'Поставщик не может поставить товар',
  not_found: 'Товар не найден',
  manufacturer: 'Не подходит производитель',
  packing: 'Не подходит фасовка',
  specification: 'Не подходят характеристики',
  documents: 'Отсутствует документация',
  logistics: 'Ограничения поставки',
  client_no_answer: 'Нет обратной связи клиента',
  no_need: 'Потребность исчезла',
  processing: 'Затянута обработка',
  other: 'Другая подтверждённая причина',
  unknown: 'Причина не установлена',
};

export function PositionOutcomeEditor({ itemId }: { itemId: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="field wide">
      <Button type="button" variant="secondary" onClick={() => setExpanded(!expanded)}>
        {expanded ? 'Свернуть результат позиции' : 'Зафиксировать результат позиции'}
      </Button>
      {expanded && <OutcomeForm itemId={itemId} />}
    </div>
  );
}

function OutcomeForm({ itemId }: { itemId: string }) {
  const request = useApi<Outcome>(`/request-items/${itemId}/outcome`);
  if (request.loading) return <Loading />;
  if (!request.data) return <ErrorBox error={request.error} retry={request.refresh} />;
  return (
    <OutcomeFields
      key={`${request.data.decision?.version}-${request.data.outdated}`}
      itemId={itemId}
      outcome={request.data}
      refresh={request.refresh}
    />
  );
}

function OutcomeFields({
  itemId,
  outcome,
  refresh,
}: {
  itemId: string;
  outcome: Outcome;
  refresh: () => void;
}) {
  const [status, setStatus] = useState(
    outcome.outdated ? 'open' : String(outcome.decision?.status || 'open'),
  );
  const [reason, setReason] = useState(
    outcome.outdated ? '' : String(outcome.decision?.primary_reason || ''),
  );
  const [additional, setAdditional] = useState<string[]>(
    (outcome.decision?.additional_reasons || []) as string[],
  );
  const [comment, setComment] = useState(String(outcome.decision?.comment || ''));
  const command = useCommand();
  async function save() {
    try {
      await command.run(
        `/request-items/${itemId}/outcome`,
        {
          status,
          primary_reason: status === 'lost' ? reason : null,
          additional_reasons: status === 'lost' ? additional : [],
          comment,
          version: outcome.decision?.version || 0,
        },
        'PUT',
      );
      refresh();
    } catch {
      /* The command error is shown below. */
    }
  }
  return (
    <div className="form-grid">
      {outcome.outdated && (
        <p className="info-note wide">
          Позиция была изменена. Уточните результат потребности заново.
        </p>
      )}
      <label className="field">
        Решение
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="open">Отмена решения / открыть потребность</option>
          <option value="lost">Подтверждённый отказ по позиции или остатку</option>
        </select>
      </label>
      {status === 'lost' && (
        <>
          <label className="field">
            Основная причина
            <select value={reason} onChange={(e) => setReason(e.target.value)}>
              <option value="">Выберите причину</option>
              {Object.entries(outcome.reasons).map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="field wide">
            Дополнительные причины
            <select
              multiple
              value={additional}
              onChange={(e) => setAdditional([...e.target.selectedOptions].map((o) => o.value))}
            >
              {Object.entries(outcome.reasons)
                .filter(([id]) => id !== reason)
                .map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
            </select>
          </label>
        </>
      )}
      <label className="field wide">
        Комментарий
        <textarea value={comment} onChange={(e) => setComment(e.target.value)} maxLength={4000} />
      </label>
      <p className="muted wide">
        Полная продажа и принятый объём определяются по согласованному составу клиента. Решение
        сохраняется отдельно для этой позиции.
      </p>
      <ErrorBox error={command.error} />
      <Button
        type="button"
        disabled={status === 'lost' && !reason}
        busy={command.busy}
        onClick={() => void save()}
      >
        Сохранить результат
      </Button>
    </div>
  );
}

export function NomenclatureAnalytics({
  from,
  to,
  charts,
}: {
  from: string;
  to: string;
  charts: boolean;
}) {
  const auth = useAuth();
  const [filters, setFilters] = useState<Record<string, string>>({
    by: 'product',
    basis: 'created',
  });
  const [savedId, setSavedId] = useState('');
  const [selection, setSelection] = useState<{ label: string; ids: string[] }>();
  const [limit, setLimit] = useState(100);
  const [exportError, setExportError] = useState<unknown>();
  const [showFilters, setShowFilters] = useState(false);
  const command = useCommand();
  const query = new URLSearchParams({
    date_from: from,
    date_to: to,
    ...Object.fromEntries(Object.entries(filters).filter(([, value]) => value)),
  });
  const live = useApi<Report>(savedId ? null : `/analytics/nomenclature?${query}`);
  const saved = useApi<Report>(savedId ? `/analytics/procurement-reports/${savedId}` : null);
  const archives = useApi<Page>('/analytics/procurement-reports');
  const report = savedId ? saved : live;
  const data = report.data;
  function update(key: string, value: string) {
    setFilters((current) => ({ ...current, [key]: value }));
    setSelection(undefined);
  }
  async function saveReport() {
    try {
      const payload = Object.fromEntries(
        Object.entries(filters)
          .filter(([, value]) => value)
          .map(([key, value]) => [
            key,
            ['high_demand', 'low_conversion', 'min_sample'].includes(key) ? Number(value) : value,
          ]),
      );
      const result = await command.run<Entity>('/analytics/procurement-reports', {
        date_from: from,
        date_to: to,
        filters: payload,
      });
      if (result) {
        setSavedId(result.id);
        archives.refresh();
        setSelection(undefined);
      }
    } catch {
      /* Command error is displayed. */
    }
  }
  function select(label: string, ids: string[]) {
    setSelection({ label, ids });
    setLimit(100);
  }
  const detail = selection && data ? data.rows.filter((row) => selection.ids.includes(row.id)) : [];
  return (
    <>
      <Section title="Сохранённые отчёты" description="Ежемесячные снимки и ручные версии">
        <div className="report-settings">
          <label>
            Версия
            <select
              value={savedId}
              onChange={(e) => {
                setSavedId(e.target.value);
                setSelection(undefined);
              }}
            >
              <option value="">Текущие данные</option>
              {archives.data?.items.map((r) => (
                <option key={r.id} value={r.id}>
                  {date(r.date_from)} — {date(r.date_to)} · {date(r.generated_at, true)}
                  {r.scheduled ? ' (авто)' : ''}
                </option>
              ))}
            </select>
          </label>
          {!savedId && (
            <Button
              busy={command.busy}
              disabled={!data || live.loading}
              onClick={() => void saveReport()}
            >
              Сохранить версию отчёта
            </Button>
          )}
          {savedId &&
            auth.can('exports.download') &&
            ['xlsx', 'docx'].map((format) => (
              <Button
                key={format}
                variant="secondary"
                onClick={() =>
                  void download(
                    `/analytics/procurement-reports/${savedId}/export/${format}`,
                    `Аналитика номенклатуры.${format}`,
                  ).catch(setExportError)
                }
              >
                {format.toUpperCase()}
              </Button>
            ))}
        </div>
        <ErrorBox error={command.error || exportError || archives.error} />
      </Section>
      {!savedId && (
        <Section title="Фильтры">
          <div className="report-settings">
            <label>
              Группировка
              <select value={filters.by} onChange={(e) => update('by', e.target.value)}>
                {Object.entries(GROUPS).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Дата среза
              <select value={filters.basis} onChange={(e) => update('basis', e.target.value)}>
                <option value="created">Создание заявки</option>
                <option value="closed">Закрытие заявки / отказ</option>
              </select>
            </label>
            <label>
              Результат
              <select
                value={filters.status || ''}
                onChange={(e) => update('status', e.target.value)}
              >
                <option value="">Все</option>
                {Object.entries(STATUS).map(([id, label]) => (
                  <option value={id} key={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Причина
              <select
                value={filters.reason || ''}
                onChange={(e) => update('reason', e.target.value)}
              >
                <option value="">Все</option>
                {Object.entries(LOSS_REASONS).map(([id, label]) => (
                  <option value={id} key={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <Button variant="secondary" onClick={() => setShowFilters(!showFilters)}>
              {showFilters ? 'Скрыть дополнительные фильтры' : 'Дополнительные фильтры'}
            </Button>
          </div>
          {showFilters && (
            <div className="form-grid">
              {DIRECTORIES.map((field) => (
                <div key={field.name} className="field">
                  <label htmlFor={`field-${field.name}`}>{field.label}</label>
                  <DirectorySelect
                    field={field}
                    value={filters[field.name] || ''}
                    onChange={(value) => update(field.name, String(value || ''))}
                  />
                </div>
              ))}
              {(auth.can('finance.purchase.read') || auth.can('finance.profit.read')) && (
                <label className="field">
                  Код валюты
                  <input
                    value={filters.currency || ''}
                    onChange={(e) => update('currency', e.target.value.toUpperCase())}
                    maxLength={3}
                  />
                </label>
              )}
              <label className="field">
                Высокий спрос, позиций
                <input
                  type="number"
                  min="2"
                  value={filters.high_demand || '5'}
                  onChange={(e) => update('high_demand', e.target.value)}
                />
              </label>
              <label className="field">
                Низкая конверсия, %
                <input
                  type="number"
                  min="0"
                  max="100"
                  value={filters.low_conversion || '35'}
                  onChange={(e) => update('low_conversion', e.target.value)}
                />
              </label>
              <label className="field">
                Минимальная выборка
                <input
                  type="number"
                  min="2"
                  value={filters.min_sample || '3'}
                  onChange={(e) => update('min_sample', e.target.value)}
                />
              </label>
            </div>
          )}
        </Section>
      )}
      {report.loading && <Loading />}
      <ErrorBox error={report.error} retry={report.refresh} />
      {data && (
        <>
          <p className="report-footnote">
            {data.basis} · {date(data.date_from)} — {date(data.date_to)} ·{' '}
            {date(data.generated_at, true)}
          </p>
          <div className="metric-grid">
            {Object.entries(METRICS).map(([key, label]) => (
              <button
                className="metric-card"
                type="button"
                key={key}
                onClick={() =>
                  select(
                    label,
                    data.rows
                      .filter((row) =>
                        key in STATUS ? row.status === key : key === 'offered' ? row.offered : true,
                      )
                      .map((row) => row.id),
                  )
                }
              >
                <span>{label}</span>
                <strong>{data.summary[key] == null ? '—' : decimal(data.summary[key])}</strong>
                {data.previous && (
                  <small>
                    Пред. период {data.previous[key] == null ? '—' : decimal(data.previous[key])}
                  </small>
                )}
              </button>
            ))}
          </div>
          {data.summary.financials.length > 0 && (
            <Section title="Финансовый результат по валютам">
              <DataTable
                rows={data.summary.financials.map((r) => ({ ...r, id: String(r.currency) }))}
                columns={[
                  { key: 'currency', label: 'Валюта' },
                  { key: 'revenue', label: 'Выручка без НДС' },
                  { key: 'profit', label: 'Валовая прибыль' },
                  { key: 'margin', label: 'Маржа, %' },
                ]}
              />
            </Section>
          )}
          <Section title="Спрос и продажи в динамике">
            {charts && data.trends.length > 0 && (
              <BarChart
                title="Потребностей за месяц"
                rows={data.trends.map((r) => ({
                  id: String(r.month),
                  label: String(r.month),
                  value: Number(r.positions),
                  display: String(r.positions),
                }))}
              />
            )}
            <DataTable
              rows={data.trends.map((r) => ({ ...r, id: String(r.month) }))}
              columns={[
                { key: 'month', label: 'Месяц' },
                { key: 'positions', label: 'Потребности' },
                { key: 'sold', label: 'Продано' },
                { key: 'lost', label: 'Отказы' },
                { key: 'conversion_closed', label: 'Конверсия, %' },
              ]}
            />
          </Section>
          <Section
            title="Товарные направления"
            description="Выберите строку для перехода к исходным позициям"
          >
            <DataTable
              rows={data.groups}
              onRow={(r) => select(r.name, r.item_ids)}
              columns={[
                { key: 'name', label: 'Наименование' },
                { key: 'positions', label: 'Потребности' },
                { key: 'sold', label: 'Продано' },
                { key: 'lost', label: 'Отказы' },
                { key: 'partial', label: 'Частично' },
                { key: 'conversion_closed', label: 'Конверсия, %' },
                {
                  key: 'abc',
                  label: 'ABC (спрос)',
                  render: (r) =>
                    String((r.abc as Record<string, string> | undefined)?.positions || '—'),
                },
                { key: 'xyz', label: 'XYZ' },
                { key: 'warning', label: 'Оценка' },
              ]}
            />
          </Section>
          <Section title="Подтверждённые причины отказов и остатка">
            <DataTable
              rows={data.reasons}
              onRow={(r) => select(r.name, r.item_ids)}
              columns={[
                { key: 'name', label: 'Причина' },
                { key: 'count', label: 'Позиций' },
              ]}
            />
          </Section>
          <Section title="Поставщики">
            <DataTable
              rows={data.suppliers}
              onRow={(r) => select(String(r.name), r.item_ids as string[])}
              columns={[
                { key: 'name', label: 'Поставщик' },
                { key: 'positions', label: 'Потребности' },
                { key: 'purchased_positions', label: 'Успешные закупки' },
                { key: 'quote_count', label: 'Предложения' },
                { key: 'median_offer_days', label: 'Медианный срок, дней' },
              ]}
            />
          </Section>
          {auth.can('finance.purchase.read') && (
            <Section
              title="Сравнение цен поставщиков"
              description="Рубли за базовую единицу, без сопоставления разных товаров или размерностей"
            >
              <DataTable
                rows={data.price_ranges.map((r, i) => ({ ...r, id: String(i) }))}
                columns={[
                  { key: 'product', label: 'Товар' },
                  { key: 'base_unit', label: 'Ед.' },
                  { key: 'min', label: 'Минимум' },
                  { key: 'max', label: 'Максимум' },
                  { key: 'median', label: 'Медиана' },
                  { key: 'latest', label: 'Последняя' },
                  { key: 'best_supplier', label: 'Поставщик минимальной цены' },
                  { key: 'offers', label: 'Предложения' },
                ]}
              />
            </Section>
          )}
          <Section title="Рекомендации и качество данных">
            <div className="report-recommendations">
              {data.recommendations.length ? (
                data.recommendations.map((r, i) => (
                  <div className="info-note" key={i}>
                    <strong>{String(r.title)}</strong>
                    <p>
                      {String(r.evidence)}. {String(r.action)}
                    </p>
                    <p>{String(r.confidence)}</p>
                    <Button
                      variant="ghost"
                      onClick={() => select(String(r.title), r.item_ids as string[])}
                    >
                      Исходные позиции
                    </Button>
                  </div>
                ))
              ) : (
                <p>Пока недостаточно подтверждённых данных для рекомендаций.</p>
              )}
              <p>
                Без идентификации: {data.quality.unidentified} · Неизвестный результат:{' '}
                {data.quality.unknown_result} · Неизвестная причина:{' '}
                {data.quality.unknown_loss_reason} · Пропуски себестоимости:{' '}
                {data.quality.unknown_cost} · Несопоставимые цены: {data.quality.uncomparable_price}
              </p>
            </div>
          </Section>
          {selection && (
            <Section
              title={`Детализация · ${selection.label}`}
              description={`Позиций: ${detail.length}`}
            >
              <DataTable
                rows={detail.slice(0, limit)}
                columns={[
                  {
                    key: 'request_number',
                    label: 'Заявка',
                    render: (r) => (
                      <Link to={`/requests/${r.request_id}`}>{String(r.request_number)}</Link>
                    ),
                  },
                  { key: 'product', label: 'Товар' },
                  { key: 'quantity', label: 'Запрошено' },
                  { key: 'accepted_quantity', label: 'Согласовано' },
                  { key: 'status', label: 'Результат', render: (r) => STATUS[String(r.status)] },
                  { key: 'reason_label', label: 'Причина' },
                  { key: 'reason_comment', label: 'Комментарий' },
                ]}
              />
              {detail.length > limit && (
                <Button variant="secondary" onClick={() => setLimit(limit + 100)}>
                  Показать ещё
                </Button>
              )}
            </Section>
          )}
        </>
      )}
    </>
  );
}
