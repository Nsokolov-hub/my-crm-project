import { QuotePreview } from '../components/assistant/QuotePreview';
import { QuoteGrid, rowProblem } from '../components/assistant/QuoteGrid';
import {
  applyCataloguePlan,
  applyRecheck,
  legacyManualFields,
  suggestedDetails,
} from '../components/assistant/quoteTypes';
import { queryClient } from '../lib/queryClient';
import { blocked } from './calculations/RestrictionReview';
import { Download, Plus, Search, Sparkles, Trash2, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { Collection } from '../components/Collection';
import { DirectorySelect, RecordForm } from '../components/Form';
import { Badge, Button, DetailPairs, ErrorBox, Modal } from '../components/ui';
import { ApiError, api, download } from '../lib/api';
import { date, decimal, nowLocal } from '../lib/format';
import { useApi, useCommand, useDebounced, useDirtyProtection } from '../lib/hooks';
import type { Entity, Field, Page } from '../lib/types';
import { useAuth } from '../app/Auth';
import { SupplierMailEditor } from '../components/SupplierMailEditor';
import { TableImportDialog } from '../components/TableImportDialog';
import { QuickQuoteDialog } from './QuickQuote';
import { RequestSupplierResponses } from './SupplierResponses';
import { QuoteAssistant } from '../components/assistant/QuoteAssistant';
import type {
  AssistantQuoteDocument,
  AssistantQuoteJob,
  QuoteDraft,
  FreightDraft,
  ReviewDraft,
} from '../components/assistant/quoteTypes';
export function RequestRfqs({
  requestId,
  requestNumber,
  launchItemIds = [],
  onLaunchConsumed,
  launchMailItemIds,
  onLaunchMailConsumed,
}: {
  requestId: string;
  requestNumber?: string;
  launchItemIds?: string[];
  onLaunchConsumed?: () => void;
  launchMailItemIds?: string[];
  onLaunchMailConsumed?: () => void;
}) {
  const [selected, setSelected] = useState<Entity>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  const [launching, setLaunching] = useState(launchItemIds.length > 0);
  const [mailing, setMailing] = useState(launchMailItemIds !== undefined);
  const items = useApi<Page>(`/requests/${requestId}/supplier-mail/items`);
  const fields: Field[] = [
    {
      name: 'supplier_id',
      label: 'Поставщик (необязательно)',
      help: 'Оставьте пустым, чтобы выгрузить единый запрос для всех поставщиков.',
      type: 'select',
      source: '/counterparties?kind=supplier',
    },
    {
      name: 'item_ids',
      label: 'Позиции запроса',
      required: true,
      type: 'multiselect',
      source: `/requests/${requestId}/items`,
      labelKey: 'description',
      wide: true,
    },
    { name: 'response_due', label: 'Ответ до', required: true, type: 'date' },
    { name: 'comment', label: 'Комментарий поставщику', type: 'textarea' },
  ];
  return (
    <>
      <ErrorBox error={error} />
      <Button onClick={() => setMailing(true)}>Отправить запрос по электронной почте</Button>
      <Collection
        title="Отправленные письма"
        endpoint={`/requests/${requestId}/supplier-mail`}
        refreshKey={revision}
        columns={[
          { key: 'recipient', label: 'Кому' },
          {
            key: 'cc',
            label: 'Копия',
            render: (row) => ((row.cc || []) as string[]).join(', ') || '—',
          },
          { key: 'subject', label: 'Тема' },
          { key: 'status', label: 'Отправка', render: (r) => <Badge value={r.status} /> },
          { key: 'sent_at', label: 'Дата', render: (r) => date(r.sent_at, true) },
        ]}
      />
      <RequestSupplierResponses requestId={requestId} refreshKey={revision} />
      {mailing && !items.data && (
        <Modal
          title="Письма поставщикам"
          onClose={() => {
            setMailing(false);
            onLaunchMailConsumed?.();
          }}
        >
          <ErrorBox error={items.error} retry={items.refresh} />
          {!items.error && <p role="status">Загрузка позиций заявки…</p>}
        </Modal>
      )}
      {mailing && items.data && (
        <SupplierMailEditor
          requestId={requestId}
          requestNumber={requestNumber}
          items={items.data?.items}
          itemIds={
            launchMailItemIds?.length
              ? launchMailItemIds
              : launchItemIds.length
                ? launchItemIds
                : (items.data?.items || []).map((r) => r.id)
          }
          onClose={() => {
            setMailing(false);
            onLaunchMailConsumed?.();
          }}
          onSuccess={() => {
            setMailing(false);
            onLaunchMailConsumed?.();
            setRevision((v) => v + 1);
          }}
        />
      )}
      <Collection
        title="Запросы поставщикам"
        description="Единый файл можно отправить всем поставщикам. При необходимости создайте запрос отдельному поставщику."
        endpoint={`/requests/${requestId}/rfqs`}
        fields={fields}
        createLabel="Создать запрос"
        command
        refreshKey={revision}
        onSelect={setSelected}
        columns={[
          {
            key: 'id',
            label: 'Запрос',
            render: (r) =>
              String(r.number || r.request_number || requestNumber || 'Запрос поставщику'),
          },
          {
            key: 'supplier_id',
            label: 'Поставщик',
            render: (r) => String(r.supplier_name || r.supplier_id || 'Общий запрос'),
          },
          { key: 'revision', label: 'Редакция' },
          { key: 'created_at', label: 'Создан', render: (r) => date(r.created_at) },
          {
            key: 'sent_at',
            label: 'Отправка',
            render: (r) => (r.sent_at ? date(r.sent_at, true) : <Badge value="draft" />),
          },
          {
            key: 'file',
            label: 'Файл',
            sortable: false,
            render: (r) => (
              <Button
                variant="ghost"
                onClick={() =>
                  void download(
                    `/rfqs/${r.id}/file`,
                    `RFQ_${String(r.request_number || requestNumber || 'request')}.xlsx`,
                  ).catch(setError)
                }
              >
                <Download size={16} />
                XLSX
              </Button>
            ),
          },
        ]}
      />
      {launching && (
        <RecordForm
          title="Запрос по выбранным позициям"
          endpoint={`/requests/${requestId}/rfqs`}
          fields={fields}
          initial={{ item_ids: launchItemIds }}
          command
          onClose={() => {
            setLaunching(false);
            onLaunchConsumed?.();
          }}
          onSuccess={() => {
            setLaunching(false);
            onLaunchConsumed?.();
            setRevision((value) => value + 1);
          }}
        />
      )}
      {selected && !sending && (
        <Modal
          title={selected.supplier_id ? 'Запрос поставщику' : 'Общий запрос поставщикам'}
          onClose={() => setSelected(undefined)}
        >
          <div className="form-body">
            <DetailPairs
              values={{
                Поставщик: selected.supplier_name || selected.supplier_id || 'Все поставщики',
                Редакция: selected.revision,
                Создан: date(selected.created_at),
                Отправлен: date(selected.sent_at, true),
                Канал: selected.sent_channel,
              }}
            />
            <Button onClick={() => setSending(true)}>Отметить отправку</Button>
          </div>
        </Modal>
      )}
      {selected && sending && (
        <RecordForm
          title="Отметить отправку запроса"
          endpoint={`/rfqs/${selected.id}/sent`}
          fields={[
            { name: 'channel', label: 'Канал и адрес получателя', required: true },
            {
              name: 'sent_at',
              label: 'Дата и время отправки',
              type: 'datetime-local',
              required: true,
              value: nowLocal(),
            },
          ]}
          command
          extra={{ version: selected.version }}
          onClose={() => setSending(false)}
          onSuccess={() => {
            setSelected(undefined);
            setSending(false);
            setRevision((v) => v + 1);
          }}
        />
      )}
    </>
  );
}
function blankQuoteRow(key: number): QuoteDraft {
  return {
    key,
    source_index: null,
    details: {
      article: '',
      supplier_article: '',
      manufacturer: '',
      name: '',
      name_ru: '',
      purity: '',
      notes: '',
      cas: '',
      packaging: '',
      product_group: '',
      storage_temperature: '',
      transport_hazard: '',
    },
    source_request_item_id: '',
    nomenclature_id: '',
    packing_id: '',
    quantity: '1',
    unit_price: '',
    currency_id: '',
    delivery_days: '',
  };
}
function quoteName(row: Entity) {
  return String(
    row.nomenclature_name || (row.nomenclature as Entity | undefined)?.name || row.name || 'Товар',
  );
}
const blankFreight: FreightDraft = { enabled: false, amount: '', currency_id: '', comment: '' };
function freightError(freight: FreightDraft): string {
  if (!freight.enabled) return '';
  const amount = Number(freight.amount.replace(',', '.').replace(/\s/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return 'Укажите сумму экстрафрахта больше нуля.';
  if (!freight.currency_id) return 'Выберите валюту экстрафрахта.';
  return '';
}
function freightPayload(freight: FreightDraft) {
  return {
    amount: freight.amount.replace(',', '.').replace(/\s/g, ''),
    currency_id: freight.currency_id,
    comment: freight.comment.trim(),
  };
}
/** Business remark of 3 November 2026: «Экстрафрахт» and the amount recommended for the calculation. */
function ExtraFreightFields({
  value,
  currencies,
  onChange,
}: {
  value: FreightDraft;
  currencies: Entity[];
  onChange: (value: FreightDraft) => void;
}) {
  return (
    <fieldset className={`extra-freight-fields${value.enabled ? ' active' : ''}`}>
      <label className="calculation-internal-toggle">
        <input
          type="checkbox"
          checked={value.enabled}
          onChange={(event) => onChange({ ...value, enabled: event.target.checked })}
        />{' '}
        Экстрафрахт — поставщик отгрузит эту квоту экстрафрахтом
      </label>
      {value.enabled && (
        <div className="extra-freight-grid">
          <label className="field">
            Рекомендуем заложить
            <input
              inputMode="decimal"
              aria-label="Сумма экстрафрахта"
              placeholder="Например, 1500"
              value={value.amount}
              onChange={(event) => onChange({ ...value, amount: event.target.value })}
            />
          </label>
          <label className="field">
            Валюта
            <select
              aria-label="Валюта экстрафрахта"
              value={value.currency_id}
              onChange={(event) => onChange({ ...value, currency_id: event.target.value })}
            >
              <option value="">Валюта</option>
              {currencies.map((currency) => (
                <option key={currency.id} value={currency.id}>
                  {String(currency.code || currency.name)}
                </option>
              ))}
            </select>
          </label>
          <label className="field extra-freight-comment">
            Комментарий
            <input
              value={value.comment}
              maxLength={1000}
              placeholder="Например: большой объём, авиа вне графика"
              onChange={(event) => onChange({ ...value, comment: event.target.value })}
            />
          </label>
          <small className="muted">
            В расчёте при выборе позиций этой квоты справа появится напоминание с этой суммой.
          </small>
        </div>
      )}
    </fieldset>
  );
}
/** The mark of a quote shipped by extra freight, as the quote lists and cards show it. */
export function freightLabel(freight: Entity | null | undefined): string {
  if (!freight) return '';
  const amount = freight.amount
    ? `${decimal(freight.amount)} ${String(freight.currency || '')}`
    : '';
  return [amount, String(freight.comment || '')].filter(Boolean).join(' · ');
}

function quoteRowsFromAssistant(
  document: AssistantQuoteDocument,
  canCreate: boolean,
  applyPlan = true,
): QuoteDraft[] {
  if (document.review) {
    const { draft } = document.review;
    return draft.rows.map((row, key) => {
      const original = row.source_index === null ? undefined : document.items[row.source_index];
      const legacy =
        row.details.transport_hazard === undefined && draft.supplier_id === document.supplier_id;
      const restored: QuoteDraft = {
        ...row,
        details: {
          ...row.details,
          supplier_article: row.details.supplier_article || '',
          name_ru: row.details.name_ru || '',
          purity: row.details.purity || '',
          notes: row.details.notes || '',
          manufacturer: row.details.manufacturer || (legacy && original?.manufacturer) || '',
          transport_hazard: row.details.transport_hazard || '',
        },
        delivery_days: row.delivery_days || (legacy ? String(original?.delivery_days ?? '') : ''),
        key,
        original,
      };
      restored.manual_fields = legacyManualFields(restored);
      return applyPlan ? applyCataloguePlan(restored, canCreate) : restored;
    });
  }
  return document.items.map((row, key) =>
    applyCataloguePlan(
      {
        key,
        source_index: key,
        details: suggestedDetails(row),
        source_request_item_id: row.source_request_item_id || '',
        nomenclature_id: row.nomenclature_id || '',
        packing_id: row.packing_id || '',
        quantity: row.quantity_basis === 'package' ? (row.draft_quantity ?? '') : '',
        unit_price: row.price_basis === 'package' ? (row.draft_unit_price ?? '') : '',
        currency_id: row.currency_id || '',
        delivery_days: String(row.delivery_days ?? ''),
        original: row,
      },
      canCreate,
    ),
  );
}
function reviewBody(
  rows: QuoteDraft[],
  supplier: string,
  rfq: string,
  freight: FreightDraft,
): ReviewDraft {
  return {
    supplier_id: supplier,
    rfq_id: rfq,
    freight,
    rows: rows.map((r) => ({
      source_index: r.source_index,
      catalog_action: r.catalog_action,
      catalog_manual: r.catalog_manual,
      source_version: r.source_version,
      manual_fields: r.manual_fields,
      details: r.details,
      source_request_item_id: r.source_request_item_id,
      nomenclature_id: r.nomenclature_id,
      packing_id: r.packing_id,
      quantity: r.quantity,
      unit_price: r.unit_price,
      currency_id: r.currency_id,
      delivery_days: r.delivery_days,
    })),
  };
}

export function QuoteSheetEditor({
  requestId,
  initialDraft,
  onClose,
  onSaved,
}: {
  requestId: string;
  initialDraft?: AssistantQuoteDocument;
  onClose: () => void;
  onSaved: () => void;
}) {
  const auth = useAuth();
  const canCreate = auth.can('catalog.write') || auth.can('requests.write');
  const currencies = useApi<Page>('/currencies?page_size=100');
  const [itemSearch, setItemSearch] = useState('');
  const [knownItems, setKnownItems] = useState<Record<string, Entity>>({});
  const debouncedItemSearch = useDebounced(itemSearch);
  const requestItems = useApi<Page>(
    `/requests/${requestId}/items?page_size=100&q=${encodeURIComponent(debouncedItemSearch)}`,
  );
  const requestItemOptions = [
    ...Object.values(knownItems),
    ...(requestItems.data?.items || []),
  ].filter(
    (item, index, all) =>
      !item.archived && all.findIndex((candidate) => candidate.id === item.id) === index,
  );
  const rfqs = useApi<Page>(`/requests/${requestId}/rfqs?page_size=100`);
  const operation = useCommand();
  const [sourcePage, setSourcePage] = useState(1);
  const [expanded, setExpanded] = useState<number>();
  const restored = initialDraft?.review?.draft;
  const [version, setVersion] = useState(initialDraft?.review_version ?? 1);
  const [filter, setFilter] = useState(false);
  const [hideSource, setHideSource] = useState(false);
  const [saved, setSaved] = useState(Boolean(restored));
  const nextKey = useRef(restored?.rows.length ?? initialDraft?.items.length ?? 1);
  const [supplierId, setSupplierId] = useState(
    restored?.supplier_id ?? initialDraft?.supplier_id ?? '',
  );
  const [rfqId, setRfqId] = useState(restored?.rfq_id ?? initialDraft?.rfq_id_suggested ?? '');
  const [rows, setRows] = useState<QuoteDraft[]>(() =>
    initialDraft ? quoteRowsFromAssistant(initialDraft, canCreate) : [blankQuoteRow(0)],
  );
  const [localError, setLocalError] = useState<unknown>();
  const [rechecking, setRechecking] = useState(false);
  const [rowErrors, setRowErrors] = useState<Record<number, string>>({});
  // Business remark of 3 November 2026: the supplier ships this quote by extra freight.
  const [freight, setFreight] = useState<FreightDraft>(
    restored?.freight ?? initialDraft?.freight_suggested ?? blankFreight,
  );
  const snapshot = initialDraft ? JSON.stringify(reviewBody(rows, supplierId, rfqId, freight)) : '';
  const [baseline, setBaseline] = useState(() =>
    initialDraft && restored
      ? JSON.stringify(
          reviewBody(
            quoteRowsFromAssistant(initialDraft, canCreate, false),
            supplierId,
            rfqId,
            freight,
          ),
        )
      : snapshot,
  );
  const dirty = initialDraft
    ? snapshot !== baseline
    : Boolean(
        supplierId ||
        rfqId ||
        rows.some((row) => row.nomenclature_id || row.unit_price || row.source_request_item_id),
      );
  useDirtyProtection(dirty);
  const close = () => {
    if (operation.busy) return;
    if (!dirty || window.confirm('Есть несохранённые строки. Закрыть без сохранения?')) onClose();
  };
  function patchRow(key: number, values: Partial<QuoteDraft>) {
    setRows((current) =>
      current.map((row) => {
        if (row.key !== key) return row;
        const manual = new Set(row.manual_fields || []);
        if (initialDraft) {
          for (const field of [
            'source_request_item_id',
            'nomenclature_id',
            'packing_id',
            'quantity',
            'unit_price',
            'currency_id',
            'delivery_days',
          ] as const) {
            if (field in values && values[field] !== row[field]) manual.add(field);
          }
          if (values.details)
            for (const field of Object.keys(row.details) as (keyof typeof row.details)[]) {
              if (values.details[field] !== row.details[field]) manual.add(`details.${field}`);
            }
        }
        return { ...row, ...values, manual_fields: [...manual], historyHint: values.historyHint };
      }),
    );
    setRowErrors((current) => ({ ...current, [key]: '' }));
    setLocalError(undefined);
  }
  async function recheck(key?: number, fillOnly = false) {
    if (!initialDraft?.job_id || rechecking) return;
    setRechecking(true);
    setLocalError(undefined);
    try {
      const path = `/ai/requests/${encodeURIComponent(requestId)}/jobs/${encodeURIComponent(initialDraft.job_id)}`;
      const analysis = await api<AssistantQuoteJob>(path);
      const document = analysis.result?.documents.find(
        (file) => file.file_id === initialDraft.file_id,
      );
      if (!document) throw new Error('Исходник КП больше недоступен.');
      const suggestions = quoteRowsFromAssistant({ ...document, review: null }, canCreate);
      setRows((current) =>
        current.map((row) => {
          if ((key !== undefined && row.key !== key) || row.source_index == null) return row;
          const proposed = suggestions[row.source_index];
          return proposed ? applyRecheck(row, proposed, canCreate, fillOnly) : row;
        }),
      );
      setFilter(false);
    } catch (error) {
      setLocalError(error);
    } finally {
      setRechecking(false);
    }
  }
  async function findLatest(
    key: number,
    supplier: string,
    nomenclature: string,
    packing: string,
    currency = '',
  ) {
    if (initialDraft || !supplier || !nomenclature || !packing) return;
    const query = new URLSearchParams({
      supplier_id: supplier,
      nomenclature_id: nomenclature,
      packing_id: packing,
    });
    if (currency) query.set('currency_id', currency);
    try {
      const result = await api<{ item: Entity | null }>(`/quote-items/latest?${query}`);
      const latest = result.item;
      if (!latest) return;
      setRows((current) =>
        current.map((row) =>
          row.key === key &&
          row.nomenclature_id === nomenclature &&
          row.packing_id === packing &&
          !row.unit_price
            ? {
                ...row,
                unit_price: String(latest.unit_price ?? ''),
                currency_id: String(latest.currency_id || row.currency_id),
                delivery_days: String(latest.delivery_days ?? row.delivery_days),
                historyHint: 'Подставлена актуальная цена из истории; её можно изменить.',
              }
            : row,
        ),
      );
    } catch {
      // История ускоряет ввод, но недоступность подсказки не блокирует ручное заполнение.
    }
  }
  async function saveReview(action: 'save' | 'post') {
    if (!initialDraft?.job_id || operation.busy) return;
    setLocalError(undefined);
    operation.setError(undefined);
    if (action === 'post') {
      const errors: Record<number, string> = {};
      for (const row of rows) {
        const message = rowProblem(row);
        if (message) errors[row.key] = message;
      }
      setRowErrors(errors);
      const first = rows.find((row) => errors[row.key]);
      const message = !supplierId
        ? 'Выберите поставщика.'
        : !rows.length
          ? 'Добавьте хотя бы одну позицию.'
          : freightError(freight);
      if (first || message) {
        if (first) {
          setFilter(false);
          setExpanded(first.key);
          if (first.original?.page) setSourcePage(first.original.page);
        }
        setLocalError(
          new Error(
            message ||
              'Заполните отмеченные строки или удалите лишние. Черновик можно сохранить с пропусками.',
          ),
        );
        return;
      }
    }
    const base = '/ai/requests/' + encodeURIComponent(requestId) + '/jobs';
    const path = base + '/' + encodeURIComponent(initialDraft.job_id);
    try {
      const response = await operation.run<{ version: number; quote_number?: string }>(
        path + '/files/' + encodeURIComponent(initialDraft.file_id) + '/review',
        { version, action, draft: reviewBody(rows, supplierId, rfqId, freight) },
      );
      if (!response) return;
      setVersion(response.version);
      setBaseline(snapshot);
      setSaved(true);
      void queryClient.invalidateQueries({
        predicate: (q) =>
          q.queryKey[0] === 'api' && String(q.queryKey[1]).startsWith('/ai/quotes?'),
      });
      for (const key of [base, path, '/ai/quotes'])
        void queryClient.invalidateQueries({ queryKey: ['api', key] });
      if (action === 'post') {
        void queryClient.invalidateQueries({
          predicate: (q) =>
            q.queryKey[0] === 'api' &&
            /^\/(nomenclatures|manufacturers|requests\/[^/]+\/items|ai\/quote-choices)/.test(
              String(q.queryKey[1]),
            ),
        });
        onSaved();
      }
    } catch (error) {
      if (error instanceof ApiError && error.field) {
        const index = Number(error.field.match(/items[.](\d+)/)?.[1]);
        const row = rows[index];
        if (row) {
          setExpanded(row.key);
          setFilter(false);
          setRowErrors({ [row.key]: error.message });
        }
      }
    }
  }
  async function save() {
    if (initialDraft) return saveReview('post');
    const active = rows.filter(
      (row) =>
        row.original ||
        row.source_request_item_id ||
        row.nomenclature_id ||
        row.packing_id ||
        row.unit_price ||
        row.currency_id ||
        row.delivery_days,
    );
    const errors: Record<number, string> = {};
    if (!supplierId) setLocalError(new Error('Выберите поставщика для квоты.'));
    else if (!active.length) setLocalError(new Error('Добавьте хотя бы одну строку квоты.'));
    if (!supplierId || !active.length) return;
    active.forEach((row) => {
      if (
        !row.nomenclature_id ||
        !row.packing_id ||
        !row.quantity ||
        !row.currency_id ||
        !row.unit_price ||
        row.delivery_days === ''
      )
        errors[row.key] = 'Выберите товар, фасовку, количество, цену, валюту и срок поставки.';
      else if (
        !Number.isInteger(Number(row.quantity)) ||
        Number(row.quantity) <= 0 ||
        !Number.isFinite(Number(row.unit_price.replace(',', '.'))) ||
        Number(row.unit_price.replace(',', '.')) < 0
      )
        errors[row.key] =
          'Количество фасовок должно быть целым числом больше нуля, цена не может быть отрицательной.';
      else if (
        row.delivery_days &&
        (!Number.isInteger(Number(row.delivery_days)) || Number(row.delivery_days) < 0)
      )
        errors[row.key] = 'Срок поставки должен быть целым числом дней.';
    });
    setRowErrors(errors);
    if (Object.keys(errors).length) {
      setLocalError(new Error('Исправьте отмеченные строки квоты.'));
      return;
    }
    const freightProblem = freightError(freight);
    if (freightProblem) {
      setLocalError(new Error(freightProblem));
      return;
    }
    try {
      await operation.run(
        `/requests/${requestId}/quote-sheets`,
        {
          supplier_id: supplierId,
          ...(rfqId ? { supplier_request_id: rfqId } : {}),
          items: active.map((row) => ({
            source_request_item_id: row.source_request_item_id || null,
            nomenclature_id: row.nomenclature_id,
            packing_id: row.packing_id,
            quantity: row.quantity.replace(',', '.'),
            unit_price: row.unit_price.replace(',', '.'),
            currency_id: row.currency_id,
            ...(row.delivery_days ? { delivery_days: Number(row.delivery_days) } : {}),
          })),
          ...(freight.enabled ? { extra_freight: freightPayload(freight) } : {}),
        },
        'POST',
      );
      onSaved();
    } catch (error) {
      if (error instanceof ApiError && error.field) {
        const index = Number(error.field.match(/items(?:\.|\[)([0-9]+)/)?.[1]);
        if (Number.isInteger(index) && active[index])
          setRowErrors((current) => ({ ...current, [active[index].key]: error.message }));
      }
    }
  }
  return (
    <Modal
      className={initialDraft ? 'draft-review' + (hideSource ? ' full-editor' : '') : ''}
      title={initialDraft ? 'Проверка черновика квоты' : 'Новая квота поставщика'}
      wide
      onClose={close}
    >
      <form
        noValidate
        onKeyDown={(event) => {
          if (initialDraft && event.key === 'Enter' && event.target instanceof HTMLInputElement)
            event.preventDefault();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {initialDraft && !hideSource && (
          <QuotePreview
            key={sourcePage}
            document={initialDraft}
            page={sourcePage}
            setPage={setSourcePage}
          />
        )}
        <div className="form-body quote-sheet-editor" inert={operation.busy}>
          {initialDraft ? (
            <div className="inline-actions">
              <span>
                {initialDraft.filename}
                {initialDraft.quotation_number && ` · КП № ${initialDraft.quotation_number}`}
                {initialDraft.quotation_date && ` · Дата ${initialDraft.quotation_date}`}
                {initialDraft.payment_terms && ` · Оплата ${initialDraft.payment_terms}`}
              </span>
              <Button type="button" variant="ghost" onClick={() => setHideSource(!hideSource)}>
                {hideSource ? 'Показать исходник' : 'Скрыть исходник'}
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() =>
                  void download(
                    `/files/${encodeURIComponent(initialDraft.file_id)}/download`,
                    initialDraft.filename,
                  ).catch(setLocalError)
                }
              >
                <Download size={15} /> Исходник КП
              </Button>
            </div>
          ) : (
            <p className="muted">
              Заполните строки подряд и сохраните квоту одним действием. Цены из актуальной истории
              подставляются при выборе фасовки.
            </p>
          )}
          {initialDraft &&
            (initialDraft.validity ||
              initialDraft.delivery_terms ||
              initialDraft.freight ||
              initialDraft.total_amount) && (
              <p className="muted">
                {[
                  initialDraft.validity && `Срок действия ${initialDraft.validity}`,
                  initialDraft.delivery_terms && `Поставка ${initialDraft.delivery_terms}`,
                  initialDraft.freight && `Доставка по КП ${initialDraft.freight}`,
                  initialDraft.total_amount && `Итого по КП ${initialDraft.total_amount}`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
          {!!initialDraft?.warnings?.length && (
            <ul className="assistant-quote-warnings" aria-label="Замечания к распознаванию">
              {initialDraft.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          )}
          {initialDraft?.items.some(
            (r) =>
              (r.unit_price != null && r.price_basis !== 'package') ||
              (r.quantity != null && r.quantity_basis !== 'package'),
          ) && (
            <p className="info-note">
              Сверьте цену и количество за фасовку. Для других единиц исходные значения указаны в
              подробностях строки.
            </p>
          )}
          <ErrorBox
            error={operation.error || localError || currencies.error || requestItems.error}
          />
          <div className="form-grid quote-sheet-header">
            <div className="field">
              <label htmlFor="field-supplier_id">Поставщик</label>
              <DirectorySelect
                field={{
                  name: 'supplier_id',
                  label: 'Поставщик',
                  type: 'select',
                  source: '/counterparties?kind=supplier',
                  required: true,
                }}
                value={supplierId}
                onChange={(value) => {
                  const nextSupplier = String(value);
                  setSupplierId(nextSupplier);
                  setRfqId('');
                  const needsHistory = rows.filter((row) => row.historyHint || !row.unit_price);
                  setRows((current) =>
                    current.map((row) =>
                      row.historyHint
                        ? {
                            ...row,
                            unit_price: '',
                            currency_id: '',
                            delivery_days: '',
                            historyHint: undefined,
                          }
                        : initialDraft &&
                            nextSupplier !== supplierId &&
                            row.original?.manufacturer_source === 'supplier' &&
                            row.details.manufacturer === row.original.manufacturer
                          ? {
                              ...row,
                              details: { ...row.details, manufacturer: '' },
                              manual_fields: [
                                ...new Set([...(row.manual_fields || []), 'details.manufacturer']),
                              ],
                            }
                          : row,
                    ),
                  );
                  needsHistory.forEach(
                    (row) =>
                      void findLatest(
                        row.key,
                        nextSupplier,
                        row.nomenclature_id,
                        row.packing_id,
                        row.historyHint ? '' : row.currency_id,
                      ),
                  );
                }}
              />
            </div>
            <label className="field">
              Запрос поставщику
              <select value={rfqId} onChange={(event) => setRfqId(event.target.value)}>
                <option value="">Без связи с запросом</option>
                {rfqs.data?.items
                  .filter(
                    (rfq) => !supplierId || !rfq.supplier_id || rfq.supplier_id === supplierId,
                  )
                  .map((rfq) => (
                    <option key={rfq.id} value={rfq.id}>
                      {String(rfq.number || rfq.request_number || date(rfq.created_at))}
                      {!rfq.supplier_id && ' · Общий запрос'}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          <ExtraFreightFields
            value={freight}
            currencies={currencies.data?.items || []}
            onChange={setFreight}
          />
          {initialDraft ? (
            <QuoteGrid
              rows={rows}
              setRows={setRows}
              patch={patchRow}
              currencies={currencies.data?.items || []}
              positions={requestItemOptions}
              remember={(item) => setKnownItems((current) => ({ ...current, [item.id]: item }))}
              expanded={expanded}
              expand={setExpanded}
              page={setSourcePage}
              errors={rowErrors}
              filter={filter}
              setFilter={setFilter}
              search={itemSearch}
              setSearch={setItemSearch}
              onRecheck={recheck}
              rechecking={rechecking}
            />
          ) : (
            <>
              <label className="field quote-item-search">
                Поиск позиции заявки
                <input
                  value={itemSearch}
                  onChange={(event) => setItemSearch(event.target.value)}
                  placeholder="Название, артикул или описание"
                />
              </label>
              <div className="quote-sheet-table-scroll">
                <table className="quote-sheet-table">
                  <thead>
                    <tr>
                      <th scope="col">№</th>

                      <th scope="col">Позиция заявки</th>
                      <th scope="col">Номенклатура</th>
                      <th scope="col">Фасовка</th>
                      <th scope="col">Кол-во</th>
                      <th scope="col">Цена</th>
                      <th scope="col">Валюта</th>
                      <th scope="col">Срок, дней</th>
                      <th scope="col">
                        <span className="sr-only">Удалить</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row, index) => {
                      const sourceItem = requestItemOptions.find(
                        (item) => item.id === row.source_request_item_id,
                      );
                      return (
                        <tr key={row.key} className={rowErrors[row.key] ? 'quote-row-error' : ''}>
                          <td>{index + 1}</td>
                          <td>
                            <select
                              aria-label={`Позиция заявки, строка ${index + 1}`}
                              value={row.source_request_item_id}
                              onChange={(event) => {
                                const item = requestItemOptions.find(
                                  (entry) => entry.id === event.target.value,
                                );
                                if (item)
                                  setKnownItems((current) => ({ ...current, [item.id]: item }));
                                const nomenclatureId = String(item?.nomenclature_id || '');
                                const packingId = String(item?.packing_id || '');
                                patchRow(row.key, {
                                  source_request_item_id: event.target.value,
                                  nomenclature_id: nomenclatureId,
                                  packing_id: packingId,
                                  quantity: String(item?.quantity || row.quantity),
                                  unit_price: '',
                                  currency_id: '',
                                });
                                if (item && (!nomenclatureId || !packingId || item.unit !== 'pcs'))
                                  setRowErrors((current) => ({
                                    ...current,
                                    [row.key]:
                                      'Сначала укажите номенклатуру и фасовку у позиции заявки.',
                                  }));
                                void findLatest(row.key, supplierId, nomenclatureId, packingId);
                              }}
                            >
                              <option value="">Отдельное предложение</option>
                              {row.source_request_item_id && !sourceItem && (
                                <option value={row.source_request_item_id}>
                                  Связанная позиция заявки
                                </option>
                              )}
                              {requestItemOptions.map((item) => (
                                <option key={item.id} value={item.id}>
                                  {String(item.nomenclature_name || item.description)}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td>{String(sourceItem?.nomenclature_name || '—')}</td>
                          <td>{String(sourceItem?.packing_name || '—')}</td>
                          <td>
                            <input
                              aria-label={`Количество, строка ${index + 1}`}
                              type="number"
                              min="1"
                              step="1"
                              value={row.quantity}
                              onChange={(event) =>
                                patchRow(row.key, { quantity: event.target.value })
                              }
                            />
                          </td>
                          <td>
                            <input
                              aria-label={`Цена, строка ${index + 1}`}
                              inputMode="decimal"
                              value={row.unit_price}
                              onChange={(event) =>
                                patchRow(row.key, {
                                  unit_price: event.target.value.replace(',', '.'),
                                  historyHint: undefined,
                                })
                              }
                            />
                            {(rowErrors[row.key] || row.historyHint) && (
                              <small className="quote-row-message">
                                {rowErrors[row.key] || row.historyHint}
                              </small>
                            )}
                          </td>
                          <td>
                            <select
                              aria-label={`Валюта, строка ${index + 1}`}
                              value={row.currency_id}
                              onChange={(event) => {
                                patchRow(row.key, { currency_id: event.target.value });
                                if (!row.unit_price)
                                  void findLatest(
                                    row.key,
                                    supplierId,
                                    row.nomenclature_id,
                                    row.packing_id,
                                    event.target.value,
                                  );
                              }}
                            >
                              <option value="">Валюта</option>
                              {currencies.data?.items.map((currency) => (
                                <option key={currency.id} value={currency.id}>
                                  {String(currency.code || currency.name)}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td>
                            <input
                              aria-label={`Срок поставки, строка ${index + 1}`}
                              type="number"
                              min="0"
                              value={row.delivery_days}
                              onChange={(event) =>
                                patchRow(row.key, { delivery_days: event.target.value })
                              }
                            />
                          </td>
                          <td>
                            <button
                              type="button"
                              className="icon-button"
                              aria-label={`Удалить строку ${index + 1}`}
                              disabled={rows.length === 1}
                              onClick={() =>
                                setRows((current) =>
                                  current.filter((entry) => entry.key !== row.key),
                                )
                              }
                            >
                              <Trash2 size={15} />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
          <Button
            type="button"
            variant="secondary"
            disabled={rows.length >= 10000}
            onClick={() => {
              const key = nextKey.current++;
              setRows((current) => [...current, blankQuoteRow(key)]);
              setExpanded(key);
              setFilter(false);
            }}
          >
            <Plus size={15} /> Добавить строку
          </Button>
          {!initialDraft && (
            <p className="quote-sheet-count">
              Строк: {rows.length}. Количество строк не связано с исходным запросом; до 10 000
              позиций в одной квоте.
            </p>
          )}
        </div>
        <div className="modal-footer">
          {initialDraft && (
            <span className="muted" role="status">
              {dirty ? 'Есть изменения' : saved ? 'Черновик сохранён' : 'Можно оставить пропуски'}
            </span>
          )}
          <Button type="button" variant="secondary" onClick={close} disabled={operation.busy}>
            {initialDraft && saved && !dirty ? 'Закрыть' : 'Отмена'}
          </Button>
          {initialDraft && (
            <Button
              type="button"
              variant="secondary"
              disabled={operation.busy || (!dirty && saved)}
              onClick={() => void saveReview('save')}
            >
              Сохранить черновик
            </Button>
          )}
          <Button type="submit" busy={operation.busy}>
            {initialDraft ? 'Сохранить и провести' : 'Сохранить квоту'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
export function RequestQuotes({
  requestId,
  onCalculate,
  onPriceReduction,
  onChanged,
}: {
  requestId: string;
  onCalculate: (quoteItemIds: string[]) => void;
  onPriceReduction?: (quoteItemIds: string[]) => void;
  onChanged?: () => void;
}) {
  const auth = useAuth();
  const canUseAssistant =
    auth.can('ai.use') &&
    auth.can('quotes.write') &&
    auth.can('finance.purchase.read') &&
    auth.can('catalog.read');
  const [importing, setImporting] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [assistantJobId, setAssistantJobId] = useState<string>();
  const [assistantDraft, setAssistantDraft] = useState<AssistantQuoteDocument>();
  const [selected, setSelected] = useState<Entity>();
  const [creating, setCreating] = useState(false);
  const [quick, setQuick] = useState(false);
  const [revision, setRevision] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const deleteCommand = useCommand();
  const freightCommand = useCommand();
  const [freightEditing, setFreightEditing] = useState(false);
  const currencies = useApi<Page>('/currencies?page_size=100');
  function refreshQuotes() {
    setRevision((value) => value + 1);
    onChanged?.();
  }
  async function removeFreight() {
    if (!selected || !window.confirm(`Снять экстрафрахт с квоты ${String(selected.quote_number)}?`))
      return;
    try {
      await freightCommand.run(
        `/quote-sheets/${String(selected.quote_sheet_id)}/extra-freight`,
        { version: selected.quote_sheet_version, extra_freight: null },
        'PUT',
        true,
      );
      setSelected(undefined);
      setRevision((value) => value + 1);
    } catch {
      /* ErrorBox displays the failure. */
    }
  }
  async function deleteQuote(whole: boolean) {
    if (
      !selected ||
      !window.confirm(
        whole
          ? `Удалить квоту ${String(selected.quote_number)} поставщика ${String(selected.supplier_name)} целиком?`
          : 'Удалить эту ошибочную позицию квоты?',
      )
    )
      return;
    try {
      const result = await deleteCommand.run<{ deleted_ids: string[] }>(
        whole
          ? `/quote-sheets/${String(selected.quote_sheet_id)}/delete`
          : `/quote-items/${selected.id}/delete`,
        { version: whole ? selected.quote_sheet_version : selected.version },
        'POST',
        true,
      );
      if (result) {
        setSelectedIds(
          (current) => new Set([...current].filter((id) => !result.deleted_ids.includes(id))),
        );
        setSelected(undefined);
        refreshQuotes();
      }
    } catch {
      /* ErrorBox displays the failure. */
    }
  }
  return (
    <>
      <div className="tab-actions">
        <Button variant="secondary" onClick={() => setCreating(true)}>
          <Plus size={16} /> Новая квота
        </Button>
        {auth.can('quotes.write') && (
          <Button variant="secondary" onClick={() => setQuick(true)}>
            <Search size={16} /> Быстрая квота
          </Button>
        )}
        {auth.can('quotes.write') && auth.can('finance.purchase.read') && (
          <Button variant="secondary" onClick={() => setImporting(true)}>
            <Upload size={16} /> Загрузить квоты XLSX
          </Button>
        )}
        {canUseAssistant && (
          <Button type="button" variant="secondary" onClick={() => setAssistantOpen(true)}>
            <Sparkles size={16} /> Сравнить КП с помощником
          </Button>
        )}
        <span className="selection-count">Выбрано позиций: {selectedIds.size}</span>
        <Button
          disabled={!selectedIds.size || selectedIds.size > 100}
          title={
            !selectedIds.size
              ? 'Сначала выберите позиции квот'
              : selectedIds.size > 100
                ? 'Один расчёт содержит до 100 позиций'
                : undefined
          }
          onClick={() => onCalculate([...selectedIds])}
        >
          Сформировать расчёт
        </Button>
        {onPriceReduction && auth.can('documents.write') && auth.can('finance.purchase.read') && (
          <Button
            variant="secondary"
            disabled={!selectedIds.size || selectedIds.size > 100}
            title={!selectedIds.size ? 'Сначала выберите позиции квот' : undefined}
            onClick={() => onPriceReduction([...selectedIds])}
          >
            Создать запрос на снижение
          </Button>
        )}
        {selectedIds.size > 100 && (
          <small className="field-error">Один расчёт содержит до 100 позиций.</small>
        )}
      </div>
      <Collection
        title="Позиции квот"
        description="Отметьте нужные строки разных поставщиков и валют. «Цена, ₽» — пересчёт по курсам опубликованного профиля расчёта, чтобы сравнить поставщиков. Выбор сохраняется при перелистывании страниц."
        endpoint={`/requests/${requestId}/quote-items`}
        refreshKey={revision}
        pageSize={100}
        selection={{
          disabled: blocked,
          selectedIds,
          onToggle: (id) =>
            setSelectedIds((current) => {
              const next = new Set(current);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              return next;
            }),
          onSelectPage: (ids, checked) =>
            setSelectedIds((current) => {
              const next = new Set(current);
              ids.forEach((id) => {
                if (checked) next.add(id);
                else next.delete(id);
              });
              return next;
            }),
        }}
        onSelect={setSelected}
        columns={[
          {
            key: 'quote_number',
            label: 'Квота',
            render: (row) =>
              blocked(row) ? (
                <span className="stacked">
                  {String(row.quote_number)}
                  <Badge value="Запрет по CAS" tone="red" />
                </span>
              ) : row.extra_freight ? (
                <span className="stacked">
                  <span>{String(row.quote_number)}</span>
                  <span title={freightLabel(row.extra_freight as Entity)}>
                    <Badge value="Экстрафрахт" tone="amber" />
                  </span>
                </span>
              ) : (
                String(row.quote_number)
              ),
          },
          { key: 'nomenclature_name', label: 'Номенклатура', render: quoteName },
          { key: 'article', label: 'Артикул' },
          { key: 'manufacturer', label: 'Производитель' },
          { key: 'packing_name', label: 'Фасовка' },
          { key: 'quantity', label: 'Количество', render: (row) => decimal(row.quantity) },
          { key: 'supplier_name', label: 'Поставщик' },
          {
            key: 'unit_price',
            label: 'Цена',
            render: (row) => (
              <span className={row.price_reduction_id ? 'quote-price-reduced' : undefined}>
                {decimal(row.unit_price)}
                {Boolean(row.previous_unit_price) && (
                  <small className="previous-price">
                    {' '}
                    · была {decimal(row.previous_unit_price)}
                  </small>
                )}
                {Boolean(row.discount_percent) && (
                  <Badge value={`Снижение −${decimal(row.discount_percent)}%`} tone="green" />
                )}
              </span>
            ),
          },
          { key: 'currency_code', label: 'Валюта' },
          {
            key: 'unit_price_rub',
            label: 'Цена, ₽',
            sortable: false,
            render: (row) =>
              row.unit_price_rub === null || row.unit_price_rub === undefined ? (
                <span title="Нет курса этой валюты в опубликованном профиле расчёта">—</span>
              ) : (
                <strong title="Пересчёт по курсам опубликованного профиля расчёта">
                  {decimal(row.unit_price_rub)}
                </strong>
              ),
          },
          { key: 'delivery_days', label: 'Срок, дней' },
        ]}
      />
      {creating && (
        <QuoteSheetEditor
          requestId={requestId}
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            refreshQuotes();
          }}
        />
      )}
      {quick && (
        <QuickQuoteDialog
          requestId={requestId}
          onClose={() => setQuick(false)}
          onSaved={() => {
            setQuick(false);
            refreshQuotes();
          }}
        />
      )}
      {importing && (
        <TableImportDialog
          requestId={requestId}
          kind="quotes"
          onClose={() => setImporting(false)}
          onSuccess={refreshQuotes}
        />
      )}
      {canUseAssistant && assistantOpen && !assistantDraft && (
        <QuoteAssistant
          requestId={requestId}
          jobId={assistantJobId}
          canUpload={auth.can('files.upload')}
          onChangeJob={setAssistantJobId}
          onClose={() => setAssistantOpen(false)}
          onReview={setAssistantDraft}
        />
      )}
      {canUseAssistant && assistantOpen && assistantDraft && (
        <QuoteSheetEditor
          requestId={requestId}
          initialDraft={assistantDraft}
          onClose={() => setAssistantDraft(undefined)}
          onSaved={() => {
            setAssistantDraft(undefined);
            refreshQuotes();
          }}
        />
      )}
      {selected && freightEditing && (
        <RecordForm
          title={`Экстрафрахт · квота ${String(selected.quote_number)}`}
          endpoint={`/quote-sheets/${String(selected.quote_sheet_id)}/extra-freight`}
          method="PUT"
          command
          extra={{ version: selected.quote_sheet_version }}
          initial={{
            amount: (selected.extra_freight as Entity | null)?.amount || '',
            currency_id: (selected.extra_freight as Entity | null)?.currency_id || '',
            comment: (selected.extra_freight as Entity | null)?.comment || '',
          }}
          fields={[
            { name: 'amount', label: 'Рекомендуем заложить', type: 'decimal', required: true },
            {
              name: 'currency_id',
              label: 'Валюта',
              type: 'select',
              required: true,
              options: (currencies.data?.items || []).map((currency) => ({
                value: String(currency.id),
                label: String(currency.code || currency.name),
              })),
            },
            { name: 'comment', label: 'Комментарий', type: 'textarea' },
          ]}
          transform={(values) => ({
            version: values.version,
            extra_freight: {
              amount: String(values.amount).replace(',', '.'),
              currency_id: values.currency_id,
              comment: String(values.comment || ''),
            },
          })}
          note={`Отметка относится ко всей квоте ${String(selected.quote_number)} поставщика ${String(selected.supplier_name)}: в расчёте при выборе её позиций справа появится напоминание с этой суммой.`}
          onClose={() => setFreightEditing(false)}
          onSuccess={() => {
            setFreightEditing(false);
            setSelected(undefined);
            setRevision((value) => value + 1);
          }}
        />
      )}
      {selected && !freightEditing && (
        <Modal
          title={`Квота ${String(selected.quote_number)} · ${String(selected.supplier_name)}`}
          onClose={() => setSelected(undefined)}
        >
          <div className="form-body">
            <ErrorBox error={deleteCommand.error} />
            <DetailPairs
              values={{
                Номенклатура: quoteName(selected),
                Артикул: selected.article,
                Производитель: selected.manufacturer,
                ...(selected.offer_details
                  ? {
                      'Название по КП': (selected.offer_details as Entity).name,
                      'CAS по КП': (selected.offer_details as Entity).cas,
                      'Группа по КП': (selected.offer_details as Entity).product_group,
                      'Хранение по КП': (selected.offer_details as Entity).storage_temperature,
                      'Опасность по КП': (selected.offer_details as Entity).transport_hazard,
                      'Фасовка по КП': (selected.offer_details as Entity).packaging,
                    }
                  : {}),
                Фасовка: selected.packing_name,
                Поставщик: selected.supplier_name,
                Количество: decimal(selected.quantity),
                Цена: `${decimal(selected.unit_price)} ${String(selected.currency_code || '')}`,
                'Срок поставки': selected.delivery_days,
                'Действует до': date(selected.valid_until),
                Экстрафрахт: selected.extra_freight
                  ? freightLabel(selected.extra_freight as Entity) || 'Да'
                  : 'Нет',
              }}
            />
            {auth.can('quotes.write') && auth.can('finance.purchase.read') && (
              <div className="inline-actions">
                <Button variant="secondary" onClick={() => setFreightEditing(true)}>
                  {selected.extra_freight ? 'Изменить экстрафрахт' : 'Отметить экстрафрахт'}
                </Button>
                {Boolean(selected.extra_freight) && (
                  <Button
                    variant="ghost"
                    busy={freightCommand.busy}
                    onClick={() => void removeFreight()}
                  >
                    Снять экстрафрахт
                  </Button>
                )}
              </div>
            )}
            <ErrorBox error={freightCommand.error} />
            {auth.can('quotes.write') && (
              <div className="inline-actions">
                <Button
                  variant="secondary"
                  busy={deleteCommand.busy}
                  onClick={() => void deleteQuote(false)}
                >
                  <Trash2 size={16} /> Удалить позицию
                </Button>
                <Button
                  variant="secondary"
                  busy={deleteCommand.busy}
                  onClick={() => void deleteQuote(true)}
                >
                  Удалить квоту целиком
                </Button>
              </div>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
