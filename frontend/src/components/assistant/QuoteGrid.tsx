import { ChevronDown, ChevronRight, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { useAuth } from '../../app/Auth';
import { CasHint, choicesPath, QuoteChoice } from './QuoteChoices';
import type { ChoiceKey, ChoiceLists } from './QuoteChoices';
import { DirectorySelect } from '../Form';
import { Button, ErrorBox } from '../ui';
import { useApi } from '../../lib/hooks';
import type { Entity, Page } from '../../lib/types';
import { applyCataloguePlan, rejectInferred } from './quoteTypes';
import type { OfferDetails, QuoteDraft } from './quoteTypes';
import { quoteMatchLabels, quoteSourcePrice, quoteSourceQuantity } from './QuoteAssistant';

function AssistantPackingSelect({
  row,
  rowNumber,
  onChange,
}: {
  row: QuoteDraft;
  rowNumber: number;
  onChange: (id: string, label?: string) => void;
}) {
  const packings = useApi<Page>(
    row.nomenclature_id
      ? `/nomenclatures/${encodeURIComponent(row.nomenclature_id)}/packings`
      : null,
  );
  const proposed = row.original?.candidates.find(
    (candidate) => candidate.nomenclature_id === row.nomenclature_id,
  )?.packings;
  const options =
    packings.data?.items.map((item) => ({
      id: item.id,
      name: String(item.display_name || item.name || `${item.value} ${item.unit}`),
    })) ||
    proposed ||
    [];

  return (
    <>
      <select
        aria-label={`Фасовка, строка ${rowNumber}`}
        value={row.packing_id}
        disabled={!row.nomenclature_id}
        onChange={(event) =>
          onChange(event.target.value, options.find((p) => p.id === event.target.value)?.name)
        }
      >
        <option value="">Выберите фасовку</option>
        {row.packing_id && !options.some((item) => item.id === row.packing_id) && (
          <option value={row.packing_id}>
            {row.original?.packaging || 'Фасовка из черновика'}
          </option>
        )}
        {options.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </select>
      <ErrorBox error={packings.error} retry={packings.refresh} />
    </>
  );
}

const labels = {
  article: 'Артикул',
  supplier_article: 'Артикул поставщика',
  manufacturer: 'Производитель',
  product_group: 'Группа',
  storage_temperature: 't °C',
  transport_hazard: 'Опасность',
  name: 'Название',
  name_ru: 'Название на русском',
  purity: 'Чистота / концентрация',
  notes: 'Примечание',
  cas: 'CAS',
  packaging: 'Фасовка по КП',
};
export function rowProblem(row: QuoteDraft) {
  const missing = [
    !row.nomenclature_id && row.catalog_action !== 'product' && 'товар',
    row.catalog_action === 'product' && !row.details.name.trim() && 'название',
    row.catalog_action === 'product' && !row.details.article.trim() && 'артикул',
    !row.packing_id && !(row.catalog_action && row.details.packaging.trim()) && 'фасовку',
    !row.quantity && 'количество',
    !row.unit_price.trim() && 'цену',
    !row.currency_id && 'валюту',
    !row.delivery_days && 'срок',
  ].filter(Boolean);
  if (missing.length) return 'Укажите ' + missing.join(', ') + '.';
  if (!/^\d+$/.test(row.quantity) || Number(row.quantity) < 1)
    return 'Укажите целое количество фасовок больше нуля.';
  if (!/^\d+([.,]\d{1,8})?$/.test(row.unit_price.trim())) return 'Проверьте цену за фасовку.';
  if (!/^\d+$/.test(row.delivery_days) || Number(row.delivery_days) > 2147483647)
    return 'Проверьте срок в днях.';
  return '';
}
export function QuoteGrid({
  rows,
  setRows,
  patch,
  currencies,
  positions,
  remember,
  expanded,
  expand,
  errors,
  page,
  filter,
  setFilter,
  search,
  setSearch,
  onRecheck,
  rechecking,
}: {
  rows: QuoteDraft[];
  setRows: Dispatch<SetStateAction<QuoteDraft[]>>;
  patch: (key: number, values: Partial<QuoteDraft>) => void;
  currencies: Entity[];
  positions: Entity[];
  remember: (item: Entity) => void;
  expanded?: number;
  expand: (key?: number) => void;
  errors: Record<number, string>;
  page: (n: number) => void;
  filter: boolean;
  setFilter: (value: boolean) => void;
  search: string;
  setSearch: (s: string) => void;
  onRecheck: (key?: number, fillOnly?: boolean) => Promise<void>;
  rechecking: boolean;
}) {
  const auth = useAuth();
  const canCreate = auth.can('catalog.write') || auth.can('requests.write');
  const choices = useApi<ChoiceLists>(choicesPath);
  const [removed, setRemoved] = useState<{ row: QuoteDraft; index: number }>();
  const [brand, setBrand] = useState('');
  const [batch, setBatch] = useState(false);
  const [editing, setEditing] = useState<number>();
  const empty = rows.filter((r) => !r.details.manufacturer.trim()).length;
  const needs = rows.filter(rowProblem).length;
  const pending = rows.filter((r) => r.catalog_action).length;
  const conflicts = rows.filter(
    (r) =>
      Boolean(r.original?.match_conflicts?.length) ||
      Object.values(r.original?.field_evidence || {}).some((field) => field.status === 'conflict'),
  ).length;
  const needsReview = rows.reduce(
    (total, row) =>
      total +
      Object.values(row.original?.field_evidence || {}).filter(
        (field) => field.status === 'requires_document' || field.status === 'conflict',
      ).length,
    0,
  );
  const eligible = rows.filter(
    (row) =>
      !row.catalog_action && Boolean(applyCataloguePlan(row, canCreate, true).catalog_action),
  );
  const autoPending = rows.filter(
    (row) => row.catalog_action && row.catalog_manual === false,
  ).length;
  return (
    <div className="review-grid">
      <div className="review-tools">
        <strong>Позиций · {rows.length}</strong>
        <button
          className="review-toggle"
          type="button"
          aria-pressed={filter}
          onClick={() => setFilter(!filter)}
        >
          Незаполненные · {needs}
        </button>
        <button
          className="review-toggle"
          type="button"
          disabled={rechecking}
          onClick={() => void onRecheck(undefined, true)}
        >
          {rechecking ? 'Проверяем…' : 'Дозаполнить все позиции'}
        </button>
        <button
          className="review-toggle"
          type="button"
          disabled={rechecking}
          onClick={() => void onRecheck()}
        >
          Перепроверить все позиции
        </button>
        <button
          className="review-toggle"
          type="button"
          onClick={() => setRows((current) => current.map(rejectInferred))}
        >
          Отменить предложенные изменения ИИ
        </button>
        <button
          className="review-toggle"
          type="button"
          aria-expanded={batch}
          onClick={() => setBatch(!batch)}
        >
          Общий производитель
        </button>
        {canCreate && eligible.length > 0 && (
          <button
            type="button"
            className="review-toggle"
            onClick={() => {
              const keys = new Set(eligible.map((r) => r.key));
              setRows((current) =>
                current.map((r) => (keys.has(r.key) ? applyCataloguePlan(r, canCreate, true) : r)),
              );
              setFilter(false);
            }}
          >
            Принять подтверждённые предложения каталога · {eligible.length}
          </button>
        )}
        {autoPending > 0 && (
          <button
            type="button"
            className="review-toggle"
            onClick={() =>
              setRows((current) =>
                current.map((r) =>
                  r.catalog_action && r.catalog_manual === false
                    ? { ...r, catalog_action: '', catalog_manual: true }
                    : r,
                ),
              )
            }
          >
            Отменить автосоздание · {autoPending}
          </button>
        )}
        {removed && (
          <button
            type="button"
            className="review-toggle"
            onClick={() => {
              setRows((list) => [
                ...list.slice(0, removed.index),
                removed.row,
                ...list.slice(removed.index),
              ]);
              setRemoved(undefined);
              setFilter(false);
            }}
          >
            Вернуть строку {removed.index + 1}
          </button>
        )}
      </div>
      <p className="muted">
        Заполнено основных полей · {rows.length - needs} из {rows.length}. Новых товаров ·{' '}
        {rows.filter((r) => r.catalog_action === 'product').length}; новых фасовок ·{' '}
        {rows.filter((r) => r.catalog_action === 'packing').length}; конфликтующих позиций ·{' '}
        {conflicts}; критических полей на проверке · {needsReview}.
      </p>
      {batch && (
        <div className="review-tools">
          <input
            aria-label="Общий производитель"
            placeholder="Производитель для пустых ячеек"
            value={brand}
            maxLength={700}
            onChange={(e) => setBrand(e.target.value)}
          />
          <Button
            variant="secondary"
            type="button"
            disabled={!brand.trim() || !empty}
            onClick={() => {
              setRows((list) =>
                list.map((r) =>
                  r.details.manufacturer.trim()
                    ? r
                    : {
                        ...r,
                        details: { ...r.details, manufacturer: brand.trim() },
                        manual_fields: [
                          ...new Set([...(r.manual_fields || []), 'details.manufacturer']),
                        ],
                      },
                ),
              );
              setBatch(false);
            }}
          >
            Заполнить пустые · {empty}
          </Button>
        </div>
      )}
      <ErrorBox error={choices.error} retry={choices.refresh} />
      {!!pending && (
        <p className="info-note">
          Запланировано новых товаров и фасовок · {pending}. Проверьте строки перед проведением
          квоты. Каталог изменится только при проведении.
        </p>
      )}
      <div className="review-line review-head">
        {[
          '№',
          'Артикул',
          'Производитель',
          'Фасовка',
          'Кол-во',
          'Цена / уп.',
          'Вал.',
          'Срок, дн.',
          '',
        ].map((label) => (
          <span key={label}>{label}</span>
        ))}
      </div>
      {!rows.length && <p>Строк пока нет. Добавьте позицию вручную или верните удалённую.</p>}
      {filter && !needs && <p>Все обязательные поля заполнены.</p>}
      {rows.map((row, i) => {
        const n = i + 1;
        const issue = rowProblem(row);
        const open = expanded === row.key;
        if (filter && editing !== row.key && !issue && !open && !errors[row.key]) return null;
        const original = row.original;
        const update = (v: Partial<QuoteDraft>) => patch(row.key, v);
        const field = (key: keyof OfferDetails) => (
          <input
            aria-label={labels[key] + ', строка ' + n}
            title={row.details[key] || labels[key]}
            value={row.details[key]}
            placeholder={key === 'article' ? row.details.name || labels[key] : labels[key]}
            maxLength={key === 'purity' ? 200 : 700}
            onChange={(e) =>
              update({
                details: { ...row.details, [key]: e.target.value },
                ...(key === 'packaging' && {
                  catalog_manual: true,
                  ...(row.packing_id && { packing_id: '', catalog_action: '' as const }),
                }),
                ...((key === 'article' || key === 'cas') && {
                  catalog_manual: true,
                  ...(row.nomenclature_id || row.catalog_manual === false
                    ? { nomenclature_id: '', packing_id: '', catalog_action: '' as const }
                    : {}),
                }),
                ...(key === 'manufacturer' &&
                  row.catalog_action === 'packing' &&
                  row.catalog_manual === false && {
                    catalog_manual: true,
                    catalog_action: '' as const,
                  }),
              })
            }
          />
        );
        const selectProduct = (value: string) => {
          const details = { ...row.details };
          for (const key of [
            'manufacturer',
            'product_group',
            'storage_temperature',
            'transport_hazard',
          ] as const) {
            const evidence = original?.field_evidence?.[key];
            if (
              value !== row.nomenclature_id &&
              evidence?.source === 'catalog' &&
              details[key] === String(evidence.suggested_value ?? '') &&
              !row.manual_fields?.includes(`details.${key}`)
            ) {
              details[key] = '';
            }
          }
          update({
            details,
            nomenclature_id: value,
            packing_id: '',
            catalog_action: '',
            catalog_manual: true,
          });
        };
        const action = row.nomenclature_id ? 'packing' : 'product';
        const choice = (key: ChoiceKey) => (
          <QuoteChoice
            kind={key}
            rowNumber={n}
            value={row.details[key]}
            options={choices.data?.[key] || []}
            editable={auth.can('catalog.write')}
            onChange={(value) => update({ details: { ...row.details, [key]: value } })}
          />
        );
        const firstCurrency =
          original?.currency && !original.currency_id ? original.currency + ' ?' : 'Вал.';
        return (
          <section
            key={row.key}
            className="review-entry"
            data-open={open}
            data-error={!!errors[row.key]}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setEditing(undefined);
            }}
            onFocus={() => {
              setEditing(row.key);
              if (original?.page) page(original.page);
            }}
          >
            <div className="review-line">
              <button
                className="review-expand"
                type="button"
                aria-label={'Подробности, строка ' + n}
                title={issue || 'Поля заполнены'}
                data-incomplete={Boolean(issue)}
                aria-expanded={open}
                onClick={() => {
                  expand(open ? undefined : row.key);
                  if (original?.page) page(original.page);
                }}
              >
                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                {n}
              </button>
              <label data-label="Артикул">{field('article')}</label>
              <label data-label="Производитель">{field('manufacturer')}</label>
              <label data-label="Фасовка">{field('packaging')}</label>
              <label data-label="Кол-во уп.">
                <input
                  aria-label={'Количество, строка ' + n}
                  title="Количество фасовок"
                  type="number"
                  min="1"
                  step="1"
                  value={row.quantity}
                  onChange={(e) => update({ quantity: e.target.value })}
                />
              </label>
              <label data-label="Цена / уп.">
                <input
                  aria-label={'Цена, строка ' + n}
                  title="Цена за одну фасовку"
                  inputMode="decimal"
                  maxLength={64}
                  placeholder="Цена"
                  value={row.unit_price}
                  onChange={(e) => update({ unit_price: e.target.value.replace(',', '.') })}
                />
              </label>
              <label data-label="Валюта">
                <select
                  aria-label={'Валюта, строка ' + n}
                  value={row.currency_id}
                  onChange={(e) => update({ currency_id: e.target.value })}
                >
                  <option value="">{firstCurrency}</option>
                  {row.currency_id && !currencies.some((c) => c.id === row.currency_id) && (
                    <option value={row.currency_id}>{original?.currency || '…'}</option>
                  )}
                  {currencies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {String(c.code || c.name)}
                    </option>
                  ))}
                </select>
              </label>
              <label data-label="Срок, дн.">
                <input
                  aria-label={'Срок поставки, строка ' + n}
                  title={original?.lead_time || 'Срок поставки в днях'}
                  type="number"
                  min="0"
                  step="1"
                  value={row.delivery_days}
                  onChange={(e) => update({ delivery_days: e.target.value })}
                />
              </label>
              <button
                type="button"
                className="icon-button"
                title="Удалить строку"
                aria-label={'Удалить строку ' + n}
                onClick={() => {
                  setRemoved({ row, index: i });
                  setRows((list) => list.filter((r) => r.key !== row.key));
                  if (open) expand();
                }}
              >
                <Trash2 size={16} />
              </button>
            </div>
            <div className="review-properties">
              {choice('product_group')}
              {choice('storage_temperature')}
              {choice('transport_hazard')}
            </div>
            <div className="review-status">
              {canCreate && !row.packing_id && (
                <button
                  className="review-toggle"
                  type="button"
                  aria-pressed={!!row.catalog_action}
                  onClick={() => {
                    update({
                      catalog_action: row.catalog_action ? '' : action,
                      catalog_manual: true,
                    });
                    if (!row.catalog_action) expand(row.key);
                  }}
                >
                  {row.catalog_action
                    ? 'Отменить создание'
                    : action === 'product'
                      ? '+ Создать номенклатуру'
                      : '+ Добавить фасовку'}
                </button>
              )}
              {row.catalog_action && (
                <strong>
                  {row.catalog_action === 'product' ? 'Новый товар и фасовка' : 'Новая фасовка'} ·{' '}
                  {row.details.packaging}
                </strong>
              )}
              {row.packing_id && <span>Фасовка выбрана</span>}
              {!row.catalog_action && !row.packing_id && original?.catalog_review_reason && (
                <span>{original.catalog_review_reason}</span>
              )}
              {!row.catalog_action &&
                !row.nomenclature_id &&
                Boolean(original?.candidates.length) && (
                  <span>Проверьте совпадения в каталоге</span>
                )}
              {original?.manufacturer_source === 'supplier' &&
                row.details.manufacturer === original.manufacturer && <span>Бренд поставщика</span>}
              {original?.lead_time && <span>Срок по КП {original.lead_time}</span>}
              {!!original?.warnings?.length && (
                <span className="field-error">{original.warnings.join(' ')}</span>
              )}
              {row.source_version && <span>При проведении заполним позицию заявки</span>}
            </div>
            <CasHint
              cas={row.details.cas}
              details={row.details}
              apply={(values) => update({ details: { ...row.details, ...values } })}
            />
            {(errors[row.key] || issue) && (
              <button
                type="button"
                className={'review-note ' + (errors[row.key] ? 'field-error' : 'muted')}
                onClick={() => expand(row.key)}
              >
                {errors[row.key] || issue}
              </button>
            )}
            {open && (
              <div className="review-more">
                {original && (
                  <div className="review-raw">
                    <strong>{original.name || 'Строка КП'}</strong>
                    <span>
                      {quoteMatchLabels[original.match_status]}
                      {original.page ? ' · стр. ' + original.page : ''}
                    </span>
                    {original.manufacturer && (
                      <span>
                        {original.manufacturer_source === 'supplier'
                          ? 'Бренд поставщика'
                          : original.manufacturer_source === 'catalog'
                            ? 'Производитель из каталога'
                            : 'Производитель по КП'}
                        : {original.manufacturer}
                      </span>
                    )}
                    {original.quantity != null && (
                      <span>Количество по КП {quoteSourceQuantity(original)}</span>
                    )}
                    {original.unit_price != null && (
                      <span>Цена по КП {quoteSourcePrice(original)}</span>
                    )}
                    {original.packaging && <span>Фасовка по КП {original.packaging}</span>}
                    {original.sheet && (
                      <span>
                        Лист {original.sheet}
                        {original.row ? `, строка ${original.row}` : ''}
                      </span>
                    )}
                    {original.cas_raw && original.cas_raw !== original.cas && (
                      <span>CAS в КП: {original.cas_raw}</span>
                    )}
                    {original.purity && <span>Чистота / концентрация: {original.purity}</span>}
                    {original.name_ru && <span>Перевод ИИ: {original.name_ru}</span>}
                    {original.supplier_article && (
                      <span>Артикул поставщика: {original.supplier_article}</span>
                    )}
                    {original.brand && <span>Бренд: {original.brand}</span>}
                    {original.line_total && (
                      <span>
                        Сумма по КП: {original.line_total} {original.currency || ''}
                      </span>
                    )}
                    {original.notes && <span>Примечание: {original.notes}</span>}
                    {(Object.keys(labels) as (keyof OfferDetails)[]).map((field) => {
                      const evidence = original.field_evidence?.[field];
                      if (!evidence) return null;
                      if (evidence.status === 'conflict')
                        return (
                          <span key={field} className="field-error">
                            {labels[field]}: по КП {evidence.original_value}, в каталоге{' '}
                            {evidence.catalog_value}. Требуется проверка.
                          </span>
                        );
                      if (evidence.status === 'requires_document')
                        return (
                          <span key={field}>{labels[field]}: требуется документация товара</span>
                        );
                      return (
                        evidence.source && (
                          <span key={field}>
                            {labels[field]}:{' '}
                            {evidence.source === 'catalog'
                              ? 'из каталога'
                              : evidence.source === 'supplier'
                                ? 'собственный бренд поставщика'
                                : evidence.source === 'model'
                                  ? 'предложено ИИ'
                                  : 'из КП'}
                          </span>
                        )
                      );
                    })}
                    <button
                      className="review-toggle"
                      type="button"
                      disabled={rechecking}
                      onClick={() => void onRecheck(row.key)}
                    >
                      Перепроверить позицию
                    </button>
                    <button
                      className="review-toggle"
                      type="button"
                      onClick={() =>
                        setRows((current) =>
                          current.map((r) => (r.key === row.key ? rejectInferred(r) : r)),
                        )
                      }
                    >
                      Отклонить подсказки ИИ
                    </button>
                  </div>
                )}
                <label className="field double">Название{field('name')}</label>
                <label className="field double">Название на русском{field('name_ru')}</label>
                <label className="field double">
                  Артикул поставщика{field('supplier_article')}
                </label>
                <label className="field double">Чистота / концентрация{field('purity')}</label>
                <label className="field double">Примечания{field('notes')}</label>
                <label className="field double">CAS{field('cas')}</label>
                <label className="field double">
                  Поиск позиции заявки
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Название или артикул"
                  />
                </label>
                <label className="field double">
                  Позиция заявки
                  <select
                    aria-label={'Позиция заявки, строка ' + n}
                    value={row.source_request_item_id}
                    onChange={(e) => {
                      const item = positions.find((p) => p.id === e.target.value);
                      if (item) remember(item);
                      update({
                        source_request_item_id: e.target.value,
                        source_version:
                          item &&
                          (!item.nomenclature_id ||
                            !item.packing_id ||
                            item.quantity == null ||
                            item.unit !== 'pcs')
                            ? Number(item.version)
                            : null,
                      });
                    }}
                  >
                    <option value="">Отдельное предложение</option>
                    {row.source_request_item_id &&
                      !positions.some((p) => p.id === row.source_request_item_id) && (
                        <option value={row.source_request_item_id}>Связанная позиция</option>
                      )}
                    {positions.map((item) => (
                      <option key={item.id} value={item.id}>
                        {[
                          item.position_number,
                          item.nomenclature_name || item.description,
                          item.packing_name,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </option>
                    ))}
                  </select>
                  {!!original?.request_candidates?.length && (
                    <span className="muted">
                      Возможные позиции заявки:{' '}
                      {original.request_candidates
                        .map((candidate) =>
                          [candidate.description, candidate.packaging].filter(Boolean).join(' · '),
                        )
                        .join('; ')}
                    </span>
                  )}
                </label>
                <div className="field double">
                  <label htmlFor={'field-assistant-nomenclature-' + row.key}>
                    Номенклатура, строка {n}
                  </label>
                  <DirectorySelect
                    field={{
                      name: 'assistant-nomenclature-' + row.key,
                      label: 'Номенклатура',
                      source: '/nomenclatures',
                      formatLabel: (r) =>
                        [r.name, r.article, r.manufacturer].filter(Boolean).join(' · '),
                    }}
                    value={row.nomenclature_id}
                    onChange={(v) => selectProduct(String(v || ''))}
                  />
                  {!row.nomenclature_id && Boolean(original?.candidates.length) && (
                    <select
                      aria-label={'Совпадения из каталога, строка ' + n}
                      value=""
                      onChange={(e) => selectProduct(e.target.value)}
                    >
                      <option value="">Найденные совпадения</option>
                      {original?.candidates.map((c) => (
                        <option key={c.nomenclature_id} value={c.nomenclature_id}>
                          {[c.name, c.article, c.cas, c.manufacturer, c.purity]
                            .filter(Boolean)
                            .join(' · ')}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                <label className="field double">
                  Фасовка в каталоге
                  <AssistantPackingSelect
                    row={row}
                    rowNumber={n}
                    onChange={(id, label) =>
                      update({
                        packing_id: id,
                        catalog_action: '',
                        catalog_manual: true,
                        ...(label && { details: { ...row.details, packaging: label } }),
                      })
                    }
                  />
                </label>
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
