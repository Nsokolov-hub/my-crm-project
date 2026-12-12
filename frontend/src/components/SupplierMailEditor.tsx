import { useEffect, useState } from 'react';
import { Star } from 'lucide-react';
import { DirectorySelect } from './Form';
import { Button, DataTable, ErrorBox, Modal, Pagination } from './ui';
import { SupplierFavoriteButton } from './SupplierFavoriteButton';
import { api } from '../lib/api';
import { useApi, useCommand } from '../lib/hooks';
import type { Entity, Page } from '../lib/types';
export function SupplierMailEditor({
  requestId,
  itemIds,
  items = [],
  requestNumber,
  onClose,
  onSuccess,
}: {
  requestId: string;
  itemIds: string[];
  items?: Entity[];
  requestNumber?: string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [suppliers, setSuppliers] = useState<Entity[]>([]);
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>(itemIds);
  const [chosen, setChosen] = useState('');
  const [group, setGroup] = useState('');
  const [intro, setIntro] = useState('Dear Colleagues,\n\nPlease send us offer for:');
  const [subject, setSubject] = useState(`Request ${requestNumber || ''}`);
  const [cc, setCc] = useState('info@ogk-chem.ru');
  const [preview, setPreview] = useState<Entity[]>();
  const [error, setError] = useState<unknown>();
  const [adding, setAdding] = useState(false);
  const [favoritePage, setFavoritePage] = useState(1);
  const favoritePageSize = 12;
  const favorites = useApi<Page>(
    `/counterparties?kind=supplier&favorite=true&page=${favoritePage}&page_size=${favoritePageSize}`,
  );
  useEffect(() => {
    setSelectedItemIds(itemIds);
  }, [itemIds]);
  useEffect(() => {
    if (favorites.data?.total === undefined) return;
    const lastPage = Math.max(1, Math.ceil(favorites.data.total / favoritePageSize));
    if (favoritePage > lastPage) setFavoritePage(lastPage);
  }, [favorites.data?.total, favoritePage]);
  const command = useCommand();
  const groupByItem = new Map(items.map((item) => [item.id, String(item.rfq_group ?? '')]));
  const groups = [...new Set([...groupByItem.values()].filter(Boolean))].sort((left, right) =>
    left.localeCompare(right, 'ru', { numeric: true }),
  );
  const matchesGroup = (id: string) => !group || groupByItem.get(id) === group;
  const positionRows = items.filter((row) => row.description && matchesGroup(row.id));
  const selectedIds = selectedItemIds.filter(matchesGroup);
  const body = {
    supplier_ids: suppliers.map((supplier) => supplier.id),
    item_ids: selectedIds,
    ...(group ? { rfq_group: group } : {}),
    introduction: intro,
    cc: cc
      .split(/[;,\s]+/)
      .map((email) => email.trim())
      .filter(Boolean),
  };
  async function add(supplierId = chosen) {
    if (!supplierId || adding) return;
    setAdding(true);
    setError(undefined);
    try {
      const supplier = await api<Entity>(`/counterparties/${supplierId}`);
      if (
        supplier.archived ||
        supplier.merged_into_id ||
        (supplier.kind && !['supplier', 'both'].includes(String(supplier.kind)))
      )
        throw new Error('Выберите действующего поставщика из справочника.');
      setSuppliers((rows) => [...rows.filter((row) => row.id !== supplier.id), supplier]);
      setChosen((value) => (value === supplierId ? '' : value));
      setPreview(undefined);
    } catch (cause) {
      setError(cause);
    } finally {
      setAdding(false);
    }
  }
  async function showPreview() {
    try {
      const result = await command.run<{ items: Entity[] }>(
        `/requests/${requestId}/supplier-mail/preview`,
        body,
        'POST',
        true,
      );
      setPreview(result?.items);
    } catch {
      /* shown below */
    }
  }
  async function send() {
    try {
      await command.run(
        `/requests/${requestId}/supplier-mail/send`,
        { ...body, subject },
        'POST',
        true,
      );
      onSuccess();
    } catch {
      /* shown below */
    }
  }
  return (
    <Modal title="Письма поставщикам" wide onClose={onClose}>
      <div className="form-body">
        <ErrorBox error={error || command.error} />
        {(groups.length > 0 || group) && (
          <label className="field">
            Группа отправки запроса
            <select
              value={group}
              disabled={command.busy}
              onChange={(event) => {
                setGroup(event.target.value);
                setPreview(undefined);
              }}
            >
              <option value="">Все выбранные позиции</option>
              {groups.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        )}
        <p>
          Для каждого поставщика создаётся отдельное письмо с таблицей в тексте. Выбрано позиций:{' '}
          {selectedIds.length}.
        </p>
        {positionRows.length > 0 && (
          <section className="supplier-mail-positions" aria-label="Позиции к запросу">
            <div className="inline-actions">
              <strong>
                Позиции к запросу ({selectedIds.length} из {positionRows.length})
              </strong>
              <Button
                type="button"
                variant="ghost"
                disabled={command.busy}
                onClick={() => {
                  setSelectedItemIds((current) => [
                    ...current.filter((id) => !matchesGroup(id)),
                    ...positionRows.map((row) => row.id),
                  ]);
                  setPreview(undefined);
                }}
              >
                Выбрать все
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={command.busy}
                onClick={() => {
                  setSelectedItemIds((current) => current.filter((id) => !matchesGroup(id)));
                  setPreview(undefined);
                }}
              >
                Снять все
              </Button>
            </div>
            <DataTable
              rows={positionRows}
              columns={[
                {
                  key: 'select',
                  label: '',
                  sortable: false,
                  render: (row) => (
                    <input
                      type="checkbox"
                      aria-label={`Включить позицию ${String(row.description)}`}
                      checked={selectedIds.includes(row.id)}
                      disabled={command.busy}
                      onChange={(e) => {
                        setSelectedItemIds((current) =>
                          e.target.checked
                            ? [...current.filter((id) => id !== row.id), row.id]
                            : current.filter((id) => id !== row.id),
                        );
                        setPreview(undefined);
                      }}
                    />
                  ),
                },
                {
                  key: 'position_number',
                  label: '№',
                  render: (row) => String(row.position_number ?? '—'),
                },
                { key: 'description', label: 'Наименование' },
                {
                  key: 'packaging',
                  label: 'Фасовка / кол-во',
                  render: (row) =>
                    [
                      row.packaging,
                      row.quantity && `${String(row.quantity)} ${String(row.unit || '')}`.trim(),
                    ]
                      .filter(Boolean)
                      .join(' · ') || '—',
                },
                {
                  key: 'cas',
                  label: 'CAS / Артикул',
                  render: (row) => [row.cas, row.article].filter(Boolean).join(' · ') || '—',
                },
              ]}
            />
          </section>
        )}
        <div className="inline-actions">
          <DirectorySelect
            field={{
              name: 'mail_supplier',
              label: 'Поставщик',
              source: '/counterparties?kind=supplier',
            }}
            value={chosen}
            onChange={(v) => setChosen(String(v))}
          />
          <Button variant="secondary" disabled={!chosen} busy={adding} onClick={() => void add()}>
            Добавить получателя
          </Button>
        </div>
        <section className="supplier-favorites" aria-labelledby="mail-favorites-title">
          <h3 id="mail-favorites-title">Избранные поставщики</h3>
          <p>Ваш личный список. Нажмите на поставщика, чтобы добавить получателя.</p>
          {favorites.error ? (
            <ErrorBox error={favorites.error} retry={favorites.refresh} />
          ) : favorites.loading ? (
            <p role="status">Загрузка избранных поставщиков…</p>
          ) : favorites.data?.items.length ? (
            <div className="inline-actions">
              {favorites.data.items.map((supplier) => (
                <Button
                  key={supplier.id}
                  variant="secondary"
                  disabled={adding || suppliers.some((row) => row.id === supplier.id)}
                  onClick={() => void add(supplier.id)}
                >
                  <Star size={14} fill="currentColor" />
                  {String(supplier.name)}
                  {suppliers.some((row) => row.id === supplier.id) ? ' · добавлен' : ''}
                </Button>
              ))}
            </div>
          ) : (
            <p>Отметьте поставщика звёздочкой в его карточке или в списке получателей ниже.</p>
          )}
          {(favorites.data?.total || 0) > favoritePageSize && (
            <Pagination
              page={favoritePage}
              pageSize={favoritePageSize}
              total={favorites.data?.total || 0}
              onChange={setFavoritePage}
            />
          )}
        </section>
        <DataTable
          rows={suppliers}
          columns={[
            { key: 'name', label: 'Поставщик' },
            {
              key: 'is_favorite',
              label: 'Избранный',
              render: (row) => (
                <SupplierFavoriteButton
                  supplier={row}
                  onChange={(isFavorite) =>
                    setSuppliers((rows) =>
                      rows.map((supplier) =>
                        supplier.id === row.id
                          ? { ...supplier, is_favorite: isFavorite }
                          : supplier,
                      ),
                    )
                  }
                />
              ),
            },
            {
              key: 'email',
              label: 'Почта',
              render: (row) =>
                [
                  (row.details as Entity)?.rfq_email || row.email,
                  (row.details as Entity)?.rfq_email_manager,
                ]
                  .filter(Boolean)
                  .map(String)
                  .join(', ') || 'Укажите почту в карточке',
            },
            {
              key: 'remove',
              label: '',
              render: (row) => (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setSuppliers((s) => s.filter((r) => r.id !== row.id));
                    setPreview(undefined);
                  }}
                >
                  Убрать
                </Button>
              ),
            },
          ]}
        />
        <label className="field">
          Копия
          <input
            value={cc}
            onChange={(e) => {
              setCc(e.target.value);
              setPreview(undefined);
            }}
            placeholder="info@ogk-chem.ru"
          />
          <small>Несколько адресов разделите запятой. Поле можно оставить пустым.</small>
        </label>
        <label className="field">
          Тема
          <input value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={250} />
        </label>
        <label className="field">
          Текст перед таблицей
          <textarea
            rows={6}
            value={intro}
            onChange={(e) => {
              setIntro(e.target.value);
              setPreview(undefined);
            }}
            maxLength={4000}
          />
        </label>
        <Button
          disabled={!suppliers.length || !selectedIds.length}
          busy={command.busy}
          onClick={() => void showPreview()}
        >
          Предпросмотр
        </Button>
        {preview && (
          <>
            <p>Получатели: {preview.map((row) => String(row.recipient)).join(', ')}</p>
            {body.cc.length > 0 && <p>Копия: {body.cc.join(', ')}</p>}
            <pre className="mail-preview">{String(preview[0]?.body || '')}</pre>
            <Button
              disabled={!subject.trim() || !selectedIds.length}
              busy={command.busy}
              onClick={() => void send()}
            >
              Отправить отдельные письма ({preview.length})
            </Button>
          </>
        )}
      </div>
    </Modal>
  );
}
