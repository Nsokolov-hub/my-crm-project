import { useQuery } from '@tanstack/react-query';
import { Plus, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../app/Auth';
import { DirectorySelect } from '../components/Form';
import { QuoteResult } from '../components/assistant/QuoteAssistant';
import { isActiveAssistantJob } from '../components/assistant/quoteTypes';
import type { AssistantQuoteDocument, AssistantQuoteJob } from '../components/assistant/quoteTypes';
import { Badge, Button, Empty, ErrorBox, Loading, Modal, PageHeading } from '../components/ui';
import { api } from '../lib/api';
import { date } from '../lib/format';
import { useApi, useCommand } from '../lib/hooks';
import { queryClient } from '../lib/queryClient';
import type { Entity } from '../lib/types';
import { QuoteSheetEditor } from './RequestProcurement';

type InboxJob = AssistantQuoteJob & {
  request_id: string;
  request_number: string;
  request_title: string;
  supplier_id: string | null;
  supplier_name: string | null;
};

type Inbox = { has_more?: boolean; enabled: boolean; items: InboxJob[] };

const MAX_FILES = 8;
const MAX_BYTES = 25 * 1024 * 1024;

const statuses = {
  queued: 'В очереди',
  processing: 'Обрабатывается',
  completed: 'Готово',
  failed: 'Не обработано',
};

export function QuoteRecognition() {
  const auth = useAuth();
  const canUpload = auth.can('files.upload');
  const [draftsOnly, setDraftsOnly] = useState(false);
  const [page, setPage] = useState(1);
  const jobs = useApi<Inbox>(
    !draftsOnly && page === 1 ? '/ai/quotes' : '/ai/quotes?drafts=' + draftsOnly + '&page=' + page,
  );
  const [creating, setCreating] = useState(false);
  const [requestId, setRequestId] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [validation, setValidation] = useState<unknown>();
  const viewer = useRef<HTMLElement>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const [draft, setDraft] = useState<{ requestId: string; document: AssistantQuoteDocument }>();
  const inputRef = useRef<HTMLInputElement>(null);
  const operation = useCommand();
  const items = jobs.error ? [] : jobs.data?.items || [];
  const { refresh } = jobs;
  const running = items.some((item) => isActiveAssistantJob(item.status));
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(refresh, 3500);
    return () => clearInterval(timer);
  }, [running, refresh]);
  const selected = items.find((job) => job.id === selectedId);
  const path = selected
    ? `/ai/requests/${encodeURIComponent(selected.request_id)}/jobs/${encodeURIComponent(selected.id)}`
    : null;
  const detail = useQuery(
    {
      queryKey: ['api', path],
      queryFn: ({ signal }) => api<AssistantQuoteJob>(path!, { signal }),
      enabled: Boolean(path && !jobs.error),
      refetchInterval: (query) =>
        isActiveAssistantJob(query.state.data?.status || selected?.status) ? 2500 : false,
    },
    queryClient,
  );
  const job = detail.data;
  useEffect(() => {
    if (selectedId && job?.result) viewer.current?.scrollIntoView?.({ block: 'start' });
  }, [selectedId, job?.result]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!requestId || !supplierId || !files.length || operation.busy) return;
    if (files.length > MAX_FILES) return setValidation(new Error('Выберите до восьми файлов.'));
    if (files.reduce((total, file) => total + file.size, 0) > MAX_BYTES)
      return setValidation(new Error('Общий размер файлов превышает 25 МиБ.'));
    const body = new FormData();
    body.append('request_id', requestId);
    body.append('supplier_id', supplierId);
    files.forEach((file) => body.append('files', file));
    setValidation(undefined);
    try {
      const created = await operation.run<InboxJob>('/ai/quotes', body);
      if (!created) return;
      setPage(1);
      setDraftsOnly(false);
      setSelectedId(created.id);
      setCreating(false);
      setFiles([]);
      setRequestId('');
      setSupplierId('');
      if (inputRef.current) inputRef.current.value = '';
      jobs.refresh();
    } catch {
      // Ошибка остаётся под формой, файлы можно отправить ещё раз.
    }
  }

  return (
    <>
      <PageHeading
        eyebrow="Закупки"
        title="Распознавание КП"
        description="Укажите заявку и поставщика, затем приложите скрин письма, вырезку таблицы или файл КП."
        actions={
          canUpload && jobs.data?.enabled !== false ? (
            <Button type="button" onClick={() => setCreating(true)}>
              <Plus size={16} /> Создать
            </Button>
          ) : undefined
        }
      />
      <div className="inline-actions">
        <Button
          type="button"
          variant={draftsOnly ? 'secondary' : 'primary'}
          aria-pressed={!draftsOnly}
          onClick={() => {
            setPage(1);
            setDraftsOnly(false);
            setSelectedId(undefined);
          }}
        >
          Все КП
        </Button>
        <Button
          type="button"
          variant={draftsOnly ? 'primary' : 'secondary'}
          aria-pressed={draftsOnly}
          onClick={() => {
            setPage(1);
            setDraftsOnly(true);
            setSelectedId(undefined);
          }}
        >
          Черновики
        </Button>
        {(page > 1 || jobs.data?.has_more) && (
          <>
            <Button
              type="button"
              variant="ghost"
              disabled={page === 1}
              onClick={() => {
                setPage(page - 1);
                setSelectedId(undefined);
              }}
            >
              Назад
            </Button>
            <span>Страница {page}</span>
            <Button
              type="button"
              variant="ghost"
              disabled={!jobs.data?.has_more}
              onClick={() => {
                setPage(page + 1);
                setSelectedId(undefined);
              }}
            >
              Далее
            </Button>
          </>
        )}
      </div>
      {jobs.loading && <Loading />}
      <ErrorBox error={jobs.error} retry={jobs.refresh} />
      {jobs.data?.enabled === false && (
        <p className="info-note">Разбор новых КП сейчас недоступен.</p>
      )}
      {jobs.data && items.length === 0 && (
        <Empty
          title={draftsOnly ? 'Нет незавершённых черновиков' : 'Пока нет разборов'}
          description={
            draftsOnly
              ? 'В разделе «Все КП» можно открыть исходные распознавания.'
              : 'Нажмите «Создать», выберите заявку и поставщика и приложите скрин КП.'
          }
        />
      )}
      {items.length > 0 && (
        <section className="panel assistant-panel">
          <h2>Очередь распознавания · {items.length}</h2>
          <div className="job-list">
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={selectedId === item.id}
                onClick={() => setSelectedId(selectedId === item.id ? undefined : item.id)}
              >
                <span>{date(item.created_at, true)}</span>
                <strong>
                  {item.request_number} · {item.supplier_name} ·{' '}
                  {item.files.map((f) => f.name).join(', ')}
                </strong>
                <Badge
                  value={
                    item.files.some((f) => f.review_status === 'draft')
                      ? 'Черновик'
                      : item.files.every((f) => f.review_status === 'posted') && item.files.length
                        ? 'Проведено'
                        : statuses[item.status]
                  }
                  tone={
                    item.status === 'failed'
                      ? 'red'
                      : item.status === 'completed'
                        ? 'green'
                        : 'amber'
                  }
                />
              </button>
            ))}
          </div>
        </section>
      )}
      {selected && (
        <section ref={viewer} style={{ scrollMarginTop: 80 }} className="panel assistant-panel">
          <div className="section-heading">
            <div>
              <h2>Разбор</h2>
              <p>
                <Link to={`/requests/${selected.request_id}?tab=quotes`}>
                  Заявка {selected.request_number}
                </Link>
                {selected.request_title ? ` · ${selected.request_title}` : ''}
                {selected.supplier_name ? ` · ${selected.supplier_name}` : ''}
              </p>
            </div>
          </div>
          {job?.files.map((file) =>
            file.error ? (
              <p key={file.id} className="field-error">
                {file.name} · {file.error}
              </p>
            ) : null,
          )}
          {job && (
            <div className="inline-actions" role="status">
              <Badge
                value={statuses[job.status]}
                tone={job.status === 'failed' ? 'red' : undefined}
              />
              {isActiveAssistantJob(job.status) && <span>Распознавание идёт в фоне.</span>}
            </div>
          )}
          {job?.error && <p className="field-error">{job.error}</p>}
          {detail.isPending && !job && <Loading />}
          <ErrorBox error={detail.error} retry={() => void detail.refetch()} />
          {job?.result && (
            <QuoteResult
              key={job.id}
              requestId={selected.request_id}
              jobId={job.id}
              result={job.result}
              onNavigate={() => undefined}
              onReview={(document) => setDraft({ requestId: selected.request_id, document })}
            />
          )}
        </section>
      )}
      {creating && (
        <Modal title="Новое распознавание КП" onClose={() => !operation.busy && setCreating(false)}>
          <form className="form-body" onSubmit={(event) => void submit(event)}>
            <p>
              Скрин или вырезка письма подходит. В письме можно оставить только таблицу предложения.
            </p>
            <div className="form-grid">
              <label className="field">
                Заявка
                <DirectorySelect
                  field={{
                    name: 'request_id',
                    label: 'Заявка',
                    type: 'select',
                    source: '/requests',
                    required: true,
                    formatLabel: (row: Entity) =>
                      `${row.number || ''}${row.title ? ` · ${row.title}` : ''}`.trim(),
                  }}
                  value={requestId}
                  onChange={(value) => setRequestId(String(value || ''))}
                />
              </label>
              <label className="field">
                Поставщик
                <DirectorySelect
                  field={{
                    name: 'supplier_id',
                    label: 'Поставщик',
                    type: 'select',
                    source: '/counterparties?kind=supplier',
                    required: true,
                  }}
                  value={supplierId}
                  onChange={(value) => setSupplierId(String(value || ''))}
                />
              </label>
            </div>
            <label className="field">
              Файлы КП, до 8 файлов и 25 МиБ всего
              <input
                ref={inputRef}
                type="file"
                accept=".pdf,.png,.jpg,.jpeg,.txt,.csv,.xlsx,.docx,image/png,image/jpeg"
                multiple
                disabled={operation.busy}
                onChange={(event) => {
                  setFiles(Array.from(event.target.files || []));
                  setValidation(undefined);
                  operation.setError(undefined);
                }}
              />
            </label>
            <ErrorBox error={validation || operation.error} />
            <div className="modal-footer">
              <Button
                type="submit"
                busy={operation.busy}
                disabled={!requestId || !supplierId || !files.length}
              >
                <Upload size={15} /> Разобрать
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {draft && (
        <QuoteSheetEditor
          requestId={draft.requestId}
          initialDraft={draft.document}
          onClose={() => setDraft(undefined)}
          onSaved={() => {
            setDraft(undefined);
            jobs.refresh();
            void detail.refetch();
          }}
        />
      )}
    </>
  );
}
