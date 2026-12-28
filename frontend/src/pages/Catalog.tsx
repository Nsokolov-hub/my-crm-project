import { Pencil, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../app/Auth';
import { Collection } from '../components/Collection';
import { AssistantChat } from '../components/assistant/AssistantChat';
import { RecordForm } from '../components/Form';
import {
  Badge,
  Button,
  DataTable,
  DetailPairs,
  ErrorBox,
  Loading,
  Modal,
  PageHeading,
  Pagination,
  Section,
} from '../components/ui';
import { api } from '../lib/api';
import { useApi, useCommand, useDebounced } from '../lib/hooks';
import type { Entity, Field, Page } from '../lib/types';
import { ManufacturerRegistry } from './Manufacturers';

type Packing = Entity & { value: string; unit: string; display_name: string };
type Nomenclature = Entity & {
  name: string;
  article?: string;
  manufacturer?: string;
  manufacturer_id?: string;
  manufacturer_code?: number;
  umbrella_name?: string;
  product_group_name?: string;
  cas?: string;
  linear_formula?: string;
  description?: string;
  storage_temperature?: string;
  transport_hazard?: string;
  created_by_id?: string;
  publish_to_site?: boolean;
  site_product_id?: string | null;
  packings: Packing[];
};

const nomenclatureFields: Field[] = [
  { name: 'name', label: 'Название', required: true, wide: true },
  { name: 'article', label: 'Артикул' },
  {
    name: 'manufacturer_id',
    label: 'Производитель',
    type: 'select',
    source: '/manufacturers',
    labelKey: 'label',
    help: 'Из реестра производителей. Нет в списке — добавьте здесь же.',
    create: {
      title: 'Новый производитель',
      endpoint: '/manufacturers',
      fields: [{ name: 'name', label: 'Название', required: true }],
    },
  },
  { name: 'purity', label: 'Чистота' },
  { name: 'product_group_id', label: 'Товарная группа', type: 'select', source: '/product-groups' },
  { name: 'cas', label: 'CAS' },
  { name: 'linear_formula', label: 'Линейная формула' },
  {
    name: 'storage_temperature',
    label: 'Температурный режим',
    placeholder: '2-8; -20; -70; 1-25',
    help: 'Температура или диапазон в °C. Обязательно при загрузке квот для товаров, кроме колонок.',
  },
  {
    name: 'transport_hazard',
    label: 'UN (опасность)',
    placeholder: 'UN, UN1234 или Не опасный',
    help: 'Укажите данные поставщика; неизвестное значение не считается «Не опасный».',
  },
  { name: 'description', label: 'Описание', type: 'textarea' },
  { name: 'packing_value', label: 'Первая фасовка — значение', type: 'decimal', required: true },
  {
    name: 'packing_unit',
    label: 'Первая фасовка — единица',
    required: true,
    placeholder: 'mg, g, ml…',
  },
];
const packingFields: Field[] = [
  { name: 'value', label: 'Значение', type: 'decimal', required: true },
  { name: 'unit', label: 'Единица', required: true, placeholder: 'mg, g, ml…' },
  { name: 'display_name', label: 'Название для показа' },
];
const editFields = nomenclatureFields.filter((field) => !field.name.startsWith('packing_'));

export function Catalog() {
  const auth = useAuth();
  const canCreate = auth.can('catalog.write') || auth.can('requests.write');
  const [tab, setTab] = useState<'nomenclature' | 'legacy' | 'groups' | 'makers'>('nomenclature');
  const [search, setSearch] = useState('');
  const [cas, setCas] = useState('');
  const [maker, setMaker] = useState('');
  const [article, setArticle] = useState('');
  const [group, setGroup] = useState<Entity>();
  const [groupRevision, setGroupRevision] = useState(0);
  const debounced = useDebounced(search, 300);
  const [page, setPage] = useState(1);
  const list = useApi<Page<Nomenclature>>(
    `/nomenclatures?page=${page}&page_size=25&q=${encodeURIComponent(debounced)}&cas=${encodeURIComponent(cas)}&manufacturer=${encodeURIComponent(maker)}&article=${encodeURIComponent(article)}`,
  );
  const [selected, setSelected] = useState<Nomenclature>();
  const [assistantProductId, setAssistantProductId] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [addingPacking, setAddingPacking] = useState(false);
  const [editing, setEditing] = useState(false);
  const [legacySelected, setLegacySelected] = useState<Entity>();
  const [legacyRevision, setLegacyRevision] = useState(0);
  const [error, setError] = useState<unknown>();
  const archive = useCommand();
  const canEditSelected =
    auth.can('catalog.write') ||
    (auth.can('requests.write') && selected?.created_by_id === auth.session?.user.id);

  async function removeSelected() {
    if (
      !selected ||
      !window.confirm(
        `Удалить «${selected.name}» из номенклатуры? Ранее созданные документы сохранятся.`,
      )
    )
      return;
    try {
      const result = await archive.run<Nomenclature>(
        `/nomenclatures/${selected.id}`,
        { version: selected.version, active: false },
        'PATCH',
      );
      if (result) {
        setSelected(undefined);
        list.refresh();
      }
    } catch {
      /* error is displayed in the detail modal */
    }
  }

  async function refreshSelected(id: string) {
    try {
      setSelected(await api<Nomenclature>(`/nomenclatures/${id}`));
      list.refresh();
    } catch (cause) {
      setError(cause);
    }
  }

  return (
    <>
      <PageHeading
        title="Номенклатура"
        description="Товары, группы и фасовки хранятся отдельно, чтобы квоты и расчёты ссылались на точную позицию."
        actions={
          tab === 'nomenclature' &&
          canCreate && (
            <Button onClick={() => setCreating(true)}>
              <Plus size={16} /> Добавить номенклатуру
            </Button>
          )
        }
      />
      <div className="tabs">
        <button className={tab === 'groups' ? 'active' : ''} onClick={() => setTab('groups')}>
          Товарные группы и коды
        </button>
        <button
          className={tab === 'nomenclature' ? 'active' : ''}
          onClick={() => setTab('nomenclature')}
        >
          Номенклатура и фасовки
        </button>
        <button className={tab === 'makers' ? 'active' : ''} onClick={() => setTab('makers')}>
          Производители и бренды
        </button>
        <button className={tab === 'legacy' ? 'active' : ''} onClick={() => setTab('legacy')}>
          Ранее созданные товарные варианты
        </button>
      </div>
      {tab === 'makers' ? (
        <ManufacturerRegistry />
      ) : tab === 'groups' ? (
        <Collection
          title="Товарные группы"
          endpoint="/product-groups"
          refreshKey={groupRevision}
          canCreate={auth.can('catalog.write')}
          fields={[
            { name: 'name', label: 'Название', required: true },
            { name: 'slug', label: 'Код правила (латиницей)', required: true },
          ]}
          onSelect={auth.can('catalog.write') ? setGroup : undefined}
          columns={[
            { key: 'internal_code', label: 'Код группы для Excel' },
            { key: 'name', label: 'Название' },
            { key: 'slug', label: 'Код правила' },
          ]}
        />
      ) : tab === 'nomenclature' ? (
        <Section title="Справочник номенклатуры">
          <ErrorBox error={error || list.error} retry={list.refresh} />
          <div className="form-grid business-filters">
            <label>
              CAS
              <input
                value={cas}
                onChange={(e) => {
                  setCas(e.target.value);
                  setPage(1);
                }}
              />
            </label>
            <label>
              Производитель
              <input
                value={maker}
                onChange={(e) => {
                  setMaker(e.target.value);
                  setPage(1);
                }}
              />
            </label>
            <label>
              Артикул
              <input
                value={article}
                onChange={(e) => {
                  setArticle(e.target.value);
                  setPage(1);
                }}
              />
            </label>
          </div>
          <input
            aria-label="Поиск номенклатуры"
            placeholder="Поиск по названию или артикулу"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(1);
            }}
          />
          {list.loading ? (
            <Loading />
          ) : (
            <>
              <DataTable<Nomenclature>
                rows={list.data?.items || []}
                onRow={setSelected}
                columns={[
                  { key: 'name', label: 'Название', render: (row) => <strong>{row.name}</strong> },
                  { key: 'article', label: 'Артикул', render: (row) => row.article || '—' },
                  {
                    key: 'group',
                    label: 'Группа',
                    render: (row) => row.product_group_name || 'Другое',
                  },
                  {
                    key: 'manufacturer',
                    label: 'Производитель',
                    render: (row) =>
                      row.manufacturer ? (
                        <span className="stacked">
                          <span>
                            {row.manufacturer_code ? `${row.manufacturer_code} · ` : ''}
                            {row.manufacturer}
                          </span>
                          {row.umbrella_name && <small>{row.umbrella_name}</small>}
                        </span>
                      ) : (
                        '—'
                      ),
                  },
                  { key: 'cas', label: 'CAS', render: (row) => row.cas || '—' },
                  {
                    key: 'formula',
                    label: 'Линейная формула',
                    render: (row) => row.linear_formula || '—',
                  },
                  {
                    key: 'packings',
                    label: 'Фасовки',
                    render: (row) =>
                      row.packings.map((packing) => packing.display_name).join(', ') || '—',
                  },
                ]}
              />
              <Pagination page={page} total={list.data?.total || 0} onChange={setPage} />
            </>
          )}
        </Section>
      ) : (
        <Collection
          title="Товарные варианты предыдущей модели"
          endpoint="/catalog/products"
          canCreate={false}
          refreshKey={legacyRevision}
          onSelect={setLegacySelected}
          columns={[
            { key: 'name', label: 'Наименование', render: (row) => String(row.name) },
            { key: 'manufacturer', label: 'Производитель' },
            { key: 'cas', label: 'CAS' },
            { key: 'manufacturer', label: 'Производитель' },
            { key: 'packaging', label: 'Фасовка' },
            {
              key: 'verified',
              label: 'Проверка',
              render: (row) => <Badge value={row.verified ? 'verified' : 'requires_review'} />,
            },
          ]}
        />
      )}
      {group && (
        <RecordForm
          title="Изменить название группы"
          endpoint={`/product-groups/${group.id}`}
          method="PATCH"
          initial={group}
          extra={{ version: group.version }}
          fields={[{ name: 'name', label: 'Название', required: true }]}
          onClose={() => setGroup(undefined)}
          onSuccess={() => {
            setGroup(undefined);
            setGroupRevision((v) => v + 1);
          }}
        />
      )}
      {creating && (
        <RecordForm
          title="Новая номенклатура"
          endpoint="/nomenclatures"
          fields={nomenclatureFields}
          transform={(values) => {
            const { packing_value, packing_unit, ...item } = values;
            return { ...item, packings: [{ value: packing_value, unit: packing_unit }] };
          }}
          onClose={() => setCreating(false)}
          onSuccess={(row) => {
            setCreating(false);
            setSelected(row as Nomenclature);
            list.refresh();
          }}
        />
      )}
      {selected && !editing && (
        <Modal
          title={selected.name}
          wide
          onClose={() => {
            setAddingPacking(false);
            setSelected(undefined);
            setAssistantProductId(undefined);
          }}
        >
          <div className="form-body">
            <ErrorBox error={archive.error} />
            {canEditSelected && (
              <div className="inline-actions">
                <Button variant="secondary" onClick={() => setEditing(true)}>
                  <Pencil size={16} /> Редактировать
                </Button>
                <Button variant="danger" busy={archive.busy} onClick={() => void removeSelected()}>
                  <Trash2 size={16} /> Удалить
                </Button>
              </div>
            )}
            {auth.can('ai.use') && (
              <>
                <Button
                  type="button"
                  variant="secondary"
                  aria-expanded={assistantProductId === selected.id}
                  onClick={() =>
                    setAssistantProductId(
                      assistantProductId === selected.id ? undefined : selected.id,
                    )
                  }
                >
                  <Sparkles size={16} /> Спросить ИИ-ассистента
                </Button>
                <Link
                  className="button secondary"
                  to={`/customs-descriptions?source=product&id=${encodeURIComponent(selected.id)}`}
                >
                  Таможенное описание
                </Link>
                {assistantProductId === selected.id && (
                  <AssistantChat
                    scope="product"
                    contextId={selected.id}
                    title="ИИ-ассистент · товар"
                  />
                )}
              </>
            )}
            <DetailPairs
              values={{
                Артикул: selected.article || '—',
                Производитель: selected.manufacturer
                  ? `${selected.manufacturer_code ? `${selected.manufacturer_code} · ` : ''}${selected.manufacturer}`
                  : '—',
                ...(selected.umbrella_name ? { 'Зонтичный бренд': selected.umbrella_name } : {}),
                Чистота: selected.purity || '—',
                'Товарная группа': selected.product_group_name || 'Другое',
                CAS: selected.cas || '—',
                'Линейная формула': selected.linear_formula || '—',
                'Температурный режим': selected.storage_temperature
                  ? `${selected.storage_temperature} °C`
                  : 'Не указан',
                'UN (опасность)': selected.transport_hazard || 'Не указана',
                Описание: selected.description || '—',
              }}
            />
            <Section
              title="Сайт ogk-chem.ru"
              description="Отмеченная позиция уходит на сайт черновиком карточки «Под заказ»; на сайте её проверяют и публикуют. Цены и поставщики не передаются."
            >
              <label className="checkbox-line">
                <input
                  type="checkbox"
                  checked={Boolean(selected.publish_to_site)}
                  disabled={!auth.can('catalog.write') || archive.busy}
                  onChange={async (event) => {
                    const result = await archive
                      .run<Nomenclature>(
                        `/nomenclatures/${selected.id}`,
                        { version: selected.version, publish_to_site: event.target.checked },
                        'PATCH',
                      )
                      .catch(() => undefined);
                    if (result) {
                      setSelected(result);
                      list.refresh();
                    }
                  }}
                />{' '}
                Публиковать на сайте
                {selected.site_product_id ? (
                  <small className="muted"> · карточка на сайте создана</small>
                ) : null}
              </label>
            </Section>
            <Section
              title="Фасовки"
              action={
                canCreate ? (
                  <Button onClick={() => setAddingPacking(true)}>
                    <Plus size={16} /> Добавить фасовку
                  </Button>
                ) : undefined
              }
            >
              <DataTable<Packing>
                rows={selected.packings || []}
                columns={[
                  { key: 'display_name', label: 'Фасовка' },
                  { key: 'value', label: 'Значение' },
                  { key: 'unit', label: 'Единица' },
                ]}
              />
            </Section>
          </div>
        </Modal>
      )}
      {editing && selected && (
        <RecordForm
          title={`Редактировать: ${selected.name}`}
          endpoint={`/nomenclatures/${selected.id}`}
          method="PATCH"
          initial={selected}
          extra={{ version: selected.version }}
          fields={editFields}
          transform={(values) => ({
            ...values,
            article: values.article || null,
            manufacturer_id: values.manufacturer_id || null,
            product_group_id: values.product_group_id || null,
            cas: values.cas || null,
            linear_formula: values.linear_formula || null,
            description: values.description || null,
          })}
          onClose={() => setEditing(false)}
          onSuccess={(row) => {
            setEditing(false);
            setSelected(row as Nomenclature);
            list.refresh();
          }}
        />
      )}
      {addingPacking && selected && (
        <RecordForm
          title={`Добавить фасовку для ${selected.name}`}
          endpoint={`/nomenclatures/${selected.id}/packings`}
          fields={packingFields}
          onClose={() => setAddingPacking(false)}
          onSuccess={() => {
            setAddingPacking(false);
            void refreshSelected(selected.id);
          }}
        />
      )}
      {legacySelected && (
        <RecordForm
          title={`Проверить товар: ${legacySelected.name}`}
          endpoint={`/catalog/products/${legacySelected.id}/verify`}
          fields={[
            {
              name: 'reason',
              label: 'Основание проверки соответствия и характеристик',
              type: 'textarea',
              required: true,
              minLength: 3,
            },
          ]}
          extra={{ version: legacySelected.version }}
          command
          onClose={() => setLegacySelected(undefined)}
          onSuccess={() => {
            setLegacySelected(undefined);
            setLegacyRevision((value) => value + 1);
          }}
        />
      )}
    </>
  );
}
