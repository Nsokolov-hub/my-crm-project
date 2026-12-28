import { blocked, RestrictionReview, type Review } from './calculations/RestrictionReview';
import { Copy, Flag, Plus, Save, Trash2, Truck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../app/Auth';
import { Collection } from '../components/Collection';
import { RequestGroupPicker } from '../components/RequestGroupPicker';
import { Badge, Button, DataTable, DetailPairs, ErrorBox, Modal } from '../components/ui';
import { api, ApiError } from '../lib/api';
import { commerceColumns, displayCalculationMetrics } from '../lib/calculations';
import { normalizeLogisticsExpense } from '../lib/logistics';
import { date, decimal, display, label, metric } from '../lib/format';
import { useApi, useCommand, useDirtyProtection } from '../lib/hooks';
import type { Entity, Page } from '../lib/types';
import { waveKindLabel } from '../lib/waves';
import { CalculationBreakdown } from './calculations/CalculationBreakdown';
import { CalculationWarnings, type ProfitabilityWarning } from './calculations/CalculationWarnings';
import { QuoteTransport, TransportSummary } from './calculations/CalculationTransport';
import { SalePriceHistory } from './calculations/SalePriceHistory';
import { WavePickerDialog } from './calculations/WavePicker';
import {
  airportPickup,
  currencyOf,
  detailLabels,
  expenseFromReference,
  moscowDelivery,
  nameOf,
  plainQuantity,
  standardExpenses,
  validMarkup,
  validSalePrice,
  type Expense,
  type PlannedVolumeRow,
  type Rate,
  type Selection,
} from './calculations/model';
import { calculationErrors } from './calculations/validation';

type FixedFeeGroup = { id: string; slug: string; name: string; amount: string };
/** Product groups of the calculation with a fixed customs fee in the profile (73 800 ₽ for columns). */
function fixedFeeGroups(profile: Entity | undefined, rows: Entity[]): FixedFeeGroup[] {
  if (!profile) return [];
  const fees: Record<string, string> = {};
  const rules = (profile.customs_rules || []) as Entity[];
  for (const rule of rules)
    if (rule.type === 'FIXED_GROUP')
      fees[String(rule.product_group_slug)] = String(rule.value ?? '0');
  for (const rule of (profile.customs_fee_overrides || []) as Entity[])
    fees[String(rule.product_group_slug)] = String(rule.amount ?? '0');
  if (
    !rules.some((rule) => rule.product_group_slug === 'equipment') &&
    !('equipment' in fees) &&
    'columns' in fees
  )
    fees.equipment = '72800';
  const result: FixedFeeGroup[] = [];
  for (const row of rows) {
    const slug = String(row.product_group_slug || '');
    const id = String(row.product_group_id || '');
    if (
      slug === 'electronic_access' ||
      !slug ||
      !id ||
      !(slug in fees) ||
      result.some((group) => group.id === id)
    )
      continue;
    result.push({ id, slug, name: String(row.product_group_name || slug), amount: fees[slug] });
  }
  return result;
}

function sumLineValues(
  rows: Entity[],
  getter: (row: Entity) => unknown,
  fallback?: unknown,
): string | undefined {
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
  if (!count)
    return fallback !== null && fallback !== undefined && fallback !== ''
      ? String(fallback)
      : undefined;
  return String(Math.round(sum * 100) / 100);
}

function averageLineValues(rows: Entity[], getter: (row: Entity) => unknown): string | undefined {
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
  if (!count) return undefined;
  return String(Math.round((sum / count) * 100) / 100);
}
type FreightNote = {
  key: string;
  quote: string;
  supplier: string;
  freight: Entity;
  positions: number;
};
function freightExpenseName(note: FreightNote) {
  return `Экстрафрахт — ${note.supplier} (${note.quote})`.slice(0, 120);
}
/**
 * Business remark of 3 November 2026: a note at the right of the calculation, moving with it, while positions of
 * a quote shipped by extra freight are selected. It covers nothing and blocks nothing.
 */
function FreightNotes({
  notes,
  expenses,
  onAdd,
}: {
  notes: FreightNote[];
  expenses: Expense[];
  onAdd: (expense: Expense) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  return (
    <aside
      className={`calculation-side-notes${collapsed ? ' collapsed' : ''}`}
      aria-label="Экстрафрахт"
    >
      <button
        type="button"
        className="side-note-toggle"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((value) => !value)}
      >
        <Truck size={15} /> Экстрафрахт{notes.length > 1 ? ` · ${notes.length}` : ''}
        <span aria-hidden>{collapsed ? '‹' : '›'}</span>
      </button>
      {!collapsed &&
        notes.map((note) => {
          const amount = note.freight.amount
            ? `${decimal(note.freight.amount)} ${String(note.freight.currency || '')}`
            : '';
          const name = freightExpenseName(note);
          const added = expenses.some((expense) => expense.name === name);
          return (
            <div className="side-note" key={note.key}>
              <p>
                <strong>{note.supplier}</strong> отгрузит квоту {note.quote} экстрафрахтом. Выбрано
                позиций: {note.positions}.
              </p>
              {amount && (
                <p className="side-note-amount">
                  Рекомендуем заложить: <b>{amount}</b>
                </p>
              )}
              {Boolean(note.freight.comment) && (
                <p className="side-note-comment">{String(note.freight.comment)}</p>
              )}
              {amount && (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={added}
                  onClick={() =>
                    onAdd({
                      name,
                      amount: String(note.freight.amount),
                      currency: String(note.freight.currency || 'RUB'),
                      method: 'BY_QUANTITY',
                      basis: 'Экстрафрахт поставщика',
                      stage: 'INTERNATIONAL_LOGISTICS',
                      scope: 'REQUEST',
                      calculation_type: 'FIXED',
                      minimum_amount: '0',
                      minimum_currency: 'RUB',
                      include_in_cost: true,
                      include_in_cash: true,
                    })
                  }
                >
                  {added ? 'Добавлено в расходы' : 'Добавить в расходы сделки'}
                </Button>
              )}
            </div>
          );
        })}
    </aside>
  );
}

/** Business remark of 21 October 2026: the quantity of the request position, in packings of the quote. */
function requestedQuantity(row: Entity): string {
  return row.request_packings ? plainQuantity(row.request_packings) : '1';
}

type WaveChooser = {
  value: string;
  wave?: Entity;
  canChange: boolean;
  busy: boolean;
  error: unknown;
  onOpen: () => void;
};

function CalculationEditor({
  request,
  previous,
  initialIds,
  wave,
  onClose,
  onSuccess,
}: {
  request: Entity;
  previous?: Entity;
  initialIds: string[];
  wave?: WaveChooser;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const previousSnapshot = (previous?.snapshot || {}) as Entity;
  const previousInput = (previousSnapshot.input || {}) as Entity;
  const previousSelections = Array.isArray(previousInput.selections)
    ? (previousInput.selections as Entity[])
    : [];
  const previousTerms = (previousInput.payment_terms ||
    previousSnapshot.payment_terms ||
    {}) as Entity;
  const previousAdjustment = (previousInput.internal_adjustment ||
    previousSnapshot.internal_adjustment ||
    {}) as Entity;
  const auth = useAuth();
  const quotes = useApi<Page & { restrictions?: Review }>(
    '/requests/' + request.id + '/quote-items?all=true',
  );
  const initialQuotes = useApi<Page>(null);
  const profiles = useApi<Page>('/profiles?page_size=100');
  const expenseTypes = useApi<Page>('/expense-types?active=true');
  const waveExpenses = useApi<{
    expenses: Entity[] | null;
    source_calculation_id: string | null;
    complete_budget?: boolean;
    wave_version?: number;
    planned_volume?: PlannedVolumeRow[];
  }>(
    request.wave_id
      ? `/requests/${request.id}/wave-expenses?wave=${encodeURIComponent(String(request.wave_id))}`
      : null,
  );
  const command = useCommand();
  const budgetCommand = useCommand();
  const [profileId, setProfileId] = useState(
    String(previousInput.profile_id || previousSnapshot.profile_id || previous?.profile_id || ''),
  );
  const [selections, setSelections] = useState<Record<string, Selection>>(() =>
    Object.fromEntries(
      initialIds.map((id) => {
        const old = previousSelections.find((item) => item.quote_item_id === id);
        const line = ((previousSnapshot.lines || []) as Entity[]).find(
          (item) => item.quote_item_id === id,
        );
        const detail = (line?.detail || {}) as Entity;
        let bonus = String(old?.bonus_coefficient || detail.bonus_coefficient || '1');
        if (
          Number(bonus) === 1 &&
          previousAdjustment.enabled &&
          Number(detail.pre_bonus_sale_net) > 0
        ) {
          bonus = (
            1 +
            Number(detail.internal_bonus || 0) / Number(detail.pre_bonus_sale_net)
          ).toFixed(6);
        }
        return [
          id,
          {
            quote_item_id: id,
            ...(old?.quantity ? { quantity: plainQuantity(old.quantity) } : {}),
            markup_coefficient: String(old?.markup_coefficient || '1.5'),
            ...(old || line ? { bonus_coefficient: bonus } : {}),
            ...(old?.sale_unit_price != null || line?.sale_unit_price != null
              ? { sale_unit_price: plainQuantity(old?.sale_unit_price ?? line?.sale_unit_price) }
              : {}),
          },
        ];
      }),
    ),
  );
  const [bulkMarkup, setBulkMarkup] = useState('1.5');
  const [expenses, setExpenses] = useState<Expense[]>(() =>
    Array.isArray(previousInput.expenses)
      ? (previousInput.expenses as Entity[]).map(expenseFromReference)
      : [],
  );
  const [hydratedProfileId, setHydratedProfileId] = useState('');
  const [expenseTypeId, setExpenseTypeId] = useState('');
  const [prepayment, setPrepayment] = useState(String(previousTerms.prepayment_percent || '100'));
  const [deferred, setDeferred] = useState(String(previousTerms.deferred_percent || '0'));
  const [deferredDays, setDeferredDays] = useState(String(previousTerms.deferred_days || '0'));
  const [deferredStart, setDeferredStart] = useState(
    String(previousTerms.deferred_start_event || ''),
  );
  const [serviceFeePercent, setServiceFeePercent] = useState(
    String(previousAdjustment.service_fee_percent || '0'),
  );
  // Business remark of 21 October 2026: a client in Belarus is sold to with VAT 0 %, without VAT deduction.
  const belarus = Boolean(request.client_in_belarus);
  const [vatDeductible, setVatDeductible] = useState(
    !belarus && Boolean(previousInput.vat_deductible ?? previousSnapshot.vat_deductible ?? true),
  );
  const [deliveryDays, setDeliveryDays] = useState(
    String(
      (Object.prototype.hasOwnProperty.call(previousInput, 'delivery_days')
        ? previousInput.delivery_days
        : previousSnapshot.delivery_days) ?? '',
    ),
  );
  const [divideWaveExpenses, setDivideWaveExpenses] = useState(
    previousInput.divide_wave_expenses !== false,
  );
  const [deliveryRequired, setDeliveryRequired] = useState(
    Boolean(previousInput.delivery_required ?? true),
  );
  const [deliveryCity, setDeliveryCity] = useState(String(previousInput.delivery_city || ''));
  const [calculationQuantity, setCalculationQuantity] = useState(() =>
    plainQuantity(
      previousInput.calculation_quantity ??
        (Array.isArray(previousInput.planned_volume) && previousInput.planned_volume.length
          ? (previousSnapshot.wave_distribution as Entity | undefined)?.total_quantity
          : ''),
    ),
  );
  const [plannedComment, setPlannedComment] = useState(
    String(previousInput.planned_volume_comment || ''),
  );
  // Business remark of 3 November 2026: the fixed customs fee of a group (73 800 ₽ for columns) for this calculation.
  const [customsFees, setCustomsFees] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      (Array.isArray(previousInput.customs_fees)
        ? (previousInput.customs_fees as Entity[])
        : []
      ).map((row) => [String(row.product_group_id), plainQuantity(row.amount)]),
    ),
  );
  const [customsFeeComment, setCustomsFeeComment] = useState(
    String(previousInput.customs_fee_comment || ''),
  );
  const tariffs = useApi<Page>('/delivery-tariffs');
  const [preview, setPreview] = useState<Entity>();
  const [showDetails, setShowDetails] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [saveAttempted, setSaveAttempted] = useState(false);
  const autoCalculate = useRef<() => void>(() => {});
  const currentSignature = useRef('');
  const dirty = Boolean(
    profileId ||
    Object.keys(selections).length ||
    expenses.length ||
    prepayment !== '100' ||
    deferred !== '0' ||
    deferredDays !== '0' ||
    deferredStart ||
    Number(serviceFeePercent) > 0 ||
    vatDeductible ||
    deliveryDays,
  );
  useDirtyProtection(dirty);
  const rows = [...(initialQuotes.data?.items || []), ...(quotes.data?.items || [])].filter(
    (row, index, all) => all.findIndex((candidate) => candidate.id === row.id) === index,
  );
  const review = quotes.data?.restrictions;
  const selectable = rows.filter((row) => !blocked(row));
  const selectedRows = selectable.filter((row) => selections[row.id]);
  const selectedSources = selectedRows.map((row) => row.source_request_item_id).filter(Boolean);
  const multipleOffers = new Set(selectedSources).size < selectedSources.length;
  // Business remark of 3 November 2026: quotes the supplier ships by extra freight, among the selected positions.
  const freightNotes = Object.values(
    selectedRows.reduce<Record<string, FreightNote>>((notes, row) => {
      const freight = row.extra_freight as Entity | null | undefined;
      if (!freight) return notes;
      const key = String(row.quote_sheet_id || row.quote_id || row.id);
      notes[key] = notes[key] || {
        key,
        quote: String(row.quote_number || ''),
        supplier: String(row.supplier_name || 'Поставщик'),
        freight,
        positions: 0,
      };
      notes[key].positions += 1;
      return notes;
    }, {}),
  );
  useEffect(() => {
    setSelections((current) => {
      let changed = false;
      const next = { ...current };
      for (const row of [...(initialQuotes.data?.items || []), ...(quotes.data?.items || [])]) {
        if (next[row.id] && blocked(row)) {
          delete next[row.id];
          changed = true;
          continue;
        }
        if (next[row.id] && next[row.id].quantity === undefined) {
          next[row.id] = {
            ...next[row.id],
            quantity: requestedQuantity(row),
          };
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [quotes.data, initialQuotes.data]);

  const neededCurrencies = [
    ...new Set(
      [
        ...selectedRows.map(currencyOf),
        ...expenses.flatMap((expense) => [
          expense.calculation_type === 'PERCENTAGE' ? '' : expense.currency,
          Number(expense.minimum_amount) > 0 ? expense.minimum_currency : '',
        ]),
      ].filter((code) => code && code !== 'RUB'),
    ),
  ];
  const profileOptions =
    profiles.data?.items.filter(
      (profile) =>
        profile.status === 'published' &&
        (profile.definition as Entity | undefined)?.methodology === 'itemized_v2',
    ) || [];
  const selectedProfile = profileOptions.find((profile) => profile.id === profileId);
  const hasImportSelections = selectedRows.some(
    (row) => !row.calculation_type || row.calculation_type === 'IMPORT',
  );
  const profileHydrationKey = `${profileId}:${hasImportSelections}`;
  useEffect(() => {
    if (
      !selectedProfile ||
      hydratedProfileId === profileHydrationKey ||
      waveExpenses.loading ||
      quotes.loading
    )
      return;
    const defaults = (((selectedProfile.definition as Entity).default_expenses || []) as Entity[])
      .map(normalizeLogisticsExpense)
      .filter((expense) => hasImportSelections || expense.scope === 'REQUEST');
    const shared = hasImportSelections
      ? waveExpenses.data?.expenses?.map(normalizeLogisticsExpense)
      : undefined;
    const previousExpenses =
      Array.isArray(previousInput.expenses) &&
      profileId ===
        String(
          previousInput.profile_id || previousSnapshot.profile_id || previous?.profile_id || '',
        )
        ? (previousInput.expenses as Entity[]).map(normalizeLogisticsExpense)
        : undefined;
    const requestExpenses = (previousExpenses || defaults).filter((row) => row.scope === 'REQUEST');
    setExpenses(
      (shared === null || shared === undefined
        ? previousExpenses || defaults
        : waveExpenses.data?.source_calculation_id || waveExpenses.data?.complete_budget
          ? [...shared, ...requestExpenses]
          : [
              ...defaults.filter(
                (row) => row.scope !== 'REQUEST' && row.stage !== 'INTERNATIONAL_LOGISTICS',
              ),
              ...requestExpenses,
              ...shared,
            ]
      ).map(expenseFromReference),
    );
    setHydratedProfileId(profileHydrationKey);
  }, [
    selectedProfile,
    profileId,
    hydratedProfileId,
    waveExpenses.loading,
    waveExpenses.data,
    quotes.loading,
    hasImportSelections,
    profileHydrationKey,
    previousInput.expenses,
    previousInput.profile_id,
    previousSnapshot.profile_id,
    previous?.profile_id,
  ]);
  const profileRates = ((selectedProfile?.definition as Entity | undefined)?.exchange_rates ||
    []) as Rate[];
  const serverError = command.error instanceof ApiError ? command.error : undefined;
  const serverSelectionIndex = Number(serverError?.field?.match(/^selections\.(\d+)/)?.[1]);
  const serverSelectionId = Number.isInteger(serverSelectionIndex)
    ? Object.values(selections)[serverSelectionIndex]?.quote_item_id
    : undefined;
  const volumeVisible = hasImportSelections;
  const volumeShown = Boolean(request.wave_id) && volumeVisible && divideWaveExpenses;
  const volumeChanged = calculationQuantity.trim() !== '';
  const volumeErrors =
    volumeShown && volumeChanged
      ? [
          ...(/^\d+$/.test(calculationQuantity) && Number(calculationQuantity) > 0
            ? []
            : ['Укажите положительное целое расчётное количество']),
          ...(plannedComment.trim().length >= 3
            ? []
            : ['Укажите причину изменения расчётного количества']),
        ]
      : [];
  const feeGroups = fixedFeeGroups(
    selectedProfile?.definition as Entity | undefined,
    selectedRows.filter((row) => !row.calculation_type || row.calculation_type === 'IMPORT'),
  );
  const feeValue = (group: FixedFeeGroup) => customsFees[group.id] ?? plainQuantity(group.amount);
  const feesChanged = feeGroups.some((group) => Number(feeValue(group)) !== Number(group.amount));
  const feeErrors = [
    ...feeGroups
      .filter((group) => !/^\d+([.,]\d{1,2})?$/.test(feeValue(group).trim()))
      .map((group) => `Таможенный сбор «${group.name}»: укажите сумму в рублях, 0 или больше.`),
    ...(feesChanged && customsFeeComment.trim().length < 3
      ? ['Таможенный сбор изменён: укажите комментарий — без него сбор не сохраняется.']
      : []),
  ];
  const errors = [
    ...calculationErrors({
      waveId: request.wave_id,
      rows: selectedRows,
      selections,
      waveExpenses: { loading: waveExpenses.loading, error: waveExpenses.error },
      profileId,
      profileReady: hydratedProfileId === profileHydrationKey,
      profile: selectedProfile?.definition as Record<string, unknown> | undefined,
      canReadReward: auth.can('finance.reward.read'),
      currencies: neededCurrencies,
      rates: profileRates,
      expenses,
      prepayment,
      deferred,
      deferredDays,
      deferredStart,
      deliveryDays,
      serviceFeePercent,
    }),
    ...volumeErrors,
    ...feeErrors,
  ];
  function invalidate() {
    setPreview(undefined);
    command.setError(undefined);
  }
  function close() {
    if (!dirty || window.confirm('Расчёт не записан. Закрыть форму?')) onClose();
  }
  function selectQuotes(ids: string[], checked: boolean, only = false) {
    const eligible = new Map(selectable.map((row) => [row.id, row]));
    setSelections((current) => {
      const next = only ? ({} as Record<string, Selection>) : { ...current };
      for (const id of ids) {
        const row = eligible.get(id);
        if (!row) continue;
        if (checked) {
          next[id] = current[id] || {
            quote_item_id: id,
            quantity: requestedQuantity(row),
            markup_coefficient: '1.5',
          };
        } else delete next[id];
      }
      return next;
    });
    invalidate();
  }
  async function calculate(save = false, quiet = false) {
    if (!quiet) setAttempted(true);
    if (save) setSaveAttempted(true);
    if (errors.length || (save && !preview) || (save && deliveryDays === '')) return;
    const submittedSignature = inputSignature;
    try {
      const result = await command.run<Entity>(
        '/requests/' + request.id + '/calculations' + (save ? '' : '/preview'),
        {
          request_version: request.version,
          profile_id: profileId,
          selections: Object.values(selections),
          rates: [],
          expenses,
          vat_deductible: vatDeductible,
          delivery_required: deliveryRequired,
          delivery_city: deliveryCity || null,
          ...(divideWaveExpenses ? {} : { divide_wave_expenses: false }),
          ...(volumeShown && volumeChanged
            ? {
                calculation_quantity: calculationQuantity,
                planned_volume_comment: plannedComment.trim(),
              }
            : {}),
          ...(feesChanged
            ? {
                customs_fees: feeGroups.map((group) => ({
                  product_group_id: group.id,
                  amount: feeValue(group).trim().replace(',', '.'),
                })),
                customs_fee_comment: customsFeeComment.trim(),
              }
            : {}),
          ...(deliveryDays !== '' ? { delivery_days: Number(deliveryDays) } : {}),
          ...(save && preview && ((preview.snapshot || preview) as Entity).wave_distribution
            ? {
                expected_wave_digest: (
                  ((preview.snapshot || preview) as Entity).wave_distribution as Entity
                ).digest,
              }
            : {}),
          payment_terms: {
            prepayment_percent: prepayment,
            deferred_percent: deferred,
            deferred_days: deferredDays,
            ...(deferredStart ? { deferred_start_event: deferredStart } : {}),
          },
          ...(auth.can('finance.reward.read')
            ? {
                internal_adjustment: {
                  enabled: Number(serviceFeePercent) > 0,
                  type: 'PERCENTAGE',
                  value: '0',
                  service_fee_percent: serviceFeePercent,
                },
              }
            : {}),
          // Business remark of 22 October 2026: any saved calculation may be copied; the copy continues the
          // numbering of the request's versions from the latest one.
          ...(previous ? { copy_of_id: previous.id } : {}),
          ...(save && preview
            ? { previous_id: ((preview.snapshot || preview) as Entity).base_version_id || null }
            : {}),
        },
        'POST',
        true,
      );
      if (save && result) onSuccess();
      else if (result && submittedSignature === currentSignature.current) setPreview(result);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'WAVE_CHANGED') {
        setPreview(undefined);
        setHydratedProfileId('');
        waveExpenses.refresh();
      }
      /* Сохраняем ввод, сообщение показывает ErrorBox. */
    }
  }
  autoCalculate.current = () => {
    void calculate(false, true);
  };
  const inputSignature = JSON.stringify({
    profileId,
    selections,
    expenses,
    prepayment,
    deferred,
    deferredDays,
    deferredStart,
    serviceFeePercent,
    vatDeductible,
    deliveryDays,
    deliveryRequired,
    deliveryCity,
    divideWaveExpenses,
    calculationQuantity: volumeShown && volumeChanged ? calculationQuantity : null,
    plannedComment: volumeShown && volumeChanged ? plannedComment.trim() : '',
    customsFees: feesChanged ? customsFees : null,
    customsFeeComment: feesChanged ? customsFeeComment.trim() : '',
    requestVersion: request.version,
    waveId: request.wave_id,
    selectedRows: selectedRows.map((row) => row.id),
  });
  currentSignature.current = inputSignature;
  const autoReady = !preview && !command.busy && !command.error && errors.length === 0;
  useEffect(() => {
    if (!autoReady) return;
    const timer = window.setTimeout(() => autoCalculate.current(), 450);
    return () => window.clearTimeout(timer);
  }, [autoReady, inputSignature]);
  const snapshot = (preview?.snapshot || preview) as Record<string, unknown> | undefined;
  const outputLines = (snapshot?.lines || []) as Entity[];
  const waveDistribution = (snapshot?.wave_distribution || {}) as Entity;
  const offeredQuantity =
    waveDistribution.offered_quantity ??
    outputLines.reduce((sum, line) => sum + Number(line.quantity || 0), 0);
  const totals = snapshot?.totals as Record<string, unknown> | undefined;
  const resultLabels: Record<string, string> = {
    purchase_rub: 'Закупка, ₽',
    international_logistics: 'Международная логистика, ₽',
    domestic_logistics: detailLabels.domestic_logistics,
    client_delivery: detailLabels.client_delivery,
    domestic_logistics_total: detailLabels.domestic_logistics_total,
    duty: 'Пошлина, ₽',
    customs_fee: 'Таможенный сбор, ₽',
    customs_base: 'Таможенная стоимость, ₽',
    import_vat_base: 'База ввозного НДС (ННБ), ₽',
    import_vat: 'Ввозной НДС, ₽',
    clean_cost: 'Стоимость с пошлиной и невозмещаемым НДС, ₽',
    markup_base: detailLabels.markup_base,
    cost_after_markup: detailLabels.cost_after_markup,
    cash_need: 'Денежные затраты на заказ, ₽',
    general_expenses: 'Общие расходы, ₽',
    cost: 'Себестоимость, ₽',
    sale_net: 'Продажа без НДС, ₽',
    sale_tax: 'НДС продажи, ₽',
    sale_total: 'Цена продажи, ₽',
    profit: 'Валовая прибыль, ₽',
    total: 'Итого, ₽',
    profitability_percent: 'Рентабельность, %',
    cost_profitability_percent: 'Доходность затрат, %',
    customs_fee_1: 'Сбор 1 — обычные товары, ₽',
    customs_fee_2: 'Сбор 2 — колонки, ₽',
  };
  return (
    <Modal
      title={
        (previous
          ? `Копия расчёта ${String(previous.calculation_number || previous.selection_label || '')}`
          : 'Новый расчёт') + (request.client_name ? ` · ${String(request.client_name)}` : '')
      }
      description={`ИНН: ${String(request.client_tax_id || '—')}`}
      wide
      className="calculation-modal"
      onClose={close}
    >
      <form
        noValidate
        className={
          review || freightNotes.length || selectedRows.length
            ? 'calculation-with-notes'
            : undefined
        }
        onSubmit={(event) => {
          event.preventDefault();
          void calculate(false);
        }}
      >
        <div className="form-body calculation-editor">
          {/* Business remark of 11 November 2026: the buyer and the wave on top of the calculation. */}
          <div className="calculation-head">
            <dl>
              <div>
                <dt>Покупатель</dt>
                <dd>{String(request.client_name || '—')}</dd>
              </div>
              <div>
                <dt>Заявка</dt>
                <dd>
                  №{String(request.number || '')}
                  {request.title ? ` · ${String(request.title)}` : ''}
                </dd>
              </div>
            </dl>
            {wave && (
              <div className="field calculation-wave">
                <span>Волна расчёта</span>
                <Button
                  type="button"
                  variant="secondary"
                  aria-label="Волна расчёта"
                  value={wave.value}
                  disabled={wave.busy}
                  title={
                    !wave.canChange
                      ? 'Просмотр волн; изменение требует права waves.write'
                      : undefined
                  }
                  onClick={wave.onOpen}
                >
                  {wave.wave
                    ? `${waveKindLabel(wave.wave)} · ${String(wave.wave.number)}`
                    : 'Выбрать волну'}
                </Button>
                {wave.wave && (
                  <small>
                    {String(wave.wave.supplier_name || 'Поставщик не указан')}
                    {wave.wave.archived ? ' · в архиве' : ''}
                  </small>
                )}
              </div>
            )}
          </div>
          {wave && <ErrorBox error={wave.error} />}
          <div className="info-note">
            Источник: квоты заявки №{String(request.number || '')}. Основание версии:
            {previous
              ? ' последняя сохранённая версия'
              : ' определяется автоматически при сохранении'}
            . Волна сохраняется в заявке сразу: расходы и плановый объём пересчитаются по ней.
          </div>
          <ErrorBox
            error={
              command.error ||
              quotes.error ||
              initialQuotes.error ||
              profiles.error ||
              expenseTypes.error
            }
          />
          {(attempted || Object.keys(selections).length > 0) && errors.length > 0 && (
            <div className="validation-summary" role="alert">
              <strong>Расчёт пока нельзя выполнить:</strong>
              <ul>
                {errors.map((error, index) => (
                  <li key={index}>{error}</li>
                ))}
              </ul>
            </div>
          )}
          <label className="field calculation-profile">
            Профиль расчёта
            <select
              value={profileId}
              aria-invalid={(attempted && !profileId) || serverError?.field === 'profile_id'}
              onChange={(event) => {
                setProfileId(event.target.value);
                const profile = profileOptions.find((option) => option.id === event.target.value);
                const defaults = (profile?.definition as Entity | undefined)?.default_expenses;
                setExpenses(
                  Array.isArray(defaults)
                    ? defaults.map((row) => expenseFromReference(row as Entity))
                    : [],
                );
                invalidate();
              }}
            >
              <option value="">Выберите утверждённый профиль</option>
              {profileOptions.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {label(profile)} · {date(profile.effective_from)}
                </option>
              ))}
            </select>
            {!profileOptions.length && !profiles.loading && (
              <small>Нужен опубликованный профиль с методикой itemized_v2.</small>
            )}
          </label>
          <section className="calculation-section">
            <label className="calculation-internal-toggle">
              <input
                type="checkbox"
                checked={vatDeductible}
                disabled={belarus}
                onChange={(event) => {
                  setVatDeductible(event.target.checked);
                  invalidate();
                }}
              />{' '}
              Расчёт с вычетом НДС
            </label>
            {belarus ? (
              <p className="info-note">
                Клиент находится в Республике Беларусь: продажа с НДС 0 % (Приложение № 18 к
                Договору о ЕАЭС), расчёт с вычетом НДС недоступен. КП и счёт выйдут с НДС 0 % и
                надписью об основании.
              </p>
            ) : (
              <p className="muted">
                При вычете ввозной НДС исключается из себестоимости и цены продажи. В потребности в
                средствах он сохраняется.
              </p>
            )}
            <label className="field">
              Общий срок поставки, дней
              <input
                type="number"
                min="0"
                max="3650"
                step="1"
                aria-label="Общий срок поставки, дней"
                required
                aria-invalid={
                  (saveAttempted && deliveryDays === '') || serverError?.field === 'delivery_days'
                }
                value={deliveryDays}
                placeholder="Укажите срок"
                onChange={(event) => {
                  setDeliveryDays(event.target.value);
                  invalidate();
                }}
              />
              {saveAttempted && deliveryDays === '' ? (
                <small className="field-error">Проверьте и укажите общий срок поставки.</small>
              ) : (
                <small>
                  Этот срок попадёт в КП. Проверьте его сами: сроки квот сюда не подставляются
                  {selectedRows.length
                    ? ` (самый долгий срок выбранных квот — ${Math.max(
                        ...selectedRows.map((row) => Number(row.delivery_days || 0)),
                      )} дн.)`
                    : ''}
                  .
                </small>
              )}
            </label>
            <label className="calculation-internal-toggle">
              <input
                type="checkbox"
                checked={!deliveryRequired}
                onChange={(e) => {
                  setDeliveryRequired(!e.target.checked);
                  invalidate();
                }}
              />{' '}
              Доставка не требуется
            </label>
            {deliveryRequired && (
              <label className="field">
                Город доставки — СДЭК ТМ-35, до 15 кг
                <select
                  value={deliveryCity}
                  onChange={(e) => {
                    setDeliveryCity(e.target.value);
                    invalidate();
                  }}
                >
                  <option value="">Определить по юридическому адресу клиента</option>
                  {tariffs.data?.items.map((row) => (
                    <option key={row.id} value={String(row.city)}>
                      {String(row.city)} — {decimal(row.amount)} ₽ + НДС
                    </option>
                  ))}
                </select>
                <small>Если город не распознан, выберите его вручную.</small>
              </label>
            )}
          </section>
          <section className="calculation-section">
            <div className="section-heading">
              <div>
                <h3>Выбранные квоты и количества</h3>
                <p>
                  Цена указана за одну фасовку. Количество подставлено из заявки (в фасовках квоты),
                  его можно изменить; оно не ограничено количеством квоты. Цену продажи с НДС можно
                  задать вручную — итоги и рентабельность пересчитаются.
                </p>
              </div>
              <span className="selection-count">Выбрано: {Object.keys(selections).length}</span>
            </div>
            <div className="calculation-summary" aria-live="polite">
              <span>
                Итого с НДС: <strong>{metric(totals?.total)} ₽</strong>
              </span>
              {auth.can('finance.profit.read') && (
                <span>
                  Рентабельность расчёта:{' '}
                  <strong>
                    {metric(displayCalculationMetrics(totals || {}).profitability_percent)} %
                  </strong>
                </span>
              )}
              {auth.can('finance.reward.read') && Number(totals?.internal_bonus) > 0 && (
                <span>
                  Бонус: <strong>{metric(totals?.internal_bonus)} ₽</strong>
                </span>
              )}
            </div>
            <RequestGroupPicker
              rows={selectable}
              selected={(id) => Boolean(selections[id])}
              onChange={selectQuotes}
              countLabel="квот"
            />
            {multipleOffers && (
              <p className="info-note">
                Выбрано несколько квот для одной позиции заявки. Проверьте, какие предложения должны
                войти в расчёт.
              </p>
            )}
            <TransportSummary rows={selectedRows} />
            <DataTable<Entity>
              className="calculation-positions"
              rows={rows}
              rowClassName={(row) => (selections[row.id] ? 'selected-table-row' : '')}
              columns={[
                {
                  key: '__selection',
                  sortable: false,
                  label: (
                    <label className="calculation-select-all">
                      <input
                        type="checkbox"
                        aria-label="Выбрать все квоты"
                        title="Выбрать все квоты"
                        disabled={!selectable.length}
                        checked={
                          selectable.length > 0 &&
                          selectable.every((row) => Boolean(selections[row.id]))
                        }
                        onChange={(event) => {
                          selectQuotes(
                            selectable.map((row) => row.id),
                            event.target.checked,
                          );
                        }}
                      />
                      <span>Выбрать все квоты</span>
                    </label>
                  ),
                  render: (row) => (
                    <input
                      type="checkbox"
                      aria-label={'Выбрать ' + nameOf(row)}
                      disabled={blocked(row)}
                      title={blocked(row) ? 'Запрет по CAS' : undefined}
                      checked={!blocked(row) && Boolean(selections[row.id])}
                      onChange={(event) => selectQuotes([row.id], event.target.checked)}
                    />
                  ),
                },
                {
                  key: 'nomenclature_name',
                  label: 'Товар',
                  render: (row) => (
                    <span className="calculation-product">
                      <strong>
                        {nameOf(row)}
                        {Boolean(row.last_calculation) && (
                          <Flag
                            className="calculated-flag"
                            size={12}
                            aria-label="Расчёт уже записан"
                            role="img"
                          >
                            <title>
                              {`Уже записан расчёт ${String(
                                (row.last_calculation as Entity).number || '',
                              )} от ${date((row.last_calculation as Entity).created_at)}`}
                            </title>
                          </Flag>
                        )}
                      </strong>
                      <span className="calculation-manufacturer">
                        {String(row.manufacturer || '—')}
                      </span>
                      <small>
                        {String(row.rfq_group ? 'Группа отправки: ' + row.rfq_group + ' · ' : '')}
                        {String(row.product_group_name || '')} · {String(row.packing_name || '')} ·
                        Арт. {String(row.article || '—')}
                      </small>
                      <small>
                        {decimal(row.unit_price)} {currencyOf(row)} за шт. · Срок:{' '}
                        {String(row.delivery_days ?? '—')} дней
                      </small>
                      {Boolean(selections[row.id]) && <QuoteTransport row={row} />}
                      {row.id === serverSelectionId && (
                        <small className="field-error">{serverError?.message}</small>
                      )}
                      {Boolean(row.expired) && <small className="field-error">Цена истекла</small>}
                    </span>
                  ),
                },
                {
                  key: 'supplier_name',
                  label: 'Поставщик',
                  render: (row) => String(row.supplier_name || '—'),
                },
                {
                  key: 'quantity',
                  label: 'Кол-во, шт.',
                  sortable: false,
                  render: (row) =>
                    selections[row.id] ? (
                      <input
                        className="calculation-markup"
                        inputMode="numeric"
                        aria-label={'Количество ' + nameOf(row)}
                        value={selections[row.id].quantity ?? ''}
                        aria-invalid={
                          attempted &&
                          (!Number.isInteger(Number(selections[row.id].quantity)) ||
                            Number(selections[row.id].quantity) <= 0)
                        }
                        onChange={(event) => {
                          setSelections((current) => ({
                            ...current,
                            [row.id]: { ...current[row.id], quantity: event.target.value },
                          }));
                          invalidate();
                        }}
                      />
                    ) : (
                      '1'
                    ),
                },
                {
                  key: 'markup',
                  label: 'Наценка',
                  sortable: false,
                  render: (row) =>
                    selections[row.id] ? (
                      <input
                        className="calculation-markup"
                        aria-label={'Наценка ' + nameOf(row)}
                        aria-invalid={
                          attempted && !validMarkup(selections[row.id].markup_coefficient)
                        }
                        inputMode="decimal"
                        value={selections[row.id].markup_coefficient}
                        onChange={(event) => {
                          setSelections((current) => ({
                            ...current,
                            [row.id]: {
                              ...current[row.id],
                              markup_coefficient: event.target.value.replace(',', '.'),
                            },
                          }));
                          invalidate();
                        }}
                      />
                    ) : (
                      '—'
                    ),
                },
                {
                  key: 'sale_unit_price',
                  label: 'Цена за шт. с НДС, ₽',
                  sortable: false,
                  render: (row) => {
                    const selection = selections[row.id];
                    if (!selection) return '—';
                    const manual = selection.sale_unit_price !== undefined;
                    const line = outputLines.find((entry) => entry.quote_item_id === row.id);
                    return (
                      <span className="calculation-sale-price">
                        <input
                          className="calculation-markup"
                          inputMode="decimal"
                          aria-label={'Цена продажи за шт. ' + nameOf(row)}
                          aria-invalid={manual && !validSalePrice(selection.sale_unit_price!)}
                          value={selection.sale_unit_price ?? plainQuantity(line?.unit_price)}
                          placeholder="По расчёту"
                          title="Цена за одну фасовку с НДС, в рублях. Очистите поле, чтобы вернуть расчётную цену."
                          onChange={(event) => {
                            const value = event.target.value.replace(/\s/g, '').replace(',', '.');
                            setSelections((current) => {
                              const next = { ...current[row.id] };
                              if (value) next.sale_unit_price = value;
                              else delete next.sale_unit_price;
                              return { ...current, [row.id]: next };
                            });
                            invalidate();
                          }}
                        />
                        {manual && (
                          <>
                            <small>Задана вручную</small>
                            <button
                              type="button"
                              className="text-link"
                              aria-label={'Вернуть расчётную цену ' + nameOf(row)}
                              onClick={() => {
                                setSelections((current) => {
                                  const next = { ...current[row.id] };
                                  delete next.sale_unit_price;
                                  return { ...current, [row.id]: next };
                                });
                                invalidate();
                              }}
                            >
                              Вернуть расчётную
                            </button>
                          </>
                        )}
                      </span>
                    );
                  },
                },
                {
                  key: 'sale_amount',
                  label: 'Сумма, ₽',
                  render: (row) =>
                    metric(outputLines.find((line) => line.quote_item_id === row.id)?.total),
                },
                ...(auth.can('finance.profit.read')
                  ? [
                      {
                        key: 'profitability_percent',
                        label: 'Рентабельность',
                        render: (row: Entity) => {
                          const line = outputLines.find((entry) => entry.quote_item_id === row.id);
                          const detail = displayCalculationMetrics((line?.detail || {}) as Entity);
                          return (
                            <span className="calculation-product">
                              <strong>{metric(detail.profitability_percent)} %</strong>
                              <small>
                                {metric(
                                  line && detail.profit != null
                                    ? Number(detail.profit) / Number(line.quantity)
                                    : undefined,
                                )}{' '}
                                ₽ / шт.
                              </small>
                            </span>
                          );
                        },
                      },
                    ]
                  : []),
                ...(auth.can('finance.reward.read')
                  ? [
                      {
                        key: 'bonus',
                        label: 'Бонус',
                        sortable: false,
                        render: (row: Entity) => {
                          if (!selections[row.id]) return '—';
                          const coefficient =
                            selections[row.id].bonus_coefficient ||
                            String(
                              (selectedProfile?.definition as Entity | undefined)
                                ?.default_bonus_coefficient || '1',
                            );
                          const line = outputLines.find((entry) => entry.quote_item_id === row.id);
                          const bonus = ((line?.detail || {}) as Entity).internal_bonus;
                          return (
                            <span className="calculation-bonus">
                              <input
                                className="calculation-markup"
                                inputMode="decimal"
                                aria-label={'Бонус ' + nameOf(row)}
                                value={coefficient}
                                onChange={(event) => {
                                  setSelections((current) => ({
                                    ...current,
                                    [row.id]: {
                                      ...current[row.id],
                                      bonus_coefficient: event.target.value.replace(',', '.'),
                                    },
                                  }));
                                  invalidate();
                                }}
                              />
                              {Number(coefficient) > 1 && bonus != null && line && (
                                <small
                                  title={`Бонус за ${decimal(line.quantity)} шт.: ${metric(
                                    Number(bonus) / Number(line.quantity),
                                  )} ₽ за штуку`}
                                >
                                  {metric(bonus)} ₽
                                </small>
                              )}
                            </span>
                          );
                        },
                      },
                    ]
                  : []),
              ]}
            />
            <div className="calculation-bulk-markup">
              <label>
                Наценка выбранным{' '}
                <input
                  inputMode="decimal"
                  value={bulkMarkup}
                  onChange={(event) => setBulkMarkup(event.target.value.replace(',', '.'))}
                />
              </label>
              <Button
                type="button"
                variant="secondary"
                disabled={!Object.keys(selections).length || !validMarkup(bulkMarkup)}
                onClick={() => {
                  setSelections((current) =>
                    Object.fromEntries(
                      Object.entries(current).map(([id, selection]) => [
                        id,
                        { ...selection, markup_coefficient: bulkMarkup },
                      ]),
                    ),
                  );
                  invalidate();
                }}
              >
                Применить
              </Button>
            </div>
          </section>
          {volumeVisible && (
            <section className="calculation-section planned-volume-section" id="planned-volume">
              <div className="section-heading">
                <div>
                  <h3>Расчётное количество поставки</h3>
                  <p>
                    Общие расходы волны распределяются между всеми товарными группами по одному
                    расчётному объёму.
                  </p>
                </div>
              </div>
              {!request.wave_id ? (
                <p className="info-note">Выберите волну расчёта вверху окна.</p>
              ) : waveExpenses.loading ? (
                <p className="muted">Загрузка данных волны…</p>
              ) : (
                <>
                  {!divideWaveExpenses && (
                    <p className="info-note">
                      Включено «Не делить расходы»: все расходы волны учитываются в этом расчёте.
                    </p>
                  )}
                  <label className="field">
                    Делить расходы на, шт.
                    <input
                      aria-label="Расчётное количество поставки"
                      inputMode="numeric"
                      disabled={!divideWaveExpenses}
                      value={calculationQuantity}
                      placeholder="Автоматически по составу волны"
                      aria-invalid={Boolean(
                        serverError?.field === 'calculation_quantity' ||
                        (attempted && volumeErrors.length > 0),
                      )}
                      onChange={(event) => {
                        setCalculationQuantity(event.target.value.replace(/\s/g, ''));
                        invalidate();
                      }}
                    />
                  </label>
                  <small className="muted">
                    Укажите общий объём поставки, например 10 шт., для стандартных образцов и
                    реактивов вместе. Пустое поле использует объём волны автоматически.
                  </small>
                  {preview && divideWaveExpenses && (
                    <p className="info-note">
                      База распределения общих расходов волны:{' '}
                      <strong>{decimal(waveDistribution.total_quantity || 0)} шт.</strong> В КП{' '}
                      {decimal(offeredQuantity)} шт.
                    </p>
                  )}
                  {volumeShown && volumeChanged && (
                    <>
                      <label className="field">
                        Комментарий к расчётному количеству
                        <textarea
                          value={plannedComment}
                          required
                          aria-invalid={Boolean(
                            (attempted && plannedComment.trim().length < 3) ||
                            serverError?.field === 'planned_volume_comment',
                          )}
                          placeholder="Например: ожидаемая поставка всего на 10 шт."
                          onChange={(event) => {
                            setPlannedComment(event.target.value);
                            invalidate();
                          }}
                        />
                        <small>Укажите причину изменения объёма.</small>
                      </label>
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => {
                          setCalculationQuantity('');
                          setPlannedComment('');
                          invalidate();
                        }}
                      >
                        Вернуть автоматический объём
                      </Button>
                    </>
                  )}
                  {(serverError?.field === 'calculation_quantity' ||
                    serverError?.field?.startsWith('planned_volume')) && (
                    <p className="field-error">{serverError.message}</p>
                  )}
                </>
              )}
              {feeGroups.length > 0 && (
                <div className="customs-fee-adjustment">
                  <h4>Таможенный сбор в этом расчёте</h4>
                  <p className="muted">
                    Фиксированный сбор по профилю делится между позициями группы в волне. Если сбор
                    за эту поставку уже оплачен (например, клиент ноябрьского заказа оплатил его
                    целиком, а новые колонки поедут той же волной), впишите 0 или другую сумму.
                    Профиль и волна не меняются.
                  </p>
                  {feeGroups.map((group) => (
                    <label className="field" key={group.id}>
                      Сбор «{group.name}», ₽ (по профилю {decimal(group.amount)})
                      <input
                        inputMode="decimal"
                        aria-label={`Таможенный сбор: ${group.name}`}
                        value={feeValue(group)}
                        aria-invalid={serverError?.field?.startsWith('customs_fees')}
                        onChange={(event) => {
                          const value = event.target.value.replace(/\s/g, '');
                          setCustomsFees((current) => ({ ...current, [group.id]: value }));
                          invalidate();
                        }}
                      />
                    </label>
                  ))}
                  {feesChanged && (
                    <label className="field">
                      Комментарий к сбору
                      <textarea
                        value={customsFeeComment}
                        required
                        aria-invalid={
                          (attempted && customsFeeComment.trim().length < 3) ||
                          serverError?.field === 'customs_fee_comment'
                        }
                        placeholder="Например: сбор оплачен клиентом заказа на ноябрь, колонки едут той же волной"
                        onChange={(event) => {
                          setCustomsFeeComment(event.target.value);
                          invalidate();
                        }}
                      />
                      <small>Обязателен: без комментария сбор не сохранится.</small>
                    </label>
                  )}
                  {feesChanged && (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => {
                        setCustomsFees({});
                        setCustomsFeeComment('');
                        invalidate();
                      }}
                    >
                      Вернуть сбор профиля
                    </Button>
                  )}
                  {(serverError?.field?.startsWith('customs_fee') ||
                    serverError?.code === 'CUSTOMS_FEE_GROUP') && (
                    <p className="field-error">{serverError.message}</p>
                  )}
                </div>
              )}
            </section>
          )}
          <section className="calculation-section">
            <div className="section-heading">
              <div>
                <h3>Курсы валют из профиля</h3>
                <p>
                  Для нового курса создайте версию финансового профиля. В расчёте сохранится его
                  снимок.
                </p>
              </div>
            </div>
            {neededCurrencies.map((currency) => {
              const rate = profileRates.find((entry) => entry.currency === currency);
              return (
                <p key={currency}>
                  <strong>{currency} → RUB:</strong>{' '}
                  {rate
                    ? `${decimal(rate.management_per_unit)} ₽ за ${decimal(rate.quoted_units)} · ${date(rate.date)} · ${rate.source}`
                    : 'Курс не задан в выбранном профиле'}
                </p>
              );
            })}
          </section>
          <section className="calculation-section">
            <div className="section-heading">
              <div>
                <h3>Расходы сделки</h3>
                <p>
                  Общие расходы волны переходят в следующие расчёты и заново делятся на всё
                  количество волны. Вывоз из аэропорта делится по волне. СДЭК и доставка клиенту в
                  Москве суммируются и делятся только между позициями этого расчёта.
                </p>
                {waveExpenses.data?.source_calculation_id && (
                  <p>Расходы волны загружены из последнего сохранённого расчёта.</p>
                )}
              </div>
              <div className="calculation-expense-actions">
                {hasImportSelections && (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setExpenses((current) =>
                        current.some((entry) => entry.stage === 'DOMESTIC_LOGISTICS')
                          ? current
                          : [...current, airportPickup],
                      );
                      invalidate();
                    }}
                  >
                    Вывоз из аэропорта — на всю волну
                  </Button>
                )}
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    setExpenses((current) => [
                      ...current,
                      ...standardExpenses.filter(
                        (preset) => !current.some((entry) => entry.name === preset.name),
                      ),
                    ]);
                    invalidate();
                  }}
                >
                  Добавить типовые расходы и комиссии
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    setExpenses((current) =>
                      current.some((entry) => entry.name === moscowDelivery.name)
                        ? current
                        : [...current, moscowDelivery],
                    );
                    invalidate();
                  }}
                >
                  Доставка клиенту в Москве
                </Button>
                <select
                  aria-label="Статья расхода из справочника"
                  value={expenseTypeId}
                  onChange={(event) => setExpenseTypeId(event.target.value)}
                >
                  <option value="">Статья из справочника</option>
                  {expenseTypes.data?.items
                    .filter((type) => !expenses.some((entry) => entry.name === type.name))
                    .map((type) => (
                      <option key={type.id} value={type.id}>
                        {String(type.name)}
                      </option>
                    ))}
                </select>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={!expenseTypeId}
                  onClick={() => {
                    const type = expenseTypes.data?.items.find((row) => row.id === expenseTypeId);
                    if (type) setExpenses((current) => [...current, expenseFromReference(type)]);
                    setExpenseTypeId('');
                    invalidate();
                  }}
                >
                  <Plus size={15} /> Добавить из справочника
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    setExpenses((current) => [
                      ...current,
                      {
                        name: '',
                        amount: '0',
                        currency: 'RUB',
                        method: 'BY_QUANTITY',
                        basis: '',
                        stage: 'GENERAL',
                        scope: 'WAVE',
                        calculation_type: 'FIXED',
                        minimum_amount: '0',
                        minimum_currency: 'RUB',
                        include_in_cost: true,
                        include_in_cash: true,
                      },
                    ]);
                    invalidate();
                  }}
                >
                  <Plus size={15} /> Свой расход
                </Button>
              </div>
            </div>
            {serverError?.field?.startsWith('expenses') && (
              <p className="field-error">{serverError.message}</p>
            )}
            {expenses.map((expense, index) => (
              <div className="calculation-expense-row" key={index}>
                <label>
                  Название{' '}
                  <input
                    placeholder="Например, внутренняя доставка"
                    value={expense.name}
                    onChange={(event) => {
                      setExpenses((current) =>
                        current.map((entry, i) =>
                          i === index
                            ? normalizeLogisticsExpense({ ...entry, name: event.target.value })
                            : entry,
                        ),
                      );
                      invalidate();
                    }}
                  />
                </label>
                <label>
                  {expense.calculation_type === 'PERCENTAGE'
                    ? 'Ставка, %'
                    : 'Сумма, ' + expense.currency}
                  <input
                    inputMode="decimal"
                    disabled={expense.calculation_type === 'BRACKET'}
                    value={expense.amount}
                    onChange={(event) => {
                      setExpenses((current) =>
                        current.map((entry, i) =>
                          i === index
                            ? { ...entry, amount: event.target.value.replace(',', '.') }
                            : entry,
                        ),
                      );
                      invalidate();
                    }}
                  />
                </label>
                {expense.calculation_type !== 'PERCENTAGE' && (
                  <label>
                    Валюта суммы{' '}
                    <select
                      value={expense.currency}
                      onChange={(event) => {
                        setExpenses((current) =>
                          current.map((entry, i) =>
                            i === index ? { ...entry, currency: event.target.value } : entry,
                          ),
                        );
                        invalidate();
                      }}
                    >
                      {[
                        ...new Set([
                          'RUB',
                          ...profileRates.map((rate) => rate.currency),
                          expense.currency,
                        ]),
                      ].map((currency) => (
                        <option key={currency} value={currency}>
                          {currency}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label>
                  Тип{' '}
                  <select
                    value={expense.calculation_type}
                    onChange={(event) => {
                      setExpenses((current) =>
                        current.map((entry, i) =>
                          i === index ? { ...entry, calculation_type: event.target.value } : entry,
                        ),
                      );
                      invalidate();
                    }}
                  >
                    <option value="FIXED">Фиксированный</option>
                    <option value="PERCENTAGE">Процент</option>
                    {expense.brackets?.length ? (
                      <option value="BRACKET">По диапазонам</option>
                    ) : null}
                    <option value="MANUAL">Вручную</option>
                  </select>
                </label>
                {['PERCENTAGE', 'BRACKET'].includes(expense.calculation_type) && (
                  <label>
                    База процента{' '}
                    <select
                      value={expense.percent_base || ''}
                      onChange={(event) => {
                        setExpenses((current) =>
                          current.map((entry, i) =>
                            i === index ? { ...entry, percent_base: event.target.value } : entry,
                          ),
                        );
                        invalidate();
                      }}
                    >
                      <option value="">Выберите базу</option>
                      <option value="PURCHASE">Закупка</option>
                      <option value="CUSTOMS_BASE">Таможенная стоимость</option>
                      <option value="DUTY">Пошлина</option>
                      <option value="COST">Себестоимость</option>
                    </select>
                  </label>
                )}
                <label>
                  Этап{' '}
                  <select
                    value={expense.stage}
                    onChange={(event) => {
                      setExpenses((current) =>
                        current.map((entry, i) =>
                          i === index
                            ? normalizeLogisticsExpense({ ...entry, stage: event.target.value })
                            : entry,
                        ),
                      );
                      invalidate();
                    }}
                  >
                    <option value="GENERAL">Общий расход</option>
                    <option value="INTERNATIONAL_LOGISTICS">Международная логистика</option>
                    <option value="DOMESTIC_LOGISTICS">Вывоз из аэропорта — вся волна</option>
                    <option value="CLIENT_DELIVERY">Доставка клиенту — этот расчёт</option>
                  </select>
                </label>
                <label>
                  Относится к{' '}
                  <select
                    value={expense.scope}
                    disabled={['DOMESTIC_LOGISTICS', 'CLIENT_DELIVERY'].includes(expense.stage)}
                    onChange={(event) => {
                      setExpenses((current) =>
                        current.map((entry, i) =>
                          i === index ? { ...entry, scope: event.target.value } : entry,
                        ),
                      );
                      invalidate();
                    }}
                  >
                    <option value="WAVE">Всей волне</option>
                    <option value="REQUEST">Только этому расчёту</option>
                  </select>
                </label>
                {expense.calculation_type === 'PERCENTAGE' && (
                  <>
                    <label>
                      Минимум комиссии{' '}
                      <input
                        inputMode="decimal"
                        value={expense.minimum_amount}
                        onChange={(event) => {
                          setExpenses((current) =>
                            current.map((entry, i) =>
                              i === index
                                ? {
                                    ...entry,
                                    minimum_amount: event.target.value.replace(',', '.'),
                                  }
                                : entry,
                            ),
                          );
                          invalidate();
                        }}
                      />
                    </label>
                    <label>
                      Валюта минимума{' '}
                      <select
                        value={expense.minimum_currency}
                        onChange={(event) => {
                          setExpenses((current) =>
                            current.map((entry, i) =>
                              i === index
                                ? { ...entry, minimum_currency: event.target.value }
                                : entry,
                            ),
                          );
                          invalidate();
                        }}
                      >
                        {[
                          ...new Set([
                            'RUB',
                            ...profileRates.map((rate) => rate.currency),
                            expense.minimum_currency,
                          ]),
                        ].map((currency) => (
                          <option key={currency} value={currency}>
                            {currency}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
                <label>
                  Распределение{' '}
                  <select
                    value={expense.method}
                    disabled={['DOMESTIC_LOGISTICS', 'CLIENT_DELIVERY'].includes(expense.stage)}
                    onChange={(event) => {
                      setExpenses((current) =>
                        current.map((entry, i) =>
                          i === index ? { ...entry, method: event.target.value } : entry,
                        ),
                      );
                      invalidate();
                    }}
                  >
                    <option value="BY_QUANTITY">По количеству</option>
                    <option value="BY_PURCHASE_VALUE">По стоимости закупки</option>
                    <option value="EQUALLY_BY_POSITION">Поровну</option>
                  </select>
                </label>
                <label>
                  Основание{' '}
                  <input
                    value={expense.basis}
                    onChange={(event) => {
                      setExpenses((current) =>
                        current.map((entry, i) =>
                          i === index ? { ...entry, basis: event.target.value } : entry,
                        ),
                      );
                      invalidate();
                    }}
                  />
                </label>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={'Удалить расход ' + (index + 1)}
                  onClick={() => {
                    setExpenses((current) => current.filter((_, i) => i !== index));
                    invalidate();
                  }}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            ))}
          </section>
          <section className="calculation-section">
            <div className="section-heading">
              <div>
                <h3>Условия оплаты клиента</h3>
                <p>Укажите долю предоплаты и отсрочки; сумма долей должна составлять 100%.</p>
              </div>
            </div>
            <div className="calculation-terms-grid">
              <label>
                Предоплата, %{' '}
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  value={prepayment}
                  onChange={(event) => {
                    setPrepayment(event.target.value);
                    invalidate();
                  }}
                />
              </label>
              <label>
                Отсрочка, %{' '}
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  value={deferred}
                  onChange={(event) => {
                    setDeferred(event.target.value);
                    invalidate();
                  }}
                />
              </label>
              <label>
                Дней отсрочки{' '}
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={deferredDays}
                  onChange={(event) => {
                    setDeferredDays(event.target.value);
                    invalidate();
                  }}
                />
              </label>
              <label>
                Начало отсрочки{' '}
                <select
                  value={deferredStart}
                  disabled={Number(deferred) === 0}
                  onChange={(event) => {
                    setDeferredStart(event.target.value);
                    invalidate();
                  }}
                >
                  <option value="">Выберите событие</option>
                  <option value="shipment">Отгрузка</option>
                  <option value="delivery">Поставка</option>
                  <option value="invoice">Счёт</option>
                </select>
              </label>
            </div>
            {serverError?.field?.startsWith('payment_terms') && (
              <p className="field-error">{serverError.message}</p>
            )}
          </section>
          {auth.can('finance.reward.read') && (
            <section className="calculation-section">
              <div className="section-heading">
                <div>
                  <h3>Сервисная комиссия</h3>
                  <p>
                    Бонус укажите один раз в строках позиций выше. Комиссия используется только
                    внутри CRM.
                  </p>
                </div>
              </div>
              <label className="field">
                Сервисная комиссия, %
                <input
                  inputMode="decimal"
                  value={serviceFeePercent}
                  onChange={(event) => {
                    setServiceFeePercent(event.target.value.replace(',', '.'));
                    invalidate();
                  }}
                />
              </label>
              {serverError?.field?.startsWith('internal_adjustment') && (
                <p className="field-error">{serverError.message}</p>
              )}
            </section>
          )}
          {Boolean(request.wave_id) && auth.can('waves.write') && hasImportSelections && (
            <section className="calculation-section">
              <label className="calculation-internal-toggle">
                <input
                  type="checkbox"
                  checked={!divideWaveExpenses}
                  onChange={(event) => {
                    setDivideWaveExpenses(!event.target.checked);
                    invalidate();
                  }}
                />{' '}
                Не делить расходы
              </label>
              <p className="muted">
                Расчёт остаётся привязан к волне, но все её общие расходы и таможенный сбор ложатся
                только на этот расчёт: другие заказы и плановый объём волны их не делят.
              </p>
            </section>
          )}
          {Boolean(request.wave_id) && auth.can('waves.write') && Boolean(profileId) && (
            <div className="inline-actions">
              <Button
                type="button"
                variant="secondary"
                busy={budgetCommand.busy}
                disabled={!waveExpenses.data?.wave_version}
                onClick={() => {
                  void budgetCommand
                    .run(
                      `/waves/${request.wave_id}/budget`,
                      {
                        version: waveExpenses.data?.wave_version,
                        profile_id: profileId,
                        expenses: expenses.filter((row) => row.scope === 'WAVE'),
                        rates: profileRates,
                        reason: 'Сохранение общих расходов из формы расчёта',
                      },
                      'PUT',
                      true,
                    )
                    .then(() => {
                      waveExpenses.refresh();
                      setHydratedProfileId('');
                      invalidate();
                    })
                    .catch((cause) => {
                      // Someone saved the wave meanwhile: reload its version for the next attempt.
                      if (cause instanceof ApiError && cause.status === 409) waveExpenses.refresh();
                    });
                }}
              >
                Сохранить общие расходы в волну
              </Button>
              <small>Обновит бюджет для новых расчётов. Выпущенные КП сохраняют цены.</small>
              <ErrorBox error={budgetCommand.error} />
            </div>
          )}
          {preview && (
            <p className="info-note">
              База распределения расходов: {decimal(waveDistribution.total_quantity || 0)} шт. · В
              КП: {decimal(offeredQuantity)} шт. · Ранее заказано:{' '}
              {decimal(waveDistribution.existing_quantity || 0)} шт. · Прогноз:{' '}
              {decimal(waveDistribution.forecast_quantity || 0)} шт.
              {!divideWaveExpenses && ' · Расходы волны не делятся: все на этом расчёте.'}
              {Boolean(waveDistribution.customs_fee_scale_waived) &&
                ' · В волне есть колонки: платится только сбор 73 800 ₽ на колонки, сбор по шкале не начисляется.'}
            </p>
          )}
          {preview && (
            <section className="calculation-section calculation-result">
              <div className="section-heading">
                <h3>
                  Предварительный результат <Badge value="Не записан" tone="amber" />
                </h3>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setShowDetails((value) => !value)}
                >
                  {showDetails ? 'Скрыть детали' : 'Показать детали'}
                </Button>
              </div>
              <CalculationWarnings
                items={preview.profitability_warnings as ProfitabilityWarning[] | undefined}
              />
              {totals && (
                <DetailPairs
                  formulas={{
                    'Закупка, ₽': 'Цена закупки × количество × курс валюты',
                    'Пошлина, ₽':
                      'Импорт: таможенная стоимость × ставка группы. Колонки: 0%. DAP: закупка × 5%. РФ: 0.',
                    'Таможенный сбор, ₽':
                      'Сбор 1 по шкале от таможенной стоимости обычных товаров. Если в волне есть колонки, платится только сбор 2: 73 800 ₽ делится между колонками, другие группы сбором не облагаются.',
                    'Ввозной НДС, ₽':
                      '(Таможенная стоимость + пошлина) × ставка НДС; сбор в базу НДС не входит.',
                    'НДС продажи, ₽':
                      'Из цены с НДС: сумма × ставка / (100 + ставка). Округление цены вверх входит в налоговую базу.',
                    'Таможенная стоимость, ₽': 'Закупка в рублях + международная логистика',
                    'База ввозного НДС (ННБ), ₽': 'Таможенная стоимость + пошлина',
                    'Стоимость с пошлиной и невозмещаемым НДС, ₽':
                      'Импорт с вычетом: таможенная стоимость + пошлина. Без вычета добавляется ввозной НДС.',
                    'База наценки, ₽': 'Импорт: таможенная стоимость + таможенная пошлина',
                    'Цена с наценкой, ₽':
                      'База наценки × коэффициент, до добавления перевыставляемых расходов',
                    'Логистика РФ — вывоз из аэропорта, ₽':
                      'Общая логистика РФ × количество расчёта / количество всей волны',
                    'Доставка клиенту — СДЭК и Москва, ₽':
                      'СДЭК + доставка в Москве; расходы только этого расчёта',
                    'Логистика внутри РФ всего, ₽':
                      'Доля вывоза из аэропорта + СДЭК + доставка в Москве',
                    'Себестоимость, ₽':
                      'Закупка + расходы + пошлина + сбор + финансирование + бонусы; ввозной НДС включается при отключённом вычете.',
                    'Валовая прибыль, ₽':
                      'Продажа без НДС − себестоимость; ввозной НДС при вычете в себестоимость не входит',
                    'Рентабельность, %': 'Валовая прибыль / продажа без НДС × 100%',
                    'Доходность затрат, %': 'Валовая прибыль / себестоимость × 100%',
                    'Цена продажи, ₽': 'Продажа без НДС + НДС продажи',
                    'Денежные затраты на заказ, ₽':
                      'Закупка + денежные расходы + пошлина + сбор + ввозной НДС + финансирование и бонусы. Предоплата клиента из этой суммы не вычитается.',
                  }}
                  values={Object.fromEntries(
                    Object.entries(displayCalculationMetrics(totals))
                      .filter(([key]) => key in resultLabels && key !== 'clean_cost')
                      .map(([key, value]) => [resultLabels[key], metric(value)]),
                  )}
                />
              )}
              <DataTable<Entity>
                rowClassName={(line) =>
                  line.id === 'calculation-summary' ? 'summary-table-row' : ''
                }
                rows={[
                  ...outputLines.map((line, index) => ({
                    ...line,
                    id: String(line.line_id || index),
                  })),
                  ...(Number(waveDistribution.existing_quantity || 0) > 0
                    ? [
                        {
                          id: 'wave-existing',
                          description: 'Другие позиции волны',
                          quantity: waveDistribution.existing_quantity,
                          detail: {},
                        },
                      ]
                    : []),
                  ...(outputLines.length > 0
                    ? [
                        {
                          id: 'calculation-summary',
                          description: 'Итого / среднее',
                          packing: '—',
                          quantity: sumLineValues(outputLines, (line) => line.quantity),
                          total: sumLineValues(outputLines, (line) => line.total, totals?.total),
                          detail: {
                            purchase_rub: sumLineValues(
                              outputLines,
                              (line) => (line.detail as Entity | undefined)?.purchase_rub,
                              totals?.purchase_rub,
                            ),
                            duty: sumLineValues(
                              outputLines,
                              (line) => (line.detail as Entity | undefined)?.duty,
                              totals?.duty,
                            ),
                            expenses_total: sumLineValues(
                              outputLines,
                              (line) => (line.detail as Entity | undefined)?.expenses_total,
                              totals?.expenses_total,
                            ),
                            customs_fee: sumLineValues(
                              outputLines,
                              (line) => (line.detail as Entity | undefined)?.customs_fee,
                              totals?.customs_fee,
                            ),
                            import_vat: sumLineValues(
                              outputLines,
                              (line) => (line.detail as Entity | undefined)?.import_vat,
                              totals?.import_vat,
                            ),
                            markup_coefficient: averageLineValues(
                              outputLines,
                              (line) => (line.detail as Entity | undefined)?.markup_coefficient,
                            ),
                          },
                        },
                      ]
                    : []),
                ]}
                columns={[
                  { key: 'description', label: 'Товар' },
                  { key: 'packing', label: 'Фасовка' },
                  { key: 'quantity', label: 'Кол-во', render: (line) => decimal(line.quantity) },
                  {
                    key: 'purchase_rub',
                    label: 'Закупка, ₽',
                    render: (line) => decimal((line.detail as Entity | undefined)?.purchase_rub),
                  },
                  {
                    key: 'duty',
                    label: 'Пошлина, ₽',
                    render: (line) => decimal((line.detail as Entity | undefined)?.duty),
                  },
                  {
                    key: 'expenses_total',
                    label: 'Расходы, ₽',
                    render: (line) => decimal((line.detail as Entity | undefined)?.expenses_total),
                  },
                  {
                    key: 'customs_fee',
                    label: 'Таможенный сбор, ₽',
                    render: (line) => decimal((line.detail as Entity | undefined)?.customs_fee),
                  },
                  {
                    key: 'import_vat',
                    label: 'Ввозной НДС, ₽',
                    render: (line) => decimal((line.detail as Entity | undefined)?.import_vat),
                  },
                  {
                    key: 'markup_coefficient',
                    label: 'Наценка',
                    render: (line) =>
                      decimal((line.detail as Entity | undefined)?.markup_coefficient),
                  },
                  { key: 'total', label: 'Итог, ₽', render: (line) => decimal(line.total) },
                ]}
              />
              {showDetails && <CalculationBreakdown snapshot={snapshot as Entity} />}
            </section>
          )}
        </div>
        {(review || freightNotes.length > 0 || selectedRows.length > 0) && (
          <div className="calculation-sidebar">
            {review && <RestrictionReview review={review} />}
            {selectedRows.length > 0 && (
              <SalePriceHistory
                requestId={request.id}
                quoteItemIds={selectedRows.map((row) => row.id)}
              />
            )}
            {freightNotes.length > 0 && (
              <FreightNotes
                notes={freightNotes}
                expenses={expenses}
                onAdd={(expense) => {
                  setExpenses((current) =>
                    current.some((entry) => entry.name === expense.name)
                      ? current
                      : [...current, expense],
                  );
                  invalidate();
                }}
              />
            )}
          </div>
        )}
        <div className="modal-footer">
          <Button type="button" variant="secondary" onClick={close}>
            Закрыть
          </Button>
          <Button type="submit" variant="secondary" busy={command.busy}>
            Предварительный расчёт
          </Button>
          <Button
            type="button"
            busy={command.busy}
            disabled={!preview}
            title={!preview ? 'Сначала выполните предварительный расчёт' : undefined}
            onClick={() => void calculate(true)}
          >
            <Save size={16} /> Записать версию
          </Button>
        </div>
      </form>
    </Modal>
  );
}
export function RequestCalculations({
  request,
  launchQuoteItemIds = [],
  onLaunchConsumed,
}: {
  request: Entity;
  launchQuoteItemIds?: string[];
  onLaunchConsumed?: () => void;
}) {
  const auth = useAuth();
  const waves = useApi<Page>('/waves?open=true');
  const pickerQuotes = useApi<Page & { restrictions?: Review }>(
    `/requests/${request.id}/quote-items?all=true`,
  );
  const pickerCounterparties = useApi<Page>('/counterparties?kind=supplier&page_size=100');
  const waveCommand = useCommand();
  const [waveId, setWaveId] = useState(String(request.wave_id || ''));
  const [assignedWaveId, setAssignedWaveId] = useState(String(request.wave_id || ''));
  const [requestVersion, setRequestVersion] = useState(Number(request.version));
  const seenVersion = useRef(Number(request.version));
  // The tab may first receive the cached request while it reloads; a newer copy replaces the stale
  // version, otherwise «Сохранить волну» fails with «Данные изменились» until the page is reopened.
  useEffect(() => {
    const version = Number(request.version);
    if (!(version > seenVersion.current)) return;
    seenVersion.current = version;
    setRequestVersion((current) => Math.max(current, version));
    setAssignedWaveId(String(request.wave_id || ''));
    setWaveId(String(request.wave_id || ''));
  }, [request.version, request.wave_id]);
  async function saveWave(target: string = waveId): Promise<boolean> {
    const path = '/requests/' + request.id + '/wave';
    const save = (version: number) =>
      waveCommand.run<Entity>(
        path,
        { request_version: version, wave_id: target || null },
        'PUT',
        true,
      );
    let result: Entity | undefined;
    try {
      result = await save(requestVersion);
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.code === 'VERSION_CONFLICT')) return false;
      // Quotes, items or stages also change the request version. If the wave itself was not
      // reassigned by someone else, repeat the assignment on the current version.
      const fresh = await api<Entity>('/requests/' + request.id).catch(() => undefined);
      if (!fresh) return false;
      setRequestVersion(Number(fresh.version));
      if (String(fresh.wave_id || '') !== assignedWaveId) {
        setAssignedWaveId(String(fresh.wave_id || ''));
        return false;
      }
      result = await save(Number(fresh.version)).catch(() => undefined);
    }
    if (result) {
      setRequestVersion(Number(result.version));
      setAssignedWaveId(String(result.wave_id || ''));
    }
    return Boolean(result);
  }
  // Business remark of 30 October 2026: a wave picked but not saved left the request without a wave, and
  // the calculation silently did not compute. Opening a calculation saves the picked wave first.
  const waveUnsaved = auth.can('waves.write') && waveId !== assignedWaveId;
  async function withSavedWave(open: () => void) {
    if (waveUnsaved && !(await saveWave())) return;
    open();
  }
  const openWaves = waves.data?.items || [];
  // A closed or archived wave is no longer offered, but the request may still name it.
  const missingWave = useApi<Entity>(
    waves.data && assignedWaveId && !openWaves.some((wave) => wave.id === assignedWaveId)
      ? `/waves/${assignedWaveId}`
      : null,
  );
  const assignedWave =
    openWaves.find((wave) => wave.id === assignedWaveId) ||
    (missingWave.data?.id === assignedWaveId ? missingWave.data : undefined);
  const workingWaves = (assignedWave?.working_waves || []) as Entity[];
  const availableWaves =
    assignedWave && !openWaves.includes(assignedWave) ? [...openWaves, assignedWave] : openWaves;
  const shownWave = availableWaves.find((wave) => wave.id === waveId);
  // Business remark of 5 November 2026: the wave is chosen in the calculation window too, next to the volume.
  async function chooseWaveInEditor(target: string): Promise<boolean> {
    const before = waveId;
    setWaveId(target);
    const saved = await saveWave(target);
    if (!saved) setWaveId(before);
    return saved;
  }
  const [editing, setEditing] = useState(launchQuoteItemIds.length > 0);
  const [initialIds, setInitialIds] = useState(launchQuoteItemIds);
  const [selected, setSelected] = useState<Entity>();
  const [previous, setPrevious] = useState<Entity>();
  const [revision, setRevision] = useState(0);
  const [wavePicker, setWavePicker] = useState<'list' | 'editor'>();
  async function chooseWaveFromPicker(target: string): Promise<boolean> {
    if (wavePicker === 'editor') return chooseWaveInEditor(target);
    setWaveId(target);
    return true;
  }
  function copy(row: Entity) {
    void withSavedWave(() => openCopy(row));
  }
  function openCopy(row: Entity) {
    setPrevious(row);
    setSelected(undefined);
    setInitialIds(
      (((row.snapshot as Entity | undefined)?.lines as Entity[]) || [])
        .map((line) => String(line.quote_item_id || ''))
        .filter(Boolean),
    );
    setEditing(true);
  }
  function closeEditor() {
    setEditing(false);
    setInitialIds([]);
    onLaunchConsumed?.();
  }
  return (
    <>
      <section className="calculation-section">
        <div className="section-heading">
          <div>
            <h3>Волна поставки</h3>
            <p>
              Волна нужна для импорта: руководитель назначает её до расчёта. Позиции поставщиков с
              типом расчёта DAP или «Перепродажа внутри РФ» (задаётся в карточке поставщика)
              считаются без волны. По плановой волне общие расходы делятся на плановый объём, а
              подтверждённый заказ попадает в её рабочую волну — она создаётся автоматически. По
              рабочей волне расходы делятся на её заказы и, пока она комплектуется, на остаток
              плана. Заявки плана можно перенести в рабочую волну из её карточки или выбрать её
              здесь.
            </p>
          </div>
        </div>
        <ErrorBox error={waveCommand.error || waves.error} />
        <div className="inline-actions">
          <Button
            type="button"
            variant="secondary"
            aria-label="Волна поставки"
            value={waveId}
            disabled={editing}
            onClick={() => setWavePicker('list')}
          >
            {shownWave
              ? `${waveKindLabel(shownWave)} · ${String(shownWave.number)}`
              : 'Выбрать волну'}
          </Button>
          {shownWave && (
            <span className="muted">
              {String(shownWave.supplier_name || 'Поставщик не указан')} ·{' '}
              {shownWave.archived ? 'в архиве' : display(shownWave.status)}
            </span>
          )}
          {auth.can('waves.write') && (
            <Button
              type="button"
              variant="secondary"
              busy={waveCommand.busy}
              disabled={waveId === assignedWaveId || editing}
              onClick={() => void saveWave()}
            >
              Сохранить волну
            </Button>
          )}
        </div>
        {!editing && pickerQuotes.data?.restrictions && (
          <RestrictionReview
            key={pickerQuotes.data.restrictions.revision}
            review={pickerQuotes.data.restrictions}
            requestId={request.id}
            refresh={pickerQuotes.refresh}
          />
        )}
        {waveUnsaved && (
          <p className="field-error" role="status">
            Волна выбрана, но не сохранена в заявке. Нажмите «Сохранить волну» — или она сохранится
            сама, когда вы откроете новый расчёт.
          </p>
        )}
        {Boolean(assignedWave?.archived) && (
          <p className="field-error">
            Назначенная волна в архиве. Выберите действующую волну перед расчётом.
          </p>
        )}
        {workingWaves.length > 0 && (
          <p className="muted">
            Рабочие волны этой плановой:{' '}
            {workingWaves
              .map((wave) => `${String(wave.number)} (${display(wave.status)})`)
              .join(', ')}
          </p>
        )}
      </section>
      <div className="tab-actions">
        <Button
          busy={waveCommand.busy}
          onClick={() =>
            void withSavedWave(() => {
              setPrevious(undefined);
              setInitialIds([]);
              setEditing(true);
            })
          }
        >
          <Plus size={16} /> Новый расчёт
        </Button>
      </div>
      <Collection
        title="Сохранённые версии расчёта"
        description="Версии сохраняют исходные квоты, курсы, расходы и результат на момент записи."
        endpoint={'/requests/' + request.id + '/calculations'}
        refreshKey={revision}
        onSelect={setSelected}
        columns={[
          {
            key: 'version_number',
            label: 'Номер',
            render: (row) =>
              String(
                row.selection_label ||
                  (row.version_number
                    ? '№' + row.version_number + ' · ' + date(row.created_at, true)
                    : 'Расчёт от ' + date(row.created_at, true)),
              ),
          },
          { key: 'created_at', label: 'Записан', render: (row) => date(row.created_at, true) },
          ...commerceColumns(),
          {
            key: 'wave_stale',
            label: 'Расходы волны',
            render: (row) =>
              row.wave_moved ? (
                <Badge value="Волна заявки изменена" tone="amber" />
              ) : row.wave_stale ? (
                <Badge value="Требуется пересчёт" tone="amber" />
              ) : (
                <Badge value="Актуальны" tone="green" />
              ),
          },
          {
            key: 'source_type',
            label: 'Источник',
            render: (row) =>
              String(
                row.source_label ||
                  (row.source_type === 'QUOTE'
                    ? 'Квоты'
                    : row.source_type === 'REQUEST'
                      ? 'Заявка'
                      : 'Предыдущая версия'),
              ),
          },
          {
            key: 'author_id',
            label: 'Автор',
            render: (row) => String(row.author_name || 'Сотрудник'),
          },
          {
            key: 'copy',
            label: 'Действия',
            sortable: false,
            render: (row) => (
              <Button
                type="button"
                variant="ghost"
                title="Открыть новый расчёт с теми же настройками, расходами и позициями"
                onClick={(event) => {
                  event.stopPropagation();
                  copy(row);
                }}
              >
                <Copy size={15} /> Копировать
              </Button>
            ),
          },
        ]}
      />
      {selected && (
        <Modal
          title={
            'Версия расчёта ' +
            String(
              selected.selection_label ||
                '№' + (selected.version_number || '') + ' · ' + date(selected.created_at, true),
            ) +
            (request.client_name ? ` · ${String(request.client_name)}` : '')
          }
          description={`ИНН: ${String(request.client_tax_id || '—')}`}
          wide
          className="calculation-modal"
          onClose={() => setSelected(undefined)}
        >
          <div className="form-body">
            <DetailPairs
              values={{
                Дата: date(selected.created_at, true),
                Источник: selected.source_label || selected.source_type,
                'Основание версии': selected.base_version_id
                  ? 'Предыдущая сохранённая версия'
                  : 'Первая версия',
                'Контрольная сумма': selected.digest,
              }}
            />
            <p className="muted">
              Копия откроется с теми же квотами, количествами, наценками, расходами и условиями
              оплаты. Отметьте новые позиции, пересчитайте и сохраните — это будет следующая версия
              расчёта заявки.
            </p>
            {Boolean(selected.wave_moved) && (
              <p className="info-note" role="status">
                Заявку перенесли в другую волну после этого расчёта. Скопируйте его в новый расчёт —
                общие расходы разделятся с заказами новой волны.
              </p>
            )}
            {Boolean(selected.wave_stale) && (
              <p className="info-note" role="status">
                Состав или расходы волны изменились. Скопируйте расчёт в новый и пересчитайте перед
                новым КП.
              </p>
            )}
            <Button
              variant="secondary"
              onClick={() => {
                copy(selected);
              }}
            >
              <Copy size={16} /> Скопировать в новый расчёт
            </Button>
            <CalculationBreakdown snapshot={selected.snapshot as Entity} />
          </div>
        </Modal>
      )}
      {editing && (
        <CalculationEditor
          request={{ ...request, version: requestVersion, wave_id: assignedWaveId }}
          previous={previous}
          initialIds={initialIds}
          wave={{
            value: assignedWaveId,
            wave: assignedWave,
            canChange: auth.can('waves.write'),
            busy: waveCommand.busy,
            error: waveCommand.error,
            onOpen: () => setWavePicker('editor'),
          }}
          onClose={closeEditor}
          onSuccess={() => {
            closeEditor();
            setRevision((value) => value + 1);
          }}
        />
      )}
      {wavePicker && (
        <WavePickerDialog
          waves={availableWaves}
          quoteItems={pickerQuotes.data?.items || []}
          counterparties={pickerCounterparties.data?.items || []}
          value={wavePicker === 'editor' ? assignedWaveId : waveId}
          canWrite={auth.can('waves.write')}
          busy={waveCommand.busy}
          loading={pickerQuotes.loading}
          error={pickerQuotes.error || pickerCounterparties.error}
          onChoose={chooseWaveFromPicker}
          onClose={() => setWavePicker(undefined)}
        />
      )}
    </>
  );
}
