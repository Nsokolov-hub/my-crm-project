import { Download, Plus, Upload } from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '../app/Auth';
import { Button, DataTable, ErrorBox, Loading, Modal, PageHeading } from '../components/ui';
import { download } from '../lib/api';
import { useApi, useCommand, useDebounced } from '../lib/hooks';
import type { Entity, Page } from '../lib/types';

const labels = {
  name: 'Название',
  cas: 'CAS-номер',
  formula: 'Химическая формула',
  synonyms: 'Синонимы',
  comment: 'Комментарий',
};
type Fields = Record<keyof typeof labels, string>;
const blank: Fields = { name: '', cas: '', formula: '', synonyms: '', comment: '' };

export default function Restrictions() {
  const auth = useAuth();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<Entity>();
  const [fields, setFields] = useState<Fields>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<unknown>();
  const list = useApi<Page>(
    '/restrictions?page=' + page + '&q=' + encodeURIComponent(useDebounced(query)),
  );
  const operation = useCommand();
  const write = auth.can('catalog.write');
  async function save(file?: File) {
    setNotice('');
    setError(undefined);
    const form = new FormData();
    if (file) form.append('file', file);
    try {
      const response = await operation.run<{ added?: number }>(
        file ? '/restrictions/import' : editing ? '/restrictions/' + editing.id : '/restrictions',
        file ? form : { ...fields, version: editing?.version },
      );
      if (!response) return;
      setFields(undefined);
      setNotice(editing && !file ? 'Карточка сохранена' : 'Добавлено позиций — ' + response.added);
      list.refresh();
    } catch {
      /* useCommand displays the server error */
    }
  }
  return (
    <>
      <PageHeading
        eyebrow="Номенклатура"
        title="Список запретов"
        description="Совпадение по CAS блокирует расчёт до согласования руководителем."
        actions={
          write && (
            <Button
              onClick={() => {
                setEditing(undefined);
                setFields(blank);
                operation.setError(undefined);
              }}
            >
              <Plus size={16} /> Добавить вещество
            </Button>
          )
        }
      />
      <section className="panel form-body">
        <div className="inline-actions">
          <input
            type="search"
            aria-label="Поиск вещества"
            placeholder="Название, CAS, синоним…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
          />
          <Button
            variant="secondary"
            onClick={() =>
              void download('/restrictions/template', 'Список запретов.xlsx').catch(setError)
            }
          >
            <Download size={16} /> Скачать шаблон Excel
          </Button>
          {write && (
            <label className="button secondary">
              <Upload size={16} /> Загрузить Excel
              <input
                type="file"
                hidden
                disabled={operation.busy}
                accept=".xlsx"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void save(file);
                  e.target.value = '';
                }}
              />
            </label>
          )}
        </div>
        {notice && <p role="status">{notice}</p>}
        <ErrorBox error={list.error || error || (!fields && operation.error)} />
        {list.loading ? (
          <Loading />
        ) : (
          <DataTable
            rows={list.data?.items || []}
            cardsOnMobile
            columns={[
              ...Object.entries(labels).map(([key, label]) => ({ key, label, sortable: false })),
              {
                key: 'view',
                label: '',
                render: (row: Entity) => (
                  <Button
                    variant="ghost"
                    onClick={() => {
                      operation.setError(undefined);
                      setEditing(row);
                      setFields(
                        Object.fromEntries(Object.keys(blank).map((k) => [k, row[k]])) as Fields,
                      );
                    }}
                  >
                    Карточка
                  </Button>
                ),
              },
            ]}
          />
        )}
        <div className="inline-actions">
          <span>Всего — {list.data?.total || 0}</span>
          <Button variant="ghost" disabled={page === 1} onClick={() => setPage(page - 1)}>
            Назад
          </Button>
          {page}
          <Button
            variant="ghost"
            disabled={page * 50 >= (list.data?.total || 0)}
            onClick={() => setPage(page + 1)}
          >
            Далее
          </Button>
        </div>
      </section>
      {fields && (
        <Modal
          title={editing ? 'Карточка вещества' : 'Добавить вещество'}
          onClose={() => setFields(undefined)}
        >
          <form
            className="form-body"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <fieldset
              className="form-grid"
              style={{ margin: 0, padding: 0, border: 0, minWidth: 0 }}
              disabled={
                operation.busy || Boolean(editing && !auth.can('approvals.decide')) || !write
              }
            >
              {Object.entries(labels).map(([key, label]) => {
                const props = {
                  value: fields[key as keyof Fields],
                  onChange: (e: { target: { value: string } }) =>
                    setFields({ ...fields, [key]: e.target.value }),
                };
                return (
                  <label
                    className="field"
                    key={key}
                    style={key === 'comment' ? { gridColumn: '1 / -1' } : undefined}
                  >
                    {label}
                    {['comment', 'synonyms'].includes(key) ? (
                      <textarea rows={3} {...props} />
                    ) : (
                      <input required={key !== 'formula'} {...props} />
                    )}
                  </label>
                );
              })}
            </fieldset>
            {write && (!editing || auth.can('approvals.decide')) && (
              <div className="modal-footer">
                <Button busy={operation.busy} type="submit">
                  Сохранить
                </Button>
              </div>
            )}
            <ErrorBox error={operation.error} />
          </form>
        </Modal>
      )}
    </>
  );
}
