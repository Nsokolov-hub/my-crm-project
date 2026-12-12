import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../app/Auth';
import { Collection } from '../components/Collection';
import { RecordForm } from '../components/Form';
import { Badge, Button, DataTable, DetailPairs, Modal } from '../components/ui';
import { date, decimal, today } from '../lib/format';
import type { Entity } from '../lib/types';
import { FilesPanel } from './Communication';
import { paymentDecisionFields } from './PaymentCalendar';

export function WorkflowApprovals({ requestId }: { requestId?: string }) {
  const auth = useAuth();
  const [selected, setSelected] = useState<Entity>();
  const [revision, setRevision] = useState(0);
  const [deciding, setDeciding] = useState(false);
  return (
    <>
      <Collection
        cardsOnMobile
        title="Согласования расчётов, задач и платежей"
        endpoint={
          requestId
            ? `/workflow-approvals?request_id=${encodeURIComponent(requestId)}`
            : '/workflow-approvals'
        }
        refreshKey={revision}
        onSelect={setSelected}
        columns={[
          { key: 'title', label: 'Вопрос' },
          { key: 'status', label: 'Состояние', render: (r) => <Badge value={r.status} /> },
          { key: 'created_at', label: 'Передано', render: (r) => date(r.created_at, true) },
        ]}
      />
      {selected && !deciding && (
        <Modal title={String(selected.title)} onClose={() => setSelected(undefined)}>
          <div className="form-body">
            <WorkflowDetails selected={selected} showRequest showFiles />
            {(selected.can_decide ?? auth.can('approvals.decide')) &&
              selected.status === 'pending' && (
                <Button onClick={() => setDeciding(true)}>Принять решение</Button>
              )}
          </div>
        </Modal>
      )}
      {selected && deciding && (
        <RecordForm
          title={`Решение · ${String(selected.title)}`}
          before={<WorkflowDetails selected={selected} />}
          endpoint={`/workflow-approvals/${selected.id}/decision`}
          command
          extra={{ version: selected.version }}
          initial={
            selected.kind === 'calendar'
              ? {
                  id: 'calendar-decision',
                  actual_date: today(),
                  outside_payment_days: (selected.snapshot as Entity)?.outside_payment_days,
                }
              : undefined
          }
          fields={[
            {
              name: 'decision',
              label: 'Решение',
              type: 'select',
              required: true,
              options: [
                {
                  value: 'approved',
                  label: selected.kind === 'calendar' ? 'Согласовать оплату' : 'Согласовать',
                },
                { value: 'rejected', label: 'Отказать' },
              ],
            },
            ...(selected.kind === 'calendar' ? paymentDecisionFields : []),
            { name: 'reason', label: 'Комментарий', type: 'textarea', required: true },
          ]}
          onClose={() => setDeciding(false)}
          onSuccess={() => {
            setSelected(undefined);
            setDeciding(false);
            setRevision((r) => r + 1);
          }}
        />
      )}
    </>
  );
}

function WorkflowDetails({
  selected,
  showRequest,
  showFiles,
}: {
  selected: Entity;
  showRequest?: boolean;
  showFiles?: boolean;
}) {
  const reduction = String(selected.kind || '').startsWith('price_reduction_');
  return (
    <>
      <DetailPairs
        values={{ Тип: selected.kind, Состояние: selected.status, Решение: selected.reason }}
      />
      {showRequest && Boolean(selected.request_id) && (
        <Link
          className="button secondary"
          to={`/requests/${selected.request_id}?tab=${reduction ? 'price-reductions' : 'calculations'}`}
        >
          {reduction ? 'Открыть запрос и заявку' : 'Открыть расчёт и заявку'}
        </Link>
      )}
      {selected.kind === 'calculation' && (
        <DataTable<Entity>
          cardsOnMobile
          rows={(((selected.snapshot as Entity)?.lines || []) as Entity[]).map((line, i) => ({
            ...line,
            id: String(i),
          }))}
          columns={[
            { key: 'description', label: 'Позиция' },
            { key: 'article', label: 'Артикул' },
            {
              key: 'markup_coefficient',
              label: 'Наценка',
              render: (row) =>
                row.markup_coefficient == null
                  ? '—'
                  : `${((Number(row.markup_coefficient) - 1) * 100).toFixed(2)}%`,
            },
          ]}
        />
      )}
      {selected.kind === 'calculation' && (
        <p>
          Для исправления создайте новую версию расчёта в заявке. Согласование применяется к
          выбранной сохранённой версии.
        </p>
      )}
      {reduction && (
        <>
          <DetailPairs
            values={{
              'Клиент ждёт до': date((selected.snapshot as Entity)?.client_due_date),
              Комментарий: (selected.snapshot as Entity)?.comment,
            }}
          />
          <DataTable<Entity>
            cardsOnMobile
            rows={(((selected.snapshot as Entity)?.items || []) as Entity[]).map((item) => ({
              ...item,
              id: String(item.quote_item_id),
            }))}
            columns={[
              { key: 'nomenclature_name', label: 'Номенклатура' },
              { key: 'supplier_name', label: 'Поставщик' },
              { key: 'article', label: 'Артикул' },
              {
                key: 'unit_price',
                label: 'Текущий закуп',
                render: (item) => `${decimal(item.unit_price)} ${String(item.currency_code || '')}`,
              },
              {
                key: 'target_sale_price',
                label: 'Желаемая продажа, ₽',
                render: (item) => decimal(item.target_sale_price),
              },
              {
                key: 'required_purchase_rub',
                label: 'Нужный закуп, ₽',
                render: (item) => decimal(item.required_purchase_rub),
              },
            ]}
          />
        </>
      )}
      {selected.kind === 'calendar' && (
        <DetailPairs
          values={{
            Сумма: `${decimal((selected.snapshot as Entity)?.amount)} ${String((selected.snapshot as Entity)?.currency || '')}`,
            Назначение: (selected.snapshot as Entity)?.purpose,
            'Плановая дата': date((selected.snapshot as Entity)?.planned_date),
          }}
        />
      )}
      {showFiles && selected.kind === 'calendar' && (
        <FilesPanel entityType="calendar_entry" entityId={String(selected.entity_id)} />
      )}
      {selected.kind === 'task' && (
        <DetailPairs
          values={{
            Задача: (selected.snapshot as Entity)?.title,
            Срок: date((selected.snapshot as Entity)?.due_at, true),
            Результат: (selected.snapshot as Entity)?.result,
          }}
        />
      )}
    </>
  );
}
