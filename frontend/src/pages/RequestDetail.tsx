import { ArrowLeft, Paperclip, Pencil, Plus, Sparkles, Upload } from 'lucide-react';
import { useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useApi, useCommand } from '../lib/hooks';
import { useAuth } from '../app/Auth';
import { RequestCertificatesButton } from '../components/CertificateAttachments';
import { TableImportDialog } from '../components/TableImportDialog';
import { StockSnapshot } from '../components/StockSnapshot';
import { AssistantChat } from '../components/assistant/AssistantChat';
import type { Entity, Page } from '../lib/types';
import { requestEditFields, taskFields } from '../lib/fields';
import { date } from '../lib/format';
import { useMobileViewport } from '../lib/useMobileViewport';
import {
  Badge,
  Button,
  DetailPairs,
  ErrorBox,
  Loading,
  Modal,
  PageHeading,
  Section,
} from '../components/ui';
import { Collection } from '../components/Collection';
import { RecordForm } from '../components/Form';
import { RequestRfqs, RequestQuotes } from './RequestProcurement';
import { RequestCalculations } from './RequestCalculations';
import { RequestItemEditor } from './RequestItemEditor';
import { RequestDocuments } from './RequestDocuments';
import { RequestPriceReductions } from './RequestPriceReductions';
import { RequestPayments } from './RequestPayments';
import { RequestFulfillment } from './Fulfillment';
import { Chats, FilesPanel } from './Communication';

const tabs = [
  ['overview', 'Обзор'],
  ['items', 'Позиции запроса'],
  ['rfqs', 'Запросы поставщикам'],
  ['quotes', 'Квоты'],
  ['calculations', 'Расчёты'],
  ['documents', 'КП и счета'],
  ['payments', 'Оплаты'],
  ['fulfillment', 'Исполнение'],
  ['history', 'История и обсуждение'],
];
const SITE_CHANNELS: Record<string, string> = {
  cpc: 'реклама',
  organic: 'поиск',
  referral: 'переход с сайта',
  direct: 'прямой заход',
  email: 'рассылка',
  social: 'соцсети',
};

/** «Сайт: заявка W-1, реклама (yandex / cpc)» — откуда пришла заявка, созданная из заявки с сайта */
function sourceLabel(row: Entity) {
  const site = row.site_request as
    { number: string; channel?: string | null; last_touch?: string | null } | null | undefined;
  if (!site) return String(row.source);
  const channel = site.channel ? `, ${SITE_CHANNELS[site.channel] ?? site.channel}` : '';
  return `${String(row.source)}: заявка ${site.number}${channel}${site.last_touch ? ` (${site.last_touch})` : ''}`;
}

export function RequestDetail() {
  const mobile = useMobileViewport();
  const navigate = useNavigate();
  const location = useLocation();
  const { id = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') || 'overview';
  const auth = useAuth();
  const canRead = auth.can('requests.read');
  const canWrite = auth.can('requests.write');
  const canAddTask = auth.can('tasks.write');
  const request = useApi<Entity>(canRead ? `/requests/${id}` : null);
  const start = useCommand();
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState('');
  const [edit, setEdit] = useState(false);
  const [item, setItem] = useState<Entity>();
  const [editingItem, setEditingItem] = useState(false);
  const [comment, setComment] = useState(false);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [addingItem, setAddingItem] = useState(false);
  const [task, setTask] = useState(false);
  const [revision, setRevision] = useState(0);
  const [selectedItemIds, setSelectedItemIds] = useState<Set<string>>(new Set());
  const [rfqItemIds, setRfqItemIds] = useState<string[]>([]);
  const [mailItemIds, setMailItemIds] = useState<string[]>();
  const [quoteItemIds, setQuoteItemIds] = useState<string[]>([]);
  const [reductionQuoteItemIds, setReductionQuoteItemIds] = useState<string[]>([]);
  const reductions = useApi<Page>(
    canRead && auth.can('finance.purchase.read') ? `/requests/${id}/price-reductions` : null,
  );
  const counts = useApi<Page>(
    canRead && !mobile ? `/requests/${id}/items?page_size=1&ui_revision=${revision}` : null,
  );
  // The same list the attachments panel loads, so the count costs no extra request.
  const files = useApi<Page>(
    canRead ? `/files?entity_type=request&entity_id=${id}&page_size=100` : null,
  );
  const [filesOpen, setFilesOpen] = useState(false);
  const [chatRequestId, setChatRequestId] = useState<string>();
  const refresh = () => {
    request.refresh();
    reductions.refresh();
    counts.refresh();
    setRevision((v) => v + 1);
  };
  if (!canRead)
    return (
      <p className="info-note" role="status">
        Нет доступа к заявкам.
      </p>
    );
  if (request.loading) return <Loading />;
  if (request.error) return <ErrorBox error={request.error} retry={request.refresh} />;
  if (!request.data) return null;
  const row = request.data;
  const reductionVisible =
    tab === 'price-reductions' ||
    (reductions.data?.items || []).some((item) =>
      ['approved', 'awaiting_price_reduction', 'completed'].includes(String(item.status)),
    );
  const visibleTabs = [
    ...tabs.slice(0, 4),
    ...(reductionVisible ? [['price-reductions', 'Запрос на снижение']] : []),
    ...tabs.slice(4),
  ];
  const sourceColumns = (row.source_columns || []) as string[];
  const returnToRequests = location.state?.returnToRequests === true;
  function selectTab(nextTab: string) {
    const next = new URLSearchParams(params);
    next.set('tab', nextTab);
    setParams(next, { replace: true, state: location.state });
    request.refresh();
  }
  function closeItem() {
    setItem(undefined);
    setEditingItem(false);
  }
  return (
    <>
      <Link
        className="back-link"
        to="/requests"
        onClick={(event) => {
          if (!returnToRequests || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
            return;
          event.preventDefault();
          navigate(-1);
        }}
      >
        <ArrowLeft size={16} />
        Все заявки
      </Link>
      {location.state?.created && (
        <p className="info-note" role="status">
          Заявка {String(row.number)} создана.
        </p>
      )}
      <PageHeading
        eyebrow={String(row.number)}
        title={String(row.title)}
        description={String(row.client_name || '')}
        actions={
          <>
            <Badge value={row.commercial_stage} />
            {auth.can('ai.use') && (
              <Button type="button" variant="secondary" onClick={() => setChatRequestId(id)}>
                <Sparkles size={16} />
                Спросить ИИ-ассистента
              </Button>
            )}
            {auth.can('ai.use') && auth.can('catalog.read') && (
              <Link
                className="button secondary"
                to={`/customs-descriptions?source=request&id=${encodeURIComponent(id)}`}
              >
                Таможенное описание
              </Link>
            )}
            <RequestCertificatesButton requestId={id} refreshKey={revision} />
            <Button variant="secondary" onClick={() => setFilesOpen(true)}>
              <Paperclip size={16} />
              Вложения{files.data ? ` (${files.data.total})` : ''}
            </Button>
            {canWrite && (
              <Button variant="secondary" onClick={() => setEdit(true)}>
                <Pencil size={16} />
                Изменить
              </Button>
            )}
          </>
        }
      />
      {!mobile && (
        <nav className="tabs request-detail-tabs" aria-label="Разделы заявки">
          {visibleTabs.map(([key, title]) => (
            <button
              key={key}
              className={tab === key ? 'active' : ''}
              aria-current={tab === key ? 'page' : undefined}
              onClick={() => selectTab(key)}
            >
              {title}
              {key === 'items' && <span>{counts.data?.total ?? 0}</span>}
            </button>
          ))}
        </nav>
      )}
      {mobile && (
        <label className="mobile-request-sections">
          Раздел заявки
          <select value={tab} onChange={(event) => selectTab(event.target.value)}>
            {visibleTabs.map(([key, title]) => (
              <option key={key} value={key}>
                {title}
              </option>
            ))}
          </select>
        </label>
      )}
      {tab === 'overview' && (
        <>
          <div className="dashboard-columns">
            <Section title="О заявке">
              <DetailPairs
                values={{
                  Клиент: row.client_name,
                  Контакт: row.contact_name,
                  Ответственный: row.owner_name,
                  ...(row.source ? { Источник: sourceLabel(row) } : {}),
                  Создана: date(row.created_at, true),
                  'Желаемый срок': date(row.due_at),
                  'Коммерческий этап': row.commercial_stage,
                  'Номер версии': row.version,
                }}
              />
            </Section>
            <Section
              title="Следующее действие"
              action={
                canAddTask && (
                  <Button variant="secondary" onClick={() => setTask(true)}>
                    <Plus size={15} />
                    Задача
                  </Button>
                )
              }
            >
              {row.next_task ? (
                <DetailPairs
                  values={{
                    Задача: (row.next_task as Entity).title,
                    Срок: date((row.next_task as Entity).due_at, true),
                  }}
                />
              ) : (
                <p className="form-body muted">Следующее действие ещё не назначено.</p>
              )}
            </Section>
          </div>
          {!mobile && (
            <Section
              title="Документы и исполнение"
              description="Откройте этап, чтобы перейти к связанным записям."
            >
              <div className="workflow-links">
                {visibleTabs.slice(2, 8).map(([key, title], i) => (
                  <button key={key} onClick={() => selectTab(key)}>
                    <span>{String(i + 1).padStart(2, '0')}</span>
                    <strong>{title}</strong>
                  </button>
                ))}
              </div>
            </Section>
          )}
          {!filesOpen && (
            <FilesPanel
              entityType="request"
              entityId={id}
              archiveName={`Вложения заявки №${String(request.data?.number || '')}`}
            />
          )}
        </>
      )}
      {filesOpen && (
        <Modal title="Вложения заявки" wide onClose={() => setFilesOpen(false)}>
          <FilesPanel
            entityType="request"
            entityId={id}
            archiveName={`Вложения заявки №${String(request.data?.number || '')}`}
          />
        </Modal>
      )}
      {auth.can('ai.use') && chatRequestId === id && (
        <Modal title="ИИ-ассистент · заявка" onClose={() => setChatRequestId(undefined)}>
          <div className="form-body">
            <AssistantChat
              scope="request"
              contextId={id}
              onNavigate={() => setChatRequestId(undefined)}
            />
          </div>
        </Modal>
      )}
      {tab === 'items' && (
        <>
          <details className="mobile-item-tools" open={!mobile || undefined}>
            <summary>Действия с позициями</summary>
            <div className="tab-actions">
              <span className="selection-count">Выбрано позиций: {selectedItemIds.size}</span>
              {canWrite && (
                <>
                  <Button variant="secondary" onClick={() => setAddingItem(true)}>
                    <Plus size={16} /> Добавить позицию
                  </Button>
                  <Button variant="secondary" onClick={() => setImporting(true)}>
                    <Upload size={16} /> Загрузить таблицу
                  </Button>
                  <Button
                    busy={start.busy}
                    disabled={!selectedItemIds.size}
                    onClick={() => {
                      void start
                        .run<{ count: number }>(`/requests/${id}/items/start`, {
                          item_ids: [...selectedItemIds],
                        })
                        .then((result) => {
                          if (result) {
                            setNotice(
                              `В работу передано позиций: ${result.count}. Оплату можно внести отдельно.`,
                            );
                            setSelectedItemIds(new Set());
                            refresh();
                          }
                        })
                        .catch(() => undefined);
                    }}
                  >
                    В работу ({selectedItemIds.size})
                  </Button>
                </>
              )}
              <Button
                disabled={selectedItemIds.size === 0}
                title={selectedItemIds.size ? undefined : 'Сначала выберите позиции заявки'}
                onClick={() => {
                  setRfqItemIds([...selectedItemIds]);
                  selectTab('rfqs');
                }}
              >
                Создать запрос поставщику
              </Button>
              <Button
                variant="secondary"
                disabled={!auth.can('quotes.write')}
                onClick={() => {
                  setMailItemIds([...selectedItemIds]);
                  selectTab('rfqs');
                }}
              >
                Сформировать запрос поставщикам в почту
              </Button>
            </div>
          </details>
          <ErrorBox error={start.error} />
          {notice && (
            <p role="status" className="info-note">
              {notice}
            </p>
          )}
          <Collection
            title="Потребность клиента"
            onChanged={refresh}
            cardsOnMobile
            cardColumns={[
              {
                key: 'description',
                label: 'Номенклатура',
                render: (item) => String(item.nomenclature_name || item.description),
              },
              { key: 'position_number', label: 'Позиция' },
              { key: 'quantity', label: 'Количество' },
              { key: 'unit', label: 'Единица' },
              { key: 'cas', label: 'CAS' },
              { key: 'purity', label: 'Чистота' },
              {
                key: 'packing_name',
                label: 'Фасовка',
                render: (item) => String(item.packing_name || item.packaging || '—'),
              },
            ]}
            endpoint={`/requests/${id}/items`}
            refreshKey={revision}
            pageSize={100}
            selection={{
              selectedIds: selectedItemIds,
              onToggle: (itemId) =>
                setSelectedItemIds((current) => {
                  const next = new Set(current);
                  if (next.has(itemId)) next.delete(itemId);
                  else next.add(itemId);
                  return next;
                }),
              onSelectPage: (ids, checked) =>
                setSelectedItemIds((current) => {
                  const next = new Set(current);
                  ids.forEach((itemId) => (checked ? next.add(itemId) : next.delete(itemId)));
                  return next;
                }),
            }}
            onSelect={(row) => {
              setItem(row);
              setEditingItem(!mobile && canWrite);
            }}
            columns={[
              { key: 'position_number', label: '№' },
              ...(sourceColumns.length
                ? sourceColumns.map((column) => ({
                    key: `source-${column}`,
                    label: column,
                    render: (item: Entity) => {
                      const cols = (item.source_columns || []) as string[];
                      const values = (item.source_values || []) as string[];
                      const index = cols.indexOf(column);
                      return index >= 0 ? values[index] : '';
                    },
                  }))
                : []),
              {
                key: 'description',
                label: 'Номенклатура',
                render: (r) => String(r.nomenclature_name || r.description),
              },
              {
                key: 'packing_name',
                label: 'Фасовка',
                render: (r) => String(r.packing_name || r.packaging || '—'),
              },
              { key: 'quantity', label: 'Количество' },
              { key: 'unit', label: 'Единица' },
              { key: 'cas', label: 'CAS' },
              {
                key: 'stock_snapshot',
                label: 'Наличие на момент заявки',
                render: (item) => <StockSnapshot value={item.stock_snapshot} />,
              },
              { key: 'revision', label: 'Редакция' },
              {
                key: 'work_status',
                label: 'В работе',
                render: (item) => (item.work_status === 'in_progress' ? 'В работе' : 'Запрошено'),
              },
              { key: 'archived', label: 'В архиве' },
            ]}
          />
          {importing && (
            <TableImportDialog
              requestId={id}
              kind="items"
              onClose={() => setImporting(false)}
              onSuccess={refresh}
            />
          )}
        </>
      )}
      {tab === 'rfqs' && (
        <RequestRfqs
          requestId={id}
          requestNumber={String(row.number || '')}
          launchItemIds={rfqItemIds}
          onLaunchConsumed={() => setRfqItemIds([])}
          launchMailItemIds={mailItemIds}
          onLaunchMailConsumed={() => setMailItemIds(undefined)}
        />
      )}
      {tab === 'quotes' && (
        <RequestQuotes
          key={id}
          requestId={id}
          onChanged={refresh}
          onCalculate={(ids) => {
            setQuoteItemIds(ids);
            selectTab('calculations');
          }}
          onPriceReduction={(ids) => {
            setReductionQuoteItemIds(ids);
            selectTab('price-reductions');
          }}
        />
      )}
      {tab === 'price-reductions' && (
        <RequestPriceReductions
          request={row}
          launchQuoteItemIds={reductionQuoteItemIds}
          onLaunchConsumed={() => setReductionQuoteItemIds([])}
          onChanged={refresh}
        />
      )}
      {tab === 'calculations' && (
        <RequestCalculations
          request={row}
          launchQuoteItemIds={quoteItemIds}
          onLaunchConsumed={() => setQuoteItemIds([])}
        />
      )}
      {tab === 'documents' && <RequestDocuments requestId={id} onChanged={refresh} />}
      {tab === 'payments' && <RequestPayments requestId={id} />}
      {tab === 'fulfillment' && <RequestFulfillment requestId={id} />}
      {tab === 'history' && (
        <>
          <Collection
            title="История изменений"
            cardsOnMobile
            refreshKey={historyRevision}
            action={
              canWrite && (
                <Button variant="secondary" onClick={() => setComment(true)}>
                  <Plus size={16} /> Добавить комментарий
                </Button>
              )
            }
            endpoint={`/requests/${id}/history`}
            columns={[
              { key: 'created_at', label: 'Дата', render: (r) => date(r.created_at, true) },
              { key: 'entity_type', label: 'Объект' },
              { key: 'action', label: 'Действие' },
              { key: 'reason', label: 'Основание' },
            ]}
          />
          <Chats entityType="request" entityId={id} />
        </>
      )}
      {comment && canWrite && (
        <RecordForm
          title="Добавить комментарий"
          endpoint={`/requests/${id}/history/comments`}
          fields={[{ name: 'comment', label: 'Комментарий', type: 'textarea', required: true }]}
          onClose={() => setComment(false)}
          onSuccess={() => {
            setComment(false);
            setHistoryRevision((value) => value + 1);
          }}
        />
      )}
      {edit && canWrite && (
        <RecordForm
          title="Изменить заявку"
          endpoint={`/requests/${id}`}
          method="PATCH"
          initial={row}
          extra={{ version: row.version }}
          fields={requestEditFields}
          onClose={() => setEdit(false)}
          onSuccess={() => {
            setEdit(false);
            refresh();
          }}
        />
      )}
      {addingItem && (
        <RequestItemEditor
          requestId={id}
          onClose={() => setAddingItem(false)}
          onSaved={() => {
            setAddingItem(false);
            refresh();
          }}
        />
      )}
      {item && !editingItem && (
        <Modal title={String(item.nomenclature_name || item.description)} onClose={closeItem}>
          <div className="form-body">
            <DetailPairs
              values={{
                Позиция: item.position_number,
                Количество: item.quantity,
                Единица: item.unit,
                CAS: item.cas,
                Фасовка: item.packing_name || item.packaging,
                Артикул: item.article,
                Чистота: item.purity,
                Комментарий: item.comment,
              }}
            />
            {canWrite && (
              <Button variant="secondary" onClick={() => setEditingItem(true)}>
                Открыть полную форму позиции
              </Button>
            )}
          </div>
        </Modal>
      )}
      {item && editingItem && canWrite && (
        <RequestItemEditor
          requestId={id}
          initial={item}
          onClose={closeItem}
          onSaved={() => {
            closeItem();
            refresh();
          }}
        />
      )}
      {task && canAddTask && (
        <RecordForm
          title="Следующее действие"
          endpoint="/tasks"
          fields={taskFields.filter((f) => !['entity_type', 'entity_id'].includes(f.name))}
          extra={{ entity_type: 'request', entity_id: id }}
          onClose={() => setTask(false)}
          onSuccess={() => {
            setTask(false);
            refresh();
          }}
        />
      )}
    </>
  );
}
