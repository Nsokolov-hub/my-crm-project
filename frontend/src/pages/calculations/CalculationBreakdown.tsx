import { useAuth } from '../../app/Auth';
import { DataTable, DetailPairs } from '../../components/ui';
import { displayCalculationMetrics } from '../../lib/calculations';
import { date, decimal, metric } from '../../lib/format';
import type { Entity } from '../../lib/types';
import { QuoteTransport, TransportSummary } from './CalculationTransport';
import { detailLabels } from './model';

function sumBreakdownValues(rows: Entity[], getter: (row: Entity) => unknown): number | undefined {
  let sum = 0;
  let count = 0;
  for (const row of rows) {
    const raw = getter(row);
    if (raw === null || raw === undefined || raw === '') continue;
    const num = Number(raw);
    if (Number.isFinite(num)) {
      sum += num;
      count += 1;
    }
  }
  return count ? Math.round(sum * 100) / 100 : undefined;
}

function averageBreakdownValues(
  rows: Entity[],
  getter: (row: Entity) => unknown,
): number | undefined {
  let sum = 0;
  let count = 0;
  for (const row of rows) {
    const raw = getter(row);
    if (raw === null || raw === undefined || raw === '') continue;
    const num = Number(raw);
    if (Number.isFinite(num)) {
      sum += num;
      count += 1;
    }
  }
  return count ? Math.round((sum / count) * 100) / 100 : undefined;
}

export function CalculationBreakdown({ snapshot }: { snapshot: Entity }) {
  const auth = useAuth();
  const totals = (snapshot.totals || {}) as Entity;
  const lines = (snapshot.lines || []) as Entity[];
  const wave = (snapshot.wave || {}) as Entity;
  const distribution = (snapshot.wave_distribution || {}) as Entity;
  const offeredQuantity =
    distribution.offered_quantity ??
    lines.reduce((sum, line) => sum + Number(line.quantity || 0), 0);
  const allocations = (snapshot.expense_allocations || []) as Entity[];
  const rates = (snapshot.rates || []) as Entity[];
  const rows = [
    ...lines.map((line) => ({ ...line, id: String(line.line_id) })),
    ...(Number(distribution.existing_quantity || 0) > 0
      ? [
          {
            id: 'wave-existing',
            description: 'Другие позиции волны',
            quantity: distribution.existing_quantity,
            detail: {},
          },
        ]
      : []),
    ...(lines.length > 0
      ? [
          {
            id: 'calculation-summary',
            isSummary: true,
            description: 'Итого / среднее',
            quantity: sumBreakdownValues(lines, (line) => line.quantity),
            detail: {
              cost: sumBreakdownValues(lines, (line) =>
                Number(line.quantity) > 0 && (line.detail as Entity | undefined)?.cost != null
                  ? Number((line.detail as Entity).cost) / Number(line.quantity)
                  : undefined,
              ),
              sale_total: sumBreakdownValues(lines, (line) =>
                Number(line.quantity) > 0 && (line.detail as Entity | undefined)?.sale_total != null
                  ? Number((line.detail as Entity).sale_total) / Number(line.quantity)
                  : undefined,
              ),
              profit: sumBreakdownValues(lines, (line) =>
                Number(line.quantity) > 0 && (line.detail as Entity | undefined)?.profit != null
                  ? Number((line.detail as Entity).profit) / Number(line.quantity)
                  : undefined,
              ),
              profitability_percent: averageBreakdownValues(
                lines,
                (line) =>
                  displayCalculationMetrics((line.detail || {}) as Entity).profitability_percent,
              ),
            },
          },
        ]
      : []),
  ];
  return (
    <div className="calculation-breakdown">
      <h4>Общий расчёт по позициям</h4>
      <div className="calculation-summary">
        <span>
          Итого с НДС: <strong>{metric(totals.total)} ₽</strong>
        </span>
        {auth.can('finance.profit.read') && (
          <span>
            Рентабельность расчёта:{' '}
            <strong>{metric(displayCalculationMetrics(totals).profitability_percent)} %</strong>
          </span>
        )}
      </div>
      <TransportSummary rows={lines.map((line) => (line.product || {}) as Entity)} saved />
      <p>
        Волна: {String(wave.number || '—')}. База распределения общих расходов волны:{' '}
        {decimal(distribution.total_quantity || 0)} шт. В КП {decimal(offeredQuantity)} шт.; ранее
        заказано {decimal(distribution.existing_quantity || 0)} шт.; прогноз{' '}
        {decimal(distribution.forecast_quantity || 0)} шт. Доставка клиенту распределяется отдельно
        в пределах этого расчёта.
      </p>
      {Boolean(wave.planned_volume) && (
        <p className="info-note">
          Плановый объём изменён в расчёте:{' '}
          {(((wave.planned_volume as Entity).rows || []) as Entity[])
            .map(
              (row) =>
                `${String(row.product_group_name)} — ${decimal(row.quantity)} шт. (в волне ${decimal(row.wave_quantity)} шт.)` +
                (row.offered_quantity
                  ? `, в распределении учтено ${decimal(row.counted_quantity)} из ${decimal(row.offered_quantity)} шт. КП`
                  : ''),
            )
            .join('; ')}
          . Комментарий: {String((wave.planned_volume as Entity).comment || '')}
        </p>
      )}
      {Boolean(wave.calculation_quantity) && (
        <p className="info-note">
          Общее расчётное количество поставки:{' '}
          {decimal((wave.calculation_quantity as Entity).quantity)} шт. Комментарий:{' '}
          {String((wave.calculation_quantity as Entity).comment || '')}
        </p>
      )}
      {Boolean(snapshot.customs_fee_adjustment) && (
        <p className="info-note">
          Таможенный сбор изменён в расчёте:{' '}
          {(((snapshot.customs_fee_adjustment as Entity).rows || []) as Entity[])
            .map(
              (row) =>
                `${String(row.product_group_name)} — ${decimal(row.amount)} ₽ (по профилю ${decimal(row.profile_amount)} ₽)`,
            )
            .join('; ')}
          . Комментарий: {String((snapshot.customs_fee_adjustment as Entity).comment || '')}
        </p>
      )}
      <DataTable<Entity>
        className="calculation-overview"
        rowClassName={(row) => (row.id === 'calculation-summary' ? 'summary-table-row' : '')}
        rows={rows}
        columns={[
          {
            key: 'description',
            label: 'Товар',
            render: (row) =>
              row.isSummary ? (
                <strong>{String(row.description || '')}</strong>
              ) : (
                <span className="calculation-product">
                  <strong>{String(row.description || '')}</strong>
                  <span className="calculation-manufacturer">
                    {String((row.product as Entity | undefined)?.manufacturer || '—')}
                  </span>
                  <small>Арт. {String((row.product as Entity | undefined)?.article || '—')}</small>
                  {Boolean(row.product) && <QuoteTransport row={row.product as Entity} />}
                </span>
              ),
          },
          {
            key: 'supplier_name',
            label: 'Поставщик',
            render: (row) => String(row.supplier_name || '—'),
          },
          {
            key: 'delivery_days',
            label: 'Срок поставки, дней',
            render: (row) => String(row.delivery_days ?? '—'),
          },
          { key: 'quantity', label: 'Кол-во', render: (row) => decimal(row.quantity) },
          ...(['cost', 'sale_total', 'profit'] as const).map((key) => ({
            key,
            label: detailLabels[key].replace(', ₽', ', ₽/шт.'),
            render: (row: Entity) =>
              (row.detail as Entity | undefined)?.[key] == null
                ? '—'
                : metric(
                    row.isSummary
                      ? Number((row.detail as Entity)[key])
                      : Number(row.quantity) > 0
                        ? Number((row.detail as Entity)[key]) / Number(row.quantity)
                        : undefined,
                  ),
          })),
          {
            key: 'profitability_percent',
            label: 'Рентабельность, %',
            render: (row) =>
              metric(displayCalculationMetrics((row.detail || {}) as Entity).profitability_percent),
          },
        ]}
      />
      <h4>Расшифровка каждой позиции за 1 шт.</h4>
      {lines.map((line) => {
        const detail = (line.detail || {}) as Entity;
        const rule = (line.customs_rule || {}) as Entity;
        const expenses = (line.expense_details || {}) as Entity;
        const quote = (line.quote_item || {}) as Entity;
        const perUnit = (value: unknown) =>
          value == null || value === ''
            ? value
            : Number(line.quantity) > 0
              ? Number(value) / Number(line.quantity)
              : undefined;
        const unitDetail = Object.fromEntries(
          Object.entries(detail).map(([key, value]) => [
            key,
            key === 'purchase_foreign' ||
            (detailLabels[key]?.endsWith(', ₽') &&
              !['duty_per_unit', 'customs_fee_per_unit', 'sale_unit_gross'].includes(key))
              ? perUnit(value)
              : value,
          ]),
        );
        return (
          <details key={String(line.line_id)}>
            <summary>
              {String(line.description)} · {decimal(line.quantity)} шт. ·{' '}
              {metric(perUnit(line.total))} ₽/шт.
            </summary>
            {line.sale_unit_price != null && (
              <p className="info-note">
                Цена продажи задана вручную: {decimal(line.sale_unit_price)} ₽ за шт. с НДС.
              </p>
            )}
            <p>
              Закупка: {decimal(quote.unit_price)} {String(line.purchase_currency || '')} × 1 шт. ×
              курс {decimal(detail.exchange_rate)} = {metric(unitDetail.purchase_rub)} ₽ за 1 шт.
            </p>
            <p>
              Пошлина:{' '}
              {rule.type === 'FIXED_GROUP'
                ? `${decimal(rule.value)} ₽ / ${decimal(detail.fixed_group_quantity)} шт. группы`
                : rule.type === 'PERCENTAGE'
                  ? `${metric(unitDetail.customs_base)} ₽ × ${decimal(rule.value)}%`
                  : 'без пошлины'}{' '}
              = {metric(unitDetail.duty)} ₽ за 1 шт.
            </p>
            <DetailPairs
              formulas={{
                'Таможенная стоимость, ₽': 'Закупка в рублях + международная логистика',
                'База ввозного НДС (ННБ), ₽': 'Таможенная стоимость + таможенная пошлина',
                'Ввозной НДС, ₽': 'ННБ × ставка НДС / 100. При вычете в цену до наценки не входит.',
                'НДС продажи, ₽':
                  'Из цены с НДС: сумма × ставка / (100 + ставка). Округление цены вверх входит в налоговую базу.',
                'Таможенная стоимость с пошлиной и ввозным НДС, ₽': 'ННБ + ввозной НДС',
                'Стоимость с пошлиной и невозмещаемым НДС, ₽':
                  'Импорт с вычетом: ННБ. Без вычета: ННБ + ввозной НДС.',
                'Цена до бонуса без НДС, ₽':
                  'Импорт: (таможенная стоимость + пошлина) × коэффициент + расходы + сбор + финансирование; НДС без вычета добавляется отдельно.',
                'База наценки, ₽': 'Импорт: таможенная стоимость + таможенная пошлина',
                'Цена с наценкой, ₽':
                  'База наценки × коэффициент, до добавления перевыставляемых расходов',
                'Логистика РФ — вывоз из аэропорта, ₽':
                  'Общая логистика РФ / количество всей волны',
                'Доставка клиенту — СДЭК и Москва, ₽':
                  '(СДЭК + доставка в Москве) / количество этого расчёта',
                'Логистика внутри РФ всего, ₽': 'Доля вывоза из аэропорта + доля доставки клиенту',
                'Прибавка от наценки, ₽': 'База наценки × (коэффициент − 1)',
                'Валовая прибыль, ₽': 'Продажа без НДС − себестоимость',
                'Рентабельность, %': 'Валовая прибыль / продажа без НДС × 100%',
                'Доходность затрат, %': 'Валовая прибыль / себестоимость × 100%',
                'Денежные затраты на 1 шт., ₽':
                  'Денежные расходы позиции / количество товара. Предоплата клиента из неё не вычитается.',
              }}
              values={Object.fromEntries(
                Object.entries(displayCalculationMetrics(unitDetail)).map(([key, value]) => [
                  key === 'cash_need' ? 'Денежные затраты на 1 шт., ₽' : detailLabels[key] || key,
                  metric(value),
                ]),
              )}
            />
            {Object.keys(expenses).length > 0 && (
              <DetailPairs
                values={Object.fromEntries(
                  Object.entries(expenses).map(([key, value]) => [
                    key + ', ₽/шт.',
                    metric(perUnit(value)),
                  ]),
                )}
              />
            )}
          </details>
        );
      })}
      {allocations.length > 0 && (
        <>
          <h4>Распределение общих расходов</h4>
          <DataTable<Entity>
            rows={allocations.map((row, index) => ({ ...row, id: String(index) }))}
            columns={[
              { key: 'name', label: 'Расход' },
              { key: 'amount', label: 'Всего, ₽', render: (row) => decimal(row.amount) },
              { key: 'method', label: 'Способ' },
              {
                key: 'distribution_quantity',
                label: 'На сколько единиц делится',
                render: (row) => decimal(row.distribution_quantity ?? row.wave_total_quantity),
              },
              {
                key: 'existing_wave_share',
                label: 'На прежние заказы, ₽',
                render: (row) => decimal(row.existing_wave_share),
              },
              {
                key: 'parts',
                label: 'На позиции расчёта, ₽',
                render: (row) =>
                  decimal(
                    Object.values((row.parts || {}) as Entity).reduce<number>(
                      (sum, value) => sum + Number(value),
                      0,
                    ),
                  ),
              },
            ]}
          />
        </>
      )}
      {rates.length > 0 && (
        <p>
          Зафиксированные курсы:{' '}
          {rates
            .map(
              (rate) =>
                `${rate.currency}: ${decimal(rate.management_per_unit)} ₽ за ${decimal(rate.quoted_units)} (${date(rate.date)}, ${rate.source})`,
            )
            .join('; ')}
          .
        </p>
      )}
    </div>
  );
}
