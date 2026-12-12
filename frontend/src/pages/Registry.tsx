import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../app/Auth';
import { Collection } from '../components/Collection';
import {
  Badge,
  Button,
  DataTable,
  DetailPairs,
  ErrorBox,
  Loading,
  Modal,
  PageHeading,
  Section,
} from '../components/ui';
import { DocumentFiles } from '../components/DocumentFiles';
import { date, decimal } from '../lib/format';
import { useApi, useCommand } from '../lib/hooks';
import type { Entity, Page } from '../lib/types';
import { WorkflowApprovals } from './WorkflowApprovals';
import { ApprovalDecision } from './Fulfillment';
const names = { documents: 'Документы', payments: 'Оплаты', approvals: 'Согласования' };

/** An approval named by its request and client, with positions, suppliers and waves under it. */
export function ApprovalTitle({ row }: { row: Entity }) {
  return (
    <span className="stacked">
      <strong>{String(row.title || `Решение · ${row.id.slice(0, 8)}`)}</strong>
      {Boolean(row.details) && <small>{String(row.details)}</small>}
    </span>
  );
}

/** Client payments declared in requests and waiting for someone to confirm the receipt. */
export function PaymentConfirmations() {
  const [page, setPage] = useState(1);
  const list = useApi<Page>(`/payments?status=declared&confirmable=true&page=${page}&page_size=25`);
  const operation = useCommand();
  const [selected, setSelected] = useState<Entity>();
  const rows = list.data?.items || [];
  async function confirm() {
    if (!selected) return;
    const result = await operation
      .run(`/payments/${selected.id}/confirm`, { version: selected.version }, 'POST', true)
      .catch(() => undefined);
    if (!result) return;
    setSelected(undefined);
    if (rows.length === 1 && page > 1) setPage(page - 1);
    else list.refresh();
    window.dispatchEvent(new Event('crm:notifications-read'));
  }
  return (
    <Section
      title={`Оплаты на подтверждение${rows.length ? ` (${rows.length})` : ''}`}
      description="Платежи, которые менеджеры заявили в заявках. Подтвердите поступление здесь или в заявке; распределение по счетам — во вкладке «Оплаты» заявки."
    >
      <ErrorBox error={list.error} retry={list.refresh} />
      {list.loading ? (
        <Loading />
      ) : list.error ? null : (
        <DataTable
          cardsOnMobile
          rows={rows}
          onRow={setSelected}
          empty={<p className="muted form-body">Неподтверждённых оплат нет.</p>}
          columns={[
            {
              key: 'request_number',
              label: 'Заявка',
              render: (r) => `№${String(r.request_number)}`,
            },
            { key: 'client_name', label: 'Клиент' },
            { key: 'number', label: 'Платёжный документ' },
            { key: 'payment_date', label: 'Дата', render: (r) => date(r.payment_date) },
            { key: 'amount', label: 'Сумма', render: (r) => `${decimal(r.amount)} ${r.currency}` },
            { key: 'declared_by_name', label: 'Заявил' },
          ]}
        />
      )}
      {(page > 1 || rows.length === 25) && (
        <div className="inline-actions">
          <Button
            variant="secondary"
            disabled={page === 1 || list.loading}
            onClick={() => setPage((value) => value - 1)}
          >
            Назад
          </Button>
          <Button
            variant="secondary"
            disabled={rows.length < 25 || list.loading}
            onClick={() => setPage((value) => value + 1)}
          >
            Дальше
          </Button>
        </div>
      )}
      {selected && (
        <Modal
          title={`Платёж ${String(selected.number)}`}
          onClose={() => {
            if (!operation.busy && !operation.uncertain) setSelected(undefined);
          }}
        >
          <div className="form-body">
            <ErrorBox error={operation.error} />
            <DetailPairs
              values={{
                Заявка: `№${String(selected.request_number)}`,
                Клиент: selected.client_name,
                Сумма: `${decimal(selected.amount)} ${selected.currency}`,
                Дата: date(selected.payment_date),
                Комментарий: selected.comment,
                Заявил: selected.declared_by_name,
              }}
            />
            <div className="inline-actions">
              <Button busy={operation.busy} onClick={() => void confirm()}>
                {operation.uncertain ? 'Повторить подтверждение' : 'Подтвердить поступление'}
              </Button>
              <Link
                className="button secondary"
                to={`/requests/${String(selected.request_id)}?tab=payments`}
              >
                Открыть заявку
              </Link>
            </div>
          </div>
        </Modal>
      )}
    </Section>
  );
}
export function Registry({ kind }: { kind: keyof typeof names }) {
  const auth = useAuth();
  const [selected, setSelected] = useState<Entity>();
  const [decision, setDecision] = useState(false);
  const [revision, setRevision] = useState(0);
  return (
    <>
      <PageHeading title={names[kind]} description="Общий реестр доступных вам заявок." />
      {kind === 'approvals' && auth.can('payments.confirm') && <PaymentConfirmations />}
      {kind === 'approvals' && <WorkflowApprovals />}
      <Collection
        cardsOnMobile
        title={names[kind]}
        endpoint={`/${kind}`}
        refreshKey={revision}
        onSelect={setSelected}
        columns={[
          kind === 'approvals'
            ? {
                // Business remark of 11 November 2026: the request, client, suppliers and waves, not an id.
                key: 'request_number',
                label: 'Согласование',
                render: (r) => <ApprovalTitle row={r} />,
              }
            : {
                key: 'number',
                label: 'Номер',
                render: (r) => String(r.number || r.id.slice(0, 8)),
              },
          { key: 'status', label: 'Состояние', render: (r) => <Badge value={r.status} /> },
          ...(kind === 'approvals'
            ? [
                {
                  key: 'reviewer_name',
                  label: 'Руководитель',
                  render: (r: Entity) => String(r.reviewer_name || '—'),
                },
              ]
            : []),
          ...(kind === 'approvals'
            ? []
            : [
                {
                  key: 'amount',
                  label: 'Сумма',
                  render: (r: Entity) => `${decimal(r.total ?? r.amount)} ${r.currency ?? ''}`,
                },
              ]),
          { key: 'created_at', label: 'Создано', render: (r) => date(r.created_at, true) },
        ]}
      />
      {selected && !decision && (
        <Modal
          title={String(selected.number || selected.title || names[kind])}
          onClose={() => setSelected(undefined)}
        >
          <div className="form-body">
            <DetailPairs
              values={{
                ...(kind === 'approvals'
                  ? {
                      Заявка: selected.request_title
                        ? `№${String(selected.request_number)} · ${String(selected.request_title)}`
                        : `№${String(selected.request_number || '—')}`,
                      Клиент: selected.client_name || '—',
                      Позиции:
                        [
                          String(selected.details || '').split(' · ')[0],
                          ...((selected.position_names as string[]) || []),
                        ]
                          .filter(Boolean)
                          .join('; ') || '—',
                      Поставщики: ((selected.supplier_names as string[]) || []).join(', ') || '—',
                      Артикулы: ((selected.position_articles as string[]) || []).join(', ') || '—',
                      Волны: ((selected.wave_numbers as string[]) || []).join(', ') || '—',
                      Руководитель: selected.reviewer_name || '—',
                    }
                  : {}),
                Состояние: selected.status,
                Создано: date(selected.created_at, true),
                Комментарий: selected.comment || selected.reason,
              }}
            />
            <div className="inline-actions">
              <Link
                className="button primary"
                to={`/requests/${selected.request_id}?tab=${kind === 'approvals' ? 'fulfillment' : kind}`}
              >
                Открыть заявку
              </Link>
              {kind === 'documents' &&
                auth.can('exports.download') &&
                selected.can_download !== false && <DocumentFiles row={selected} />}
              {kind === 'approvals' &&
                selected.status === 'pending' &&
                auth.can('approvals.decide') &&
                selected.can_decide !== false && (
                  <Button onClick={() => setDecision(true)}>Принять решение</Button>
                )}
            </div>
          </div>
        </Modal>
      )}
      {selected && decision && (
        <ApprovalDecision
          row={selected}
          onClose={() => setDecision(false)}
          onSuccess={() => {
            setDecision(false);
            setSelected(undefined);
            setRevision((v) => v + 1);
          }}
        />
      )}
    </>
  );
}
