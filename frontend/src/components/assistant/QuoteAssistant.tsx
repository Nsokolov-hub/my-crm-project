import { useQuery } from '@tanstack/react-query';
import { Download, Sparkles, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, download } from '../../lib/api';
import { date, decimal } from '../../lib/format';
import { useApi, useCommand } from '../../lib/hooks';
import { queryClient } from '../../lib/queryClient';
import { Badge, Button, DataTable, Empty, ErrorBox, Loading, Modal } from '../ui';
import { AssistantChat } from './AssistantChat';
import { isActiveAssistantJob } from './quoteTypes';
import type { AssistantQuoteDocument, AssistantQuoteJob, AssistantQuoteRow } from './quoteTypes';
import { OfferRows, priced } from './QuotePreview';
import './assistant.scss';

const MAX_FILES = 8;
const MAX_BYTES = 25 * 1024 * 1024;

const statuses = {
  queued: 'В очереди',
  processing: 'Обрабатывается',
  completed: 'Готово',
  failed: 'Не обработано',
};

export const quoteMatchLabels = {
  matched: 'Сопоставлено',
  ambiguous: 'Проверить совпадение',
  missing: 'Нет совпадения',
};

type JobList = { enabled: boolean; items: AssistantQuoteJob[] };

function offerPrice(item: AssistantQuoteRow) {
  return item.unit_price == null
    ? '—'
    : `${decimal(item.unit_price)} ${item.currency || ''}`.trim();
}

const sourceQuantityUnits = {
  package: 'фасовок',
  mass: 'единиц массы',
  volume: 'единиц объёма',
  other: 'другая единица',
};

const sourcePriceUnits = {
  package: 'за фасовку',
  mass: 'за единицу массы',
  volume: 'за единицу объёма',
  other: 'за другую единицу',
};

export function quoteSourceQuantity(item: AssistantQuoteRow) {
  if (item.quantity == null) return '—';
  const unit = item.quantity_basis && sourceQuantityUnits[item.quantity_basis];
  return `${decimal(item.quantity)} · ${unit || 'единица количества неясна'}`;
}

export function quoteSourcePrice(item: AssistantQuoteRow) {
  if (item.unit_price == null) return '—';
  const unit = item.price_basis && sourcePriceUnits[item.price_basis];
  return `${offerPrice(item)} · ${unit || 'единица цены неясна'}`;
}

export function quoteLead(item: {
  delivery_days?: number | null;
  lead_time?: string | null;
  lead_time_min_days?: number | null;
  lead_time_max_days?: number | null;
}) {
  if (
    item.lead_time_min_days != null &&
    item.lead_time_max_days != null &&
    item.lead_time_min_days !== item.lead_time_max_days
  )
    return `${item.lead_time_min_days}–${item.lead_time_max_days} дн. (по КП: ${item.lead_time || ''})`;
  if (item.delivery_days != null) return `${item.delivery_days} дн.`;
  return item.lead_time?.trim() || '—';
}

export function QuoteResult({
  requestId,
  jobId,
  result,
  onNavigate,
  onReview,
}: {
  requestId: string;
  jobId: string;
  result: NonNullable<AssistantQuoteJob['result']>;
  onNavigate: () => void;
  onReview: (document: AssistantQuoteDocument) => void;
}) {
  const [pickedFile, setPickedFile] = useState(
    () => result.documents.find((d) => d.review && !d.review.quote_id)?.file_id || '',
  );
  const [chatOpen, setChatOpen] = useState(false);
  const [chatFileId, setChatFileId] = useState('');
  const [fileError, setFileError] = useState<unknown>();
  const documentsById = new Map(result.documents.map((document) => [document.file_id, document]));
  const document = documentsById.get(pickedFile) || result.documents[0];
  const comparison = result.groups
    .filter((group) => new Set(group.offers.map((offer) => offer.file_id)).size > 1)
    .flatMap((group) =>
      group.offers.flatMap((offer) => {
        const source = documentsById.get(offer.file_id);
        const item = source?.items[offer.item_index];
        return source && item
          ? [
              {
                id: `${offer.file_id}:${offer.item_index}`,
                groupKey: `${group.nomenclature_id}:${group.packing_id}`,
                title: group.title,
                item,
                source,
              },
            ]
          : [];
      }),
    );

  function sourceButton(source: AssistantQuoteDocument, page?: number | null) {
    return (
      <Button
        type="button"
        variant="ghost"
        title={source.filename}
        aria-label={`Скачать ${source.filename}${page ? `, страница ${page}` : ''}`}
        onClick={() => {
          setFileError(undefined);
          void download(
            `/files/${encodeURIComponent(source.file_id)}/download`,
            source.filename,
          ).catch(setFileError);
        }}
      >
        <Download size={15} />
        {page ? `Исходник, стр. ${page}` : 'Исходник КП'}
      </Button>
    );
  }

  return (
    <div className="assistant-panel">
      <ErrorBox error={fileError} />
      {document && (
        <section>
          <div className="inline-actions">
            <Button
              type="button"
              variant="secondary"
              aria-expanded={chatOpen}
              onClick={() => setChatOpen((current) => !current)}
            >
              <Sparkles size={16} />
              Спросить ИИ-ассистента
            </Button>
            {chatOpen && result.documents.length > 1 && (
              <label className="field">
                КП для вопроса
                <select value={chatFileId} onChange={(event) => setChatFileId(event.target.value)}>
                  <option value="">Все предложения</option>
                  {result.documents.map((source) => (
                    <option key={source.file_id} value={source.file_id}>
                      {source.filename}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {chatOpen && (
            <AssistantChat
              scope="quote"
              contextId={jobId}
              requestId={requestId}
              fileId={chatFileId || undefined}
              title="ИИ-ассистент · КП"
              onNavigate={onNavigate}
            />
          )}
        </section>
      )}
      {result.documents.length > 1 && (
        <section>
          <h3>Сравнение предложений</h3>
          <p className="muted">
            Сравниваются совпадающие товары в одинаковой фасовке, если цена и количество указаны в
            фасовках.
            {result.rates_profile && ` Курс взят из профиля «${result.rates_profile}».`}
          </p>
          <DataTable
            rows={comparison}
            group={(row) => ({ key: row.groupKey, label: row.title })}
            empty={
              <Empty
                compact
                title="Нет сопоставимых предложений"
                description="Проверьте распознанные строки отдельных КП."
              />
            }
            cardsOnMobile
            columns={[
              {
                key: 'supplier',
                label: 'Поставщик',
                render: (row) => row.source.supplier || row.source.filename,
              },
              {
                key: 'quantity',
                label: 'Количество фасовок',
                render: (row) => decimal(row.item.draft_quantity),
              },
              { key: 'price', label: 'Цена за фасовку', render: (row) => offerPrice(row.item) },
              {
                key: 'price_rub',
                label: 'За фасовку, ₽',
                render: (row) => decimal(row.item.unit_price_rub),
              },
              {
                key: 'delivery',
                label: 'Срок',
                render: (row) => quoteLead(row.item),
              },
              {
                key: 'payment',
                label: 'Условия оплаты',
                render: (row) => row.source.payment_terms || '—',
              },
              {
                key: 'source',
                label: 'Источник',
                render: (row) => sourceButton(row.source, row.item.page),
              },
            ]}
          />
        </section>
      )}
      {document && (
        <section>
          <h3>Распознанные позиции</h3>
          <div className="inline-actions">
            {result.documents.length > 1 && (
              <label className="field">
                Предложение
                <select
                  value={document.file_id}
                  onChange={(event) => setPickedFile(event.target.value)}
                >
                  {result.documents.map((source) => (
                    <option key={source.file_id} value={source.file_id}>
                      {source.filename}
                      {source.review?.quote_id
                        ? ' · ' + source.review.quote_number
                        : source.review
                          ? ' · Черновик'
                          : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {sourceButton(document)}
            <Button
              type="button"
              disabled={Boolean(document.review?.quote_id)}
              onClick={() => onReview({ ...document, job_id: jobId })}
            >
              {document.review?.quote_id
                ? 'Проведена · ' + document.review.quote_number
                : document.review
                  ? 'Продолжить черновик'
                  : 'Проверить черновик квоты'}
            </Button>
          </div>
          <p className="muted">
            {document.filename}
            {document.supplier && ` · ${document.supplier}`}
            {document.payment_terms && ` · Оплата ${document.payment_terms}`}
          </p>
          {(document.quotation_number ||
            document.quotation_date ||
            document.validity ||
            document.delivery_terms ||
            document.freight ||
            document.total_amount) && (
            <p className="muted">
              {[
                document.quotation_number && `КП № ${document.quotation_number}`,
                document.quotation_date && `Дата ${document.quotation_date}`,
                document.validity && `Действует ${document.validity}`,
                document.delivery_terms && `Поставка ${document.delivery_terms}`,
                document.freight && `Доставка по КП ${document.freight}`,
                document.total_amount && `Итого по КП ${document.total_amount}`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
          {Boolean(document.warnings?.length) && (
            <ul className="assistant-quote-warnings" aria-label="Замечания к распознаванию">
              {document.warnings?.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          )}
          {!document.review && document.items.some((r) => !priced(r)) && (
            <p className="info-note">
              Без цены — {document.items.filter((r) => !priced(r)).length}. Можно дозаполнить или
              удалить в черновике.
            </p>
          )}
          {document.review && (
            <p className="muted">
              Ниже исходное распознавание.{' '}
              {document.review.quote_id ? 'В квоте' : 'В сохранённом черновике'} строк —{' '}
              {document.review.draft.rows.length}.
            </p>
          )}
          <OfferRows key={document.file_id} document={document} price={quoteSourcePrice} />
        </section>
      )}
    </div>
  );
}

export function QuoteAssistant({
  requestId,
  jobId,
  canUpload,
  onChangeJob,
  onClose,
  onReview,
}: {
  requestId: string;
  jobId?: string;
  canUpload: boolean;
  onChangeJob: (id: string) => void;
  onClose: () => void;
  onReview: (document: AssistantQuoteDocument) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [validation, setValidation] = useState<unknown>();
  const operation = useCommand();
  const base = `/ai/requests/${encodeURIComponent(requestId)}`;
  const jobs = useApi<JobList>(`${base}/jobs`);
  const { refresh } = jobs;
  const running = jobs.data?.items.some((j) => isActiveAssistantJob(j.status));
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(refresh, 3500);
    return () => clearInterval(timer);
  }, [running, refresh]);
  const availableJobs = jobs.error ? undefined : jobs.data;
  const selected = availableJobs?.items.find((job) => job.id === jobId) || availableJobs?.items[0];
  const selectedId = jobId || selected?.id;
  const path = selectedId ? `${base}/jobs/${encodeURIComponent(selectedId)}` : null;
  const detail = useQuery(
    {
      queryKey: ['api', path],
      queryFn: ({ signal }) => api<AssistantQuoteJob>(path!, { signal }),
      enabled: Boolean(path && !jobs.error),
      refetchInterval: (query) =>
        query.state.error
          ? false
          : isActiveAssistantJob(query.state.data?.status || selected?.status)
            ? 2500
            : false,
    },
    queryClient,
  );
  const job =
    !jobs.error && !detail.error
      ? detail.data || (selected?.id === jobId || !jobId ? selected : undefined)
      : undefined;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!files.length || operation.busy) return;
    if (files.length > MAX_FILES) return setValidation(new Error('Выберите до восьми файлов.'));
    if (files.reduce((total, file) => total + file.size, 0) > MAX_BYTES)
      return setValidation(new Error('Общий размер файлов превышает 25 МиБ.'));
    const body = new FormData();
    files.forEach((file) => body.append('files', file));
    setValidation(undefined);
    try {
      const created = await operation.run<AssistantQuoteJob>(`${base}/quotes`, body);
      if (!created) return;
      queryClient.setQueryData(['api', `${base}/jobs/${encodeURIComponent(created.id)}`], created);
      queryClient.setQueryData<JobList>(['api', `${base}/jobs`], (current) => ({
        enabled: current?.enabled ?? true,
        items: [created, ...(current?.items || []).filter((item) => item.id !== created.id)],
      }));
      onChangeJob(created.id);
      setFiles([]);
      if (inputRef.current) inputRef.current.value = '';
      jobs.refresh();
    } catch {
      // Ошибка отображается под формой. Исходные файлы доступны для повторной отправки.
    }
  }

  return (
    <Modal
      title="Сравнение КП"
      wide
      className="quote-assistant-modal"
      onClose={() => {
        if (!operation.busy) onClose();
      }}
    >
      <div className="form-body assistant-panel">
        {jobs.loading && <Loading />}
        <ErrorBox error={jobs.error} retry={jobs.refresh} />
        {availableJobs?.enabled === false && (
          <p className="info-note">Разбор новых КП сейчас недоступен.</p>
        )}
        {availableJobs?.enabled && canUpload && (
          <form onSubmit={(event) => void submit(event)}>
            <div className="inline-actions">
              <label className="field">
                Файлы КП, до 8 файлов и 25 МиБ всего
                <input
                  ref={inputRef}
                  type="file"
                  accept=".pdf,.png,.jpg,.jpeg,.txt,.csv,.xlsx,.docx"
                  multiple
                  disabled={operation.busy || operation.uncertain}
                  onChange={(event) => {
                    setFiles(Array.from(event.target.files || []));
                    setValidation(undefined);
                    operation.setError(undefined);
                  }}
                />
              </label>
              <Button type="submit" busy={operation.busy} disabled={!files.length}>
                <Upload size={15} /> Разобрать КП
              </Button>
            </div>
            <ErrorBox error={validation || operation.error} />
          </form>
        )}
        {Boolean(availableJobs?.items.length) && (
          <div className="job-list" aria-label="Результаты обработки">
            {availableJobs?.items.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={selectedId === item.id}
                onClick={() => onChangeJob(item.id)}
              >
                <span>{date(item.created_at, true)}</span>
                <strong>{item.files.map((file) => file.name).join(', ')}</strong>
                <span>{statuses[item.status]}</span>
              </button>
            ))}
          </div>
        )}
        {detail.isPending && path && !jobs.error && !job && <Loading />}
        <ErrorBox error={detail.error} retry={() => void detail.refetch()} />
        {job && (
          <section aria-label="Состояние задания">
            <div className="inline-actions" role="status">
              <Badge
                value={statuses[job.status]}
                tone={job.status === 'failed' ? 'red' : undefined}
              />
              {isActiveAssistantJob(job.status) && (
                <span>Можно закрыть окно. Обработка продолжится в фоне.</span>
              )}
            </div>
            {job.error && <p className="field-error">{job.error}</p>}
            <ul className="assistant-records">
              {job.files.map((file) => (
                <li key={file.id}>
                  <div className="inline-actions">
                    <span>{file.name}</span>
                    <Badge
                      value={statuses[file.status]}
                      tone={file.status === 'failed' ? 'red' : undefined}
                    />
                  </div>
                  {file.error && <span className="field-error">{file.error}</span>}
                </li>
              ))}
            </ul>
          </section>
        )}
        {job?.result && (
          <QuoteResult
            key={job.id}
            requestId={requestId}
            jobId={job.id}
            result={job.result}
            onNavigate={onClose}
            onReview={onReview}
          />
        )}
      </div>
    </Modal>
  );
}
