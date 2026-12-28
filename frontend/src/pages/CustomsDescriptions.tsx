import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  ClipboardList,
  Database,
  Download,
  FilePlus2,
  FileSpreadsheet,
  FolderOpen,
  ListPlus,
  Search,
  SlidersHorizontal,
  TriangleAlert,
} from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../app/Auth';
import { Badge, Button, ErrorBox, Loading, Modal, PageHeading } from '../components/ui';
import { api, download } from '../lib/api';
import { date } from '../lib/format';
import { useApi, useCommand, useDebounced, useDirtyProtection } from '../lib/hooks';
import './CustomsDescriptions.scss';

type Source = {
  label: string;
  kind: string;
  url?: string | null;
  scope: string;
  details?: string;
  checked_at?: string;
  image_jpeg?: string;
};
type Issue = { code: string; field: string; message: string; severity: string };
type Suggestion = { field: string; value: string; source: Source };
type ProductRow = {
  id: string;
  version: number;
  position: number;
  fields: Record<string, string>;
  original: {
    label: string;
    row: number;
    fields: Record<string, string>;
    values?: string[];
    columns?: string[];
  };
  sources: Source[];
  issues: Issue[];
  suggestions: Suggestion[];
  history: {
    at: string;
    actor_id: string;
    action: string;
    reason?: string;
    before: Record<string, string>;
    after: Record<string, string>;
  }[];
  review_status: string;
  check_status: string;
  reviewed_at?: string;
  resolution?: string;
};
type Batch = {
  id: string;
  title: string;
  version: number;
  created_at: string;
  status: string;
  stage: string;
  import_status: string;
  import_error?: string;
  source_filename?: string;
  origin: { kind: string };
  total: number;
  reviewed: number;
  conflicts: number;
  checked: number;
  queued: number;
  processing: number;
  failed: number;
  columns: string[];
};
type Detail = Batch & { rows: ProductRow[]; field_labels: Record<string, string> };
type SourceKind = 'request' | 'quote' | 'order' | 'wave' | 'product' | 'manual' | 'file';
type Prefill = { kind: SourceKind; ids: string[] };

const labels: Record<string, string> = {
  draft: 'Черновик',
  reviewed: 'Проверен сотрудником',
  ready: 'Готов к передаче брокеру',
  sent: 'Передан брокеру',
  rework: 'Требует доработки',
  review_required: 'Требует проверки',
  processing: 'Обработка',
  import_failed: 'Ошибка импорта',
  idle: 'Ожидает проверки',
  queued: 'В очереди',
  completed: 'Проверить результат',
  failed: 'Ошибка проверки',
};
const kinds: Record<SourceKind, string> = {
  manual: 'Ручной список',
  file: 'Файл XLSX, DOCX, PDF, CSV',
  request: 'Заявки',
  quote: 'Квоты поставщиков',
  order: 'Заказы поставщикам',
  wave: 'Волны поставок',
  product: 'Номенклатура',
};
const base = '/ai/customs';
const basicColumns = [
  'row_number',
  'name_ru',
  'name_en',
  'manufacturer',
  'brand',
  'packaging',
  'quantity',
  'article',
  'cas',
  'description',
  'formula',
  'chemical_name',
  'synonyms',
  'use',
  'notes',
];
function status(value: string) {
  return (
    <Badge
      value={labels[value] || value}
      tone={
        ['reviewed', 'ready', 'sent'].includes(value)
          ? 'green'
          : value.includes('failed')
            ? 'red'
            : ['draft', 'idle'].includes(value)
              ? 'gray'
              : ['processing', 'queued'].includes(value)
                ? 'purple'
                : 'amber'
      }
    />
  );
}
function rowLabel(row: ProductRow) {
  if (row.review_status === 'reviewed') return 'reviewed';
  if (row.issues.some((issue) => issue.severity === 'conflict')) return 'rework';
  if (row.check_status === 'idle') return 'draft';
  return row.check_status;
}
function manualInput(value: string) {
  return value
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      const values = line.split('\t');
      const keys = ['name_ru', 'manufacturer', 'article', 'cas', 'packaging', 'quantity'];
      return Object.fromEntries(keys.map((key, i) => [key, values[i]?.trim() || '']));
    });
}

function CreateDossier({
  onClose,
  onCreated,
  prefill,
  initialKind,
}: {
  onClose: () => void;
  onCreated: (id: string) => void;
  prefill?: Prefill;
  initialKind?: SourceKind;
}) {
  const auth = useAuth();
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<SourceKind>(prefill?.kind || initialKind || 'manual');
  const [manual, setManual] = useState('');
  const [file, setFile] = useState<File>();
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      (prefill?.ids || []).map((id) => [id, `Выбранный источник ${id.slice(0, 8)}`]),
    ),
  );
  const query = useDebounced(filter, 250);
  const remote = kind !== 'file' && kind !== 'manual';
  const sources = useApi<{ items: { id: string; name: string }[] }>(
    remote ? `${base}/sources?kind=${kind}&q=${encodeURIComponent(query)}` : null,
  );
  const command = useCommand();
  useDirtyProtection(Boolean(title || manual || file || Object.keys(selected).length));
  async function submit(event: FormEvent) {
    event.preventDefault();
    try {
      let saved: Batch | undefined;
      if (kind === 'file') {
        if (!file) return;
        const body = new FormData();
        body.append('title', title);
        body.append('file', file);
        saved = await command.run<Batch>(`${base}/import`, body);
      } else {
        saved = await command.run<Batch>(base, {
          title,
          source_kind: kind,
          source_ids: Object.keys(selected),
          rows: kind === 'manual' ? manualInput(manual) : [],
        });
      }
      if (saved) onCreated(saved.id);
    } catch {
      /* the command displays the error */
    }
  }
  return (
    <Modal
      title="Создать подборку"
      description="Укажите название и источник товарных позиций."
      onClose={onClose}
      wide
    >
      <form className="customs-form" onSubmit={submit}>
        <label className="field">
          Название подборки
          <input
            value={title}
            maxLength={250}
            required
            placeholder="Например, поставка для Промомеда"
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label className="field">
          Источник
          <select
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as SourceKind);
              setSelected({});
              setFilter('');
            }}
          >
            {Object.entries(kinds)
              .filter(([key]) => key !== 'file' || auth.can('files.upload'))
              .map(([key, label]) => (
                <option value={key} key={key}>
                  {label}
                </option>
              ))}
          </select>
        </label>
        {kind === 'manual' && (
          <label className="field">
            Позиции
            <textarea
              required
              rows={7}
              value={manual}
              onChange={(e) => setManual(e.target.value)}
              placeholder="Каждый товар с новой строки"
            />
            <small>
              Можно вставить из Excel шесть столбцов: название, производитель, артикул, CAS,
              фасовка, количество.
            </small>
          </label>
        )}
        {kind === 'file' && (
          <label className="field">
            Исходный файл (до 25 МиБ)
            <input
              type="file"
              required
              accept=".xlsx,.docx,.pdf,.csv"
              onChange={(e) => setFile(e.target.files?.[0])}
            />
            <small>После антивирусной проверки импорт начнётся автоматически.</small>
          </label>
        )}
        {remote && (
          <>
            <label className="field">
              Поиск источника
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Номер, артикул или название"
              />
            </label>
            <ErrorBox error={sources.error} retry={sources.refresh} />
            {sources.loading && <Loading />}
            <div className="customs-source-options">
              {sources.data?.items.map((item) => (
                <label key={item.id} className="customs-check">
                  <input
                    type="checkbox"
                    checked={item.id in selected}
                    onChange={(e) =>
                      setSelected((previous) => {
                        const value = { ...previous };
                        if (e.target.checked) value[item.id] = item.name;
                        else delete value[item.id];
                        return value;
                      })
                    }
                  />
                  {item.name}
                </label>
              ))}
            </div>
            <p>Выбрано: {Object.values(selected).join('; ') || '0'}</p>
          </>
        )}
        <ErrorBox error={command.error} />
        <div className="inline-actions">
          <Button type="button" variant="secondary" onClick={onClose}>
            Отмена
          </Button>
          <Button
            type="submit"
            busy={command.busy}
            disabled={
              !title.trim() ||
              (kind === 'manual' && !manual.trim()) ||
              (kind === 'file' && !file) ||
              (remote && !Object.keys(selected).length)
            }
          >
            Создать подборку
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function RowEditor({
  batch,
  row,
  onClose,
  onSaved,
}: {
  batch: Detail;
  row: ProductRow;
  onClose: () => void;
  onSaved: () => void;
}) {
  const auth = useAuth();
  const [fields, setFields] = useState({ ...row.fields });
  const [accepted, setAccepted] = useState<number[]>([]);
  const [sourceLabel, setSourceLabel] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [reason, setReason] = useState('');
  const command = useCommand();
  const readOnly =
    row.review_status === 'reviewed' ||
    batch.stage === 'sent' ||
    ['queued', 'processing'].includes(row.check_status);
  const canReview =
    auth.can('catalog.write') || auth.can('procurement.write') || auth.can('approvals.decide');
  const changes = Object.fromEntries(
    Object.entries(fields).filter(([key, value]) => value !== (row.fields[key] || '')),
  );
  useDirtyProtection(
    !readOnly &&
      Boolean(Object.keys(changes).length || sourceLabel || sourceUrl || reason || accepted.length),
  );
  function update(key: string, value: string) {
    setFields((before) => ({ ...before, [key]: value }));
    setAccepted((before) => before.filter((index) => row.suggestions[index].field !== key));
  }
  async function save(action: 'save' | 'review' | 'reopen') {
    try {
      const result = await command.run(`${base}/${batch.id}/rows/${row.id}`, {
        version: row.version,
        fields: changes,
        accept: accepted,
        action,
        source_label: sourceLabel || null,
        source_url: sourceUrl || null,
        reason: reason || null,
      });
      if (result) onSaved();
    } catch {
      /* displayed in editor */
    }
  }
  return (
    <Modal
      title={`Строка ${row.fields.row_number || row.position}`}
      description={row.original.label}
      onClose={onClose}
      wide
    >
      <div className="customs-form">
        {status(rowLabel(row))}
        {row.issues.length > 0 && (
          <section className="customs-notes">
            <h3>Результат проверки</h3>
            {row.issues.map((issue, index) => (
              <p
                key={`${issue.code}-${index}`}
                className={issue.severity === 'conflict' ? 'field-error' : ''}
              >
                {issue.message}
              </p>
            ))}
          </section>
        )}
        <div className="customs-fields">
          {Object.entries(batch.field_labels)
            .filter(([key]) => key !== 'row_number')
            .map(([key, label]) => (
              <label className="field" key={key}>
                {label}
                {['description', 'composition', 'use', 'notes', 'synonyms'].includes(key) ? (
                  <textarea
                    rows={3}
                    maxLength={4000}
                    value={fields[key] || ''}
                    disabled={readOnly}
                    onChange={(e) => update(key, e.target.value)}
                  />
                ) : (
                  <input
                    maxLength={4000}
                    value={fields[key] || ''}
                    disabled={readOnly}
                    onChange={(e) => update(key, e.target.value)}
                  />
                )}
              </label>
            ))}
        </div>
        {row.suggestions.length > 0 && (
          <section className="customs-notes">
            <h3>Предложения для проверки</h3>
            {row.suggestions.map((suggestion, index) => (
              <div className="customs-suggestion" key={index}>
                <p>
                  <strong>{batch.field_labels[suggestion.field]}:</strong> {suggestion.value}
                </p>
                <p>
                  {suggestion.source.label} •{' '}
                  {suggestion.source.scope === 'substance'
                    ? 'Сведения о веществе, проверьте соответствие продукту'
                    : 'Требует проверки'}
                </p>
                {suggestion.source.image_jpeg && (
                  <img
                    className="customs-image-preview"
                    src={`data:image/jpeg;base64,${suggestion.source.image_jpeg}`}
                    alt="Кандидат изображения для проверки"
                  />
                )}
                {suggestion.source.url && (
                  <a href={suggestion.source.url} target="_blank" rel="noreferrer">
                    Источник
                  </a>
                )}
                {!readOnly && (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={accepted.includes(index)}
                    onClick={() => {
                      update(suggestion.field, suggestion.value);
                      setAccepted((before) => [...before, index]);
                    }}
                  >
                    {accepted.includes(index) ? 'Выбрано' : 'Принять в черновик'}
                  </Button>
                )}
              </div>
            ))}
          </section>
        )}
        <section className="customs-notes">
          <h3>Источники</h3>
          {row.sources.map((source, index) => (
            <div key={index}>
              <strong>{source.label}</strong>
              {source.url && (
                <>
                  {' '}
                  ·{' '}
                  <a href={source.url} target="_blank" rel="noreferrer">
                    Открыть
                  </a>
                </>
              )}
              {source.image_jpeg && (
                <img
                  className="customs-image-preview"
                  src={`data:image/jpeg;base64,${source.image_jpeg}`}
                  alt="Изображение из указанного источника"
                />
              )}
              <p>{source.details || source.kind}</p>
            </div>
          ))}
          {!readOnly && (
            <div className="customs-fields">
              <label className="field">
                Документ или источник
                <input
                  value={sourceLabel}
                  onChange={(e) => setSourceLabel(e.target.value)}
                  maxLength={500}
                />
              </label>
              <label className="field">
                Ссылка на источник
                <input
                  value={sourceUrl}
                  onChange={(e) => setSourceUrl(e.target.value)}
                  maxLength={2000}
                />
              </label>
            </div>
          )}
        </section>
        <details>
          <summary>Исходные значения (сохранены при импорте)</summary>
          <dl>
            {Object.entries(row.original.fields || {}).map(([key, value]) => (
              <div key={key}>
                <dt>{batch.field_labels[key] || key}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {row.original.values && <p>{row.original.values.join(' | ')}</p>}
        </details>
        {row.history.length > 0 && (
          <details>
            <summary>История изменений ({row.history.length})</summary>
            {row.history.map((entry, i) => (
              <div key={i}>
                <strong>
                  {date(entry.at)} · {entry.action}
                </strong>
                <p>{entry.reason}</p>
                {Object.keys(entry.after).map((key) => (
                  <p key={key}>
                    {batch.field_labels[key]}: {entry.before[key]} → {entry.after[key]}
                  </p>
                ))}
              </div>
            ))}
          </details>
        )}
        {!readOnly && (
          <label className="field">
            Обоснование проверки и решения по предупреждениям
            <textarea
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={2000}
            />
          </label>
        )}
        {row.resolution && <p>Решение: {row.resolution}</p>}
        <ErrorBox error={command.error} />
        <div className="inline-actions">
          <Button type="button" variant="secondary" onClick={onClose}>
            Закрыть
          </Button>
          {!readOnly && (
            <>
              <Button
                type="button"
                variant="secondary"
                busy={command.busy}
                onClick={() => void save('save')}
              >
                Сохранить черновик
              </Button>
              {canReview && (
                <Button type="button" busy={command.busy} onClick={() => void save('review')}>
                  Подтвердить сведения
                </Button>
              )}
            </>
          )}
          {row.review_status === 'reviewed' && batch.stage !== 'sent' && (
            <Button type="button" busy={command.busy} onClick={() => void save('reopen')}>
              Открыть для проверки
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}

export default function CustomsDescriptions() {
  const auth = useAuth();
  const [params, setParams] = useSearchParams();
  const kind = params.get('source') as SourceKind;
  const ids = (params.get('id') || '').split(',').filter(Boolean).slice(0, 100);
  const [prefill, setPrefill] = useState<Prefill | undefined>(() =>
    ids.length && ['request', 'quote', 'order', 'wave', 'product'].includes(kind)
      ? { kind, ids }
      : undefined,
  );
  const [creating, setCreating] = useState(Boolean(prefill));
  const [initialKind, setInitialKind] = useState<SourceKind>();
  function create(source?: SourceKind) {
    setPrefill(undefined);
    setInitialKind(source);
    setCreating(true);
  }
  useEffect(() => {
    if (!creating && !prefill && params.has('source')) setParams({}, { replace: true });
  }, [creating, prefill, params, setParams]);
  const [selectedId, setSelectedId] = useState('');
  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [checked, setChecked] = useState<string[]>([]);
  const [external, setExternal] = useState(false);
  const [questions, setQuestions] = useState<string>();
  const [editing, setEditing] = useState<ProductRow>();
  const [template, setTemplate] = useState<string[]>();
  const [append, setAppend] = useState<string>();
  const [rework, setRework] = useState<string>();
  const [exportError, setExportError] = useState<unknown>();
  const list = useApi<{ items: Batch[]; has_more: boolean }>(`${base}?page=${page}`);
  const details = useApi<Detail>(selectedId ? `${base}/${selectedId}` : null);
  const batch = details.data;
  const action = useCommand();
  const refresh = details.refresh;
  const listRefresh = list.refresh;
  const active =
    batch?.status === 'processing' || list.data?.items.some((item) => item.status === 'processing');
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      listRefresh();
      if (selectedId) refresh();
    }, 3000);
    return () => clearInterval(timer);
  }, [active, listRefresh, refresh, selectedId]);
  async function showQuestions() {
    if (!batch) return;
    setExportError(undefined);
    try {
      const result = await api<{ text: string }>(
        `${base}/${batch.id}/questions?row_ids=${encodeURIComponent(checked.join(','))}`,
      );
      setQuestions(result.text);
    } catch (reason) {
      setExportError(reason);
    }
  }
  async function copyQuestions() {
    if (!questions) return;
    try {
      await navigator.clipboard.writeText(questions);
    } catch (reason) {
      setExportError(reason);
    }
  }

  function open(id: string) {
    setQuestions(undefined);
    setExportError(undefined);
    setSelectedId(id);
    setChecked([]);
    setFilter('all');
    setSearch('');
  }
  function saved() {
    refresh();
    listRefresh();
    setEditing(undefined);
  }
  async function command(commandName: string, extra: Record<string, unknown> = {}) {
    if (!batch) return;
    try {
      const result = await action.run(`${base}/${batch.id}/command`, {
        version: batch.version,
        action: commandName,
        ...extra,
      });
      if (result) {
        refresh();
        listRefresh();
        setTemplate(undefined);
        setRework(undefined);
      }
    } catch {
      /* displayed in page */
    }
  }
  async function add() {
    if (!batch || !append?.trim()) return;
    try {
      const result = await action.run(`${base}/${batch.id}/rows`, {
        version: batch.version,
        rows: manualInput(append),
      });
      if (result) {
        setAppend(undefined);
        saved();
      }
    } catch {
      /* displayed in page */
    }
  }
  async function exportFile(format: string, selected = false) {
    if (!batch) return;
    setExportError(undefined);
    try {
      await download(
        `${base}/${batch.id}/export/${format}${selected && checked.length ? `?row_ids=${encodeURIComponent(checked.join(','))}` : ''}`,
        `customs-${batch.id.slice(0, 8)}.${format}`,
      );
    } catch (error) {
      setExportError(error);
    }
  }
  const rowMatches = (row: ProductRow) => {
    if (
      search &&
      !Object.values(row.fields).some((value) => value.toLowerCase().includes(search.toLowerCase()))
    )
      return false;
    if (filter === 'reviewed') return row.review_status === 'reviewed';
    if (filter === 'conflicts')
      return (
        row.issues.some((issue) => issue.severity === 'conflict') &&
        row.review_status !== 'reviewed'
      );
    if (filter === 'sources') return !row.sources.some((source) => source.kind !== 'input');
    if (filter === 'warnings')
      return row.issues.some((issue) => ['missing', 'warning'].includes(issue.severity));
    if (filter !== 'all') return !row.fields[filter];
    return true;
  };
  const rows = batch?.rows.filter(rowMatches) || [];
  const canReview =
    auth.can('catalog.write') || auth.can('procurement.write') || auth.can('approvals.decide');
  return (
    <div className="customs-screen">
      {!selectedId && (
        <PageHeading
          eyebrow="Закупки"
          title="Таможенные описания"
          description="Подготовка товарных описаний и документов для брокера."
          actions={
            <Button onClick={() => create()}>
              <FilePlus2 size={17} /> Создать подборку
            </Button>
          }
        />
      )}
      <div className="customs-page">
        {!selectedId ? (
          <section className="panel customs-library" aria-label="Подборки товаров">
            <div className="customs-library-heading">
              <div className="customs-library-title">
                <div className="customs-library-icon">
                  <FolderOpen size={22} aria-hidden="true" />
                </div>
                <div>
                  <h2>Подборки товаров</h2>
                  <p>Сохранённые списки позиций для проверки и подготовки документов.</p>
                </div>
              </div>
              {Boolean(list.data?.items.length) && list.data && (
                <span className="customs-library-count">
                  {list.data.items.length}
                  {list.data.has_more ? '+' : ''} на странице
                </span>
              )}
            </div>
            <ErrorBox error={list.error} retry={listRefresh} />
            {list.loading && <Loading />}
            {!list.loading && !list.error && !list.data?.items.length && (
              <div className="customs-empty">
                <div className="customs-empty-intro">
                  <h3>Подготовьте первую подборку</h3>
                  <p>
                    Выберите удобный источник товаров. После загрузки можно проверять
                    характеристики, добавлять подтверждения и выгружать документы для брокера.
                  </p>
                </div>
                <div className="customs-start-options">
                  <button
                    className="customs-start-option"
                    type="button"
                    onClick={() => create('request')}
                  >
                    <span className="customs-start-icon">
                      <Database size={22} aria-hidden="true" />
                    </span>
                    <span>
                      <strong>Из CRM</strong>
                      <small>Заявки, квоты, заказы, волны или номенклатура</small>
                    </span>
                    <ArrowRight size={18} aria-hidden="true" />
                  </button>
                  {auth.can('files.upload') && (
                    <button
                      className="customs-start-option"
                      type="button"
                      onClick={() => create('file')}
                    >
                      <span className="customs-start-icon">
                        <FileSpreadsheet size={22} aria-hidden="true" />
                      </span>
                      <span>
                        <strong>Импортировать файл</strong>
                        <small>Excel, Word, PDF или CSV</small>
                      </span>
                      <ArrowRight size={18} aria-hidden="true" />
                    </button>
                  )}
                  <button
                    className="customs-start-option"
                    type="button"
                    onClick={() => create('manual')}
                  >
                    <span className="customs-start-icon">
                      <ListPlus size={22} aria-hidden="true" />
                    </span>
                    <span>
                      <strong>Ввести список вручную</strong>
                      <small>Добавить позиции или вставить строки из Excel</small>
                    </span>
                    <ArrowRight size={18} aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}
            {Boolean(list.data?.items.length) && (
              <div className="customs-library-list">
                <div className="customs-list-head" aria-hidden="true">
                  <span>Название и источник</span>
                  <span>Создана</span>
                  <span>Проверено</span>
                  <span>Статус</span>
                  <span />
                </div>
                {list.data?.items.map((item) => (
                  <button
                    type="button"
                    className="customs-batch"
                    key={item.id}
                    onClick={() => open(item.id)}
                  >
                    <span className="customs-batch-name">
                      <span className="customs-batch-icon">
                        <ClipboardList size={20} aria-hidden="true" />
                      </span>
                      <span>
                        <strong>{item.title}</strong>
                        <small>
                          {item.source_filename ||
                            kinds[item.origin.kind as SourceKind] ||
                            'Источник CRM'}
                        </small>
                      </span>
                    </span>
                    <span className="customs-batch-date">{date(item.created_at)}</span>
                    <span className="customs-batch-progress">
                      <span>
                        {item.reviewed} из {item.total}
                      </span>
                      <progress
                        max={Math.max(item.total, 1)}
                        value={item.reviewed}
                        aria-label="Проверено позиций"
                      />
                    </span>
                    <span className="customs-batch-status">{status(item.status)}</span>
                    <ChevronRight className="customs-batch-arrow" size={19} aria-hidden="true" />
                  </button>
                ))}
              </div>
            )}
            {(page > 1 || list.data?.has_more) && (
              <div className="customs-pagination">
                <span>Страница {page}</span>
                <div className="inline-actions">
                  <Button
                    variant="secondary"
                    disabled={page === 1}
                    onClick={() => setPage((p) => p - 1)}
                  >
                    Назад
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={!list.data?.has_more}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    Далее
                  </Button>
                </div>
              </div>
            )}
          </section>
        ) : (
          <div className="customs-main">
            <div className="customs-back">
              <Button variant="ghost" onClick={() => open('')}>
                <ArrowLeft size={17} /> Все подборки
              </Button>
            </div>
            {details.loading && <Loading />}
            <ErrorBox error={details.error} retry={refresh} />
            {batch && (
              <section className="panel customs-dossier">
                <div className="customs-dossier-title">
                  <div>
                    <h1>{batch.title}</h1>
                    <p>
                      {batch.source_filename || kinds[batch.origin.kind as SourceKind]} ·{' '}
                      {date(batch.created_at)}
                    </p>
                  </div>
                  {status(batch.status)}
                </div>
                <div className="customs-stats" aria-label="Состояние позиций">
                  <div>
                    <span className="customs-stat-label">
                      <ClipboardList size={17} /> Всего позиций
                    </span>
                    <strong>{batch.total}</strong>
                  </div>
                  <div className="customs-stat-verified">
                    <span className="customs-stat-label">
                      <CheckCircle2 size={17} /> Проверено
                    </span>
                    <strong>
                      {batch.reviewed}
                      <small> / {batch.total}</small>
                    </strong>
                  </div>
                  <div className="customs-stat-conflicts">
                    <span className="customs-stat-label">
                      <TriangleAlert size={17} /> Противоречия
                    </span>
                    <strong>{batch.conflicts}</strong>
                  </div>
                  <div className="customs-stat-processing">
                    <span className="customs-stat-label">
                      <Search size={17} /> В обработке
                    </span>
                    <strong>{batch.queued + batch.processing}</strong>
                  </div>
                </div>
                {batch.total > 0 && (
                  <div className="customs-progress-summary">
                    <span>Готовность подборки</span>
                    <progress
                      max={batch.total}
                      value={batch.reviewed}
                      aria-label="Готовность подборки"
                    />
                    <strong>{Math.round((batch.reviewed / batch.total) * 100)}%</strong>
                  </div>
                )}
                {batch.import_error && <p className="field-error">{batch.import_error}</p>}
                {['queued', 'processing'].includes(batch.import_status) && (
                  <div className="customs-notes" role="status">
                    <strong>Импорт исходного перечня</strong>
                    <p>Файл обрабатывается. Товарные позиции появятся после завершения проверки.</p>
                  </div>
                )}
                {batch.import_status === 'failed' && (
                  <Button busy={action.busy} onClick={() => void command('retry_import')}>
                    Повторить импорт
                  </Button>
                )}
                {batch.import_status === 'completed' && (
                  <>
                    <div className="customs-actions">
                      <label className="customs-check customs-external-search">
                        <input
                          type="checkbox"
                          checked={external}
                          onChange={(e) => setExternal(e.target.checked)}
                        />
                        Искать сведения о товарах в интернете
                      </label>
                      <div className="inline-actions">
                        <Button
                          busy={action.busy}
                          disabled={batch.stage === 'sent' || !batch.total}
                          onClick={() =>
                            void command('check', { row_ids: checked, external_search: external })
                          }
                        >
                          <Search size={15} />
                          {checked.length ? 'Проверить выбранные' : 'Проверить все'}
                        </Button>
                        {batch.queued + batch.processing > 0 && (
                          <Button
                            variant="secondary"
                            busy={action.busy}
                            onClick={() => void command('cancel', { row_ids: checked })}
                          >
                            Отменить проверку
                          </Button>
                        )}
                        <Button
                          variant="secondary"
                          busy={action.busy}
                          disabled={batch.stage === 'sent'}
                          onClick={() => void command('accept_confirmed', { row_ids: checked })}
                        >
                          Принять подтверждённые подсказки
                        </Button>
                        <Button variant="secondary" onClick={() => void showQuestions()}>
                          Вопросы поставщику
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={batch.stage === 'sent'}
                          onClick={() => setAppend('')}
                        >
                          Добавить позиции
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={batch.stage === 'sent'}
                          onClick={() => setTemplate(batch.columns)}
                        >
                          <SlidersHorizontal size={15} /> Шаблон экспорта
                        </Button>
                      </div>
                    </div>
                    {questions && (
                      <div className="customs-notes">
                        <h3>Вопросы поставщику</h3>
                        <textarea
                          rows={8}
                          readOnly
                          value={questions}
                          aria-label="Текст для поставщика"
                        />
                        <div className="inline-actions">
                          <Button variant="secondary" onClick={() => void copyQuestions()}>
                            Копировать
                          </Button>
                          <Button variant="ghost" onClick={() => setQuestions(undefined)}>
                            Закрыть
                          </Button>
                        </div>
                      </div>
                    )}
                    <div className="customs-export-bar">
                      <span>
                        <Download size={17} /> Документы для брокера
                      </span>
                      <div className="inline-actions customs-downloads">
                        {auth.can('exports.download') &&
                          ['xlsx', 'docx', 'csv'].map((format) => (
                            <Button
                              key={format}
                              variant="secondary"
                              onClick={() => void exportFile(format)}
                            >
                              <Download size={14} />
                              {format.toUpperCase()}
                            </Button>
                          ))}
                        {auth.can('exports.download') && checked.length > 0 && (
                          <Button
                            variant="secondary"
                            disabled={checked.length > 180}
                            onClick={() => void exportFile('xlsx', true)}
                          >
                            Excel выбранных ({checked.length})
                          </Button>
                        )}
                      </div>
                    </div>
                    <div className="inline-actions customs-stage-actions">
                      {canReview && batch.stage !== 'ready' && batch.stage !== 'sent' && (
                        <Button
                          variant="secondary"
                          busy={action.busy}
                          disabled={!batch.total || batch.reviewed !== batch.total}
                          onClick={() => void command('ready')}
                        >
                          Готов к передаче брокеру
                        </Button>
                      )}
                      {canReview && batch.stage === 'ready' && (
                        <Button busy={action.busy} onClick={() => void command('sent')}>
                          Отметить передачу брокеру
                        </Button>
                      )}
                      {canReview && ['ready', 'sent'].includes(batch.stage) && (
                        <Button variant="secondary" onClick={() => setRework('')}>
                          На доработку
                        </Button>
                      )}
                    </div>
                    <ErrorBox error={action.error} />
                    <ErrorBox error={exportError} />
                    <div className="customs-table-heading">
                      <div>
                        <h3>Товарные позиции</h3>
                        <p>Откройте позицию, чтобы проверить характеристики и источники.</p>
                      </div>
                      <span>
                        {rows.length} из {batch.total} · выбрано {checked.length}
                      </span>
                    </div>
                    <div className="customs-filters">
                      <label className="field">
                        Поиск по позициям
                        <input
                          value={search}
                          onChange={(e) => setSearch(e.target.value)}
                          placeholder="Наименование, CAS, артикул"
                        />
                      </label>
                      <label className="field">
                        Фильтр
                        <select value={filter} onChange={(e) => setFilter(e.target.value)}>
                          <option value="all">Все позиции</option>
                          <option value="reviewed">Проверенные</option>
                          <option value="conflicts">С противоречиями</option>
                          <option value="warnings">Требуют уточнения</option>
                          <option value="sources">Без дополнительных источников</option>
                          {[
                            'cas',
                            'article',
                            'manufacturer',
                            'formula',
                            'description',
                            'image',
                          ].map((key) => (
                            <option key={key} value={key}>
                              Без поля «{batch.field_labels[key]}»
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <div className="customs-table">
                      <table>
                        <thead>
                          <tr>
                            <th>
                              <input
                                type="checkbox"
                                aria-label="Выбрать все видимые позиции"
                                checked={
                                  rows.length > 0 && rows.every((row) => checked.includes(row.id))
                                }
                                onChange={(e) =>
                                  setChecked((previous) =>
                                    e.target.checked
                                      ? Array.from(
                                          new Set([...previous, ...rows.map((row) => row.id)]),
                                        )
                                      : previous.filter((id) => !rows.some((row) => row.id === id)),
                                  )
                                }
                              />
                            </th>
                            <th>№</th>
                            <th>Товар</th>
                            <th>Производитель</th>
                            <th>Артикул / CAS</th>
                            <th>Фасовка / количество</th>
                            <th>Статус</th>
                            <th>Действие</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.length === 0 && (
                            <tr>
                              <td colSpan={8} className="customs-no-results">
                                {batch.total
                                  ? 'Нет позиций по выбранным фильтрам.'
                                  : 'В подборке ещё нет позиций.'}
                              </td>
                            </tr>
                          )}
                          {rows.map((row) => (
                            <tr key={row.id}>
                              <td>
                                <input
                                  type="checkbox"
                                  aria-label={`Выбрать строку ${row.position}`}
                                  checked={checked.includes(row.id)}
                                  onChange={(e) =>
                                    setChecked((previous) =>
                                      e.target.checked
                                        ? [...previous, row.id]
                                        : previous.filter((id) => id !== row.id),
                                    )
                                  }
                                />
                              </td>
                              <td>{row.fields.row_number || row.position}</td>
                              <td className="customs-product-name">
                                <strong>
                                  {row.fields.name_ru || row.fields.name_en || 'Без названия'}
                                </strong>
                                {row.fields.name_ru &&
                                  row.fields.name_en &&
                                  row.fields.name_ru !== row.fields.name_en && (
                                    <small>{row.fields.name_en}</small>
                                  )}
                              </td>
                              <td>{row.fields.manufacturer || '—'}</td>
                              <td>
                                {row.fields.article || '—'}
                                <br />
                                {row.fields.cas || '—'}
                              </td>
                              <td>
                                {row.fields.packaging || '—'} / {row.fields.quantity || '—'}
                              </td>
                              <td>{status(rowLabel(row))}</td>
                              <td>
                                <Button variant="ghost" onClick={() => setEditing(row)}>
                                  Открыть
                                </Button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </section>
            )}
          </div>
        )}
      </div>
      {creating && (
        <CreateDossier
          prefill={prefill}
          initialKind={initialKind}
          onClose={() => {
            setCreating(false);
            setPrefill(undefined);
          }}
          onCreated={(id) => {
            setCreating(false);
            setPrefill(undefined);
            open(id);
            setPage(1);
            listRefresh();
          }}
        />
      )}
      {batch && editing && (
        <RowEditor
          key={editing.id}
          batch={batch}
          row={editing}
          onClose={() => setEditing(undefined)}
          onSaved={saved}
        />
      )}
      {batch && template && (
        <Modal title="Колонки брокерского документа" onClose={() => setTemplate(undefined)}>
          <div className="customs-form">
            <div className="inline-actions">
              <Button variant="secondary" onClick={() => setTemplate(basicColumns)}>
                Базовый
              </Button>
              <Button
                variant="secondary"
                onClick={() => setTemplate(Object.keys(batch.field_labels))}
              >
                Расширенный
              </Button>
            </div>
            {Object.entries(batch.field_labels).map(([key, label]) => (
              <label key={key} className="customs-check">
                <input
                  type="checkbox"
                  checked={template.includes(key)}
                  disabled={key === 'row_number'}
                  onChange={(e) =>
                    setTemplate((prev) =>
                      e.target.checked
                        ? [...(prev || []), key]
                        : (prev || []).filter((value) => key !== value),
                    )
                  }
                />
                {label}
              </label>
            ))}
            <ErrorBox error={action.error} />
            <Button
              busy={action.busy}
              onClick={() => void command('template', { columns: template })}
            >
              Сохранить шаблон
            </Button>
          </div>
        </Modal>
      )}
      {batch && append !== undefined && (
        <Modal title="Добавить исходные позиции" onClose={() => setAppend(undefined)}>
          <label className="field">
            Одна строка на товар
            <textarea rows={7} value={append} onChange={(e) => setAppend(e.target.value)} />
          </label>
          <ErrorBox error={action.error} />
          <Button busy={action.busy} disabled={!append.trim()} onClick={() => void add()}>
            Добавить
          </Button>
        </Modal>
      )}
      {batch && rework !== undefined && (
        <Modal title="Вернуть подборку в доработку" onClose={() => setRework(undefined)}>
          <label className="field">
            Причина
            <textarea rows={3} value={rework} onChange={(e) => setRework(e.target.value)} />
          </label>
          <ErrorBox error={action.error} />
          <Button
            busy={action.busy}
            disabled={!rework.trim()}
            onClick={() => void command('rework', { reason: rework })}
          >
            Вернуть
          </Button>
        </Modal>
      )}
    </div>
  );
}
