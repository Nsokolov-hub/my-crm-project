import { Plus } from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '../app/Auth';
import { Collection } from '../components/Collection';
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
  TextLink,
} from '../components/ui';
import { api } from '../lib/api';
import { date, decimal, nowLocal, metric } from '../lib/format';
import { useApi, useCommand } from '../lib/hooks';
import type { Entity, Field, Page } from '../lib/types';
import { useMobileViewport } from '../lib/useMobileViewport';
import { waveKindLabel, waveKindOptions, waveWeekInitial, waveWeekLabel } from '../lib/waves';
import { WaveBoard } from './WaveBoard';
import { WaveExpensesTab, type WaveExpensesTabData } from './WaveExpensesTab';
import { WaveHistory, WaveHistoryTab } from './WaveHistory';
import { WavePositions } from './WavePositions';
import { WavesTable } from './WavesTable';
import { WorkflowApprovals } from './WorkflowApprovals';

const VIEW_KEY = 'waves:view';
type WaveView = 'board' | 'table' | 'positions';
function savedView(): WaveView {
  try {
    const saved = localStorage.getItem(VIEW_KEY);
    return saved === 'table' || saved === 'positions' ? saved : 'board';
  } catch {
    return 'board';
  }
}
export function RequestFulfillment({ requestId }: { requestId: string }) {
  const auth = useAuth();
  const [approval, setApproval] = useState<Entity>();
  const [deciding, setDeciding] = useState(false);
  const [execution, setExecution] = useState<Entity>();
  const [revision, setRevision] = useState(0);
  const [executionAction, setExecutionAction] = useState<'allocate' | 'revise' | 'cancel'>();
  function executionDone() {
    setExecution(undefined);
    setExecutionAction(undefined);
    setRevision((v) => v + 1);
  }
  return (
    <>
      <Collection
        cardsOnMobile
        title="Позиции исполнения"
        description="Принятое, распределённое, отправленное и доставленное количество учитываются раздельно."
        endpoint={`/requests/${requestId}/executions`}
        refreshKey={revision}
        onSelect={setExecution}
        columns={[
          {
            key: 'item_id',
            label: 'Позиция',
            render: (r) =>
              String(r.description || (r.snapshot as Entity)?.description || r.item_id),
          },
          { key: 'quantity', label: 'Принято', render: (r) => `${decimal(r.quantity)} ${r.unit}` },
          { key: 'allocated', label: 'В волнах', render: (r) => decimal(r.allocated) },
          { key: 'shipped', label: 'Отправлено', render: (r) => decimal(r.shipped) },
          { key: 'delivered', label: 'Доставлено', render: (r) => decimal(r.delivered) },
          {
            key: 'financing_deficit',
            label: 'Финансирование',
            render: (r) => (
              <Badge
                value={r.financing_deficit ? 'Дефицит' : 'Без дефицита'}
                tone={r.financing_deficit ? 'red' : 'green'}
              />
            ),
          },
        ]}
      />
      <Collection
        cardsOnMobile
        title="Согласование запуска"
        endpoint={`/requests/${requestId}/approvals`}
        fields={[
          {
            name: 'execution_ids',
            label: 'Позиции исполнения',
            required: true,
            type: 'multiselect',
            source: `/requests/${requestId}/executions`,
            wide: true,
          },
          {
            name: 'reviewer_id',
            label: 'Руководитель',
            required: true,
            type: 'select',
            // Business remark of 31 October 2026: only those who may decide, not every employee.
            source: '/users?permission=approvals.decide',
          },
        ]}
        command
        canCreate={auth.can('approvals.submit')}
        createLabel="Передать на согласование"
        refreshKey={revision}
        onSelect={setApproval}
        columns={[
          {
            // Business remark of 11 November 2026: positions, suppliers and waves instead of an id.
            key: 'id',
            label: 'Согласование',
            render: (r) => (
              <span className="stacked">
                <strong>{String(r.details || `Решение · ${r.id.slice(0, 8)}`)}</strong>
                {Array.isArray(r.position_names) && r.position_names.length > 0 && (
                  <small>{(r.position_names as string[]).join('; ')}</small>
                )}
              </span>
            ),
          },
          { key: 'status', label: 'Состояние', render: (r) => <Badge value={r.status} /> },
          { key: 'created_at', label: 'Передано', render: (r) => date(r.created_at, true) },
          {
            key: 'reviewer_id',
            label: 'Руководитель',
            render: (r) => String(r.reviewer_name || '—'),
          },
          { key: 'reason', label: 'Комментарий' },
        ]}
      />
      {approval && !deciding && (
        <Modal title="Согласование исполнения" onClose={() => setApproval(undefined)}>
          <div className="form-body">
            <DetailPairs
              values={{
                Позиции:
                  (approval.position_names as string[] | undefined)?.join('; ') || approval.details,
                Артикулы: (approval.position_articles as string[] | undefined)?.join(', '),
                Состояние: approval.status,
                Руководитель: approval.reviewer_name,
                Комментарий: approval.reason,
              }}
            />
            {approval.status === 'pending' &&
              auth.can('approvals.decide') &&
              approval.can_decide !== false && (
                <Button onClick={() => setDeciding(true)}>Принять решение</Button>
              )}
          </div>
        </Modal>
      )}
      {approval && deciding && (
        <ApprovalDecision
          row={approval}
          onClose={() => setDeciding(false)}
          onSuccess={() => {
            setDeciding(false);
            setApproval(undefined);
            setRevision((v) => v + 1);
          }}
        />
      )}
      {execution && !executionAction && (
        <Modal title="Позиция исполнения" onClose={() => setExecution(undefined)}>
          <div className="form-body">
            <DetailPairs
              values={{
                Принято: `${decimal(execution.quantity)} ${execution.unit}`,
                'В волнах': decimal(execution.allocated),
                Отправлено: decimal(execution.shipped),
                Доставлено: decimal(execution.delivered),
                'Версия состава': execution.revision,
                'Дефицит финансирования': execution.financing_deficit,
              }}
            />
            <div className="inline-actions">
              <Button onClick={() => setExecutionAction('allocate')}>Добавить в волну</Button>
              {auth.can('documents.write') && (
                <>
                  <Button variant="secondary" onClick={() => setExecutionAction('revise')}>
                    Изменить количество
                  </Button>
                  <Button variant="secondary" onClick={() => setExecutionAction('cancel')}>
                    Отменить принятую позицию
                  </Button>
                </>
              )}
            </div>
          </div>
        </Modal>
      )}
      {execution && executionAction === 'allocate' && (
        <WaveAssignment
          requestId={requestId}
          execution={execution}
          onClose={() => setExecutionAction(undefined)}
          onSuccess={executionDone}
        />
      )}
      {execution && executionAction === 'revise' && (
        <RecordForm
          title="Исправить принятое количество"
          endpoint={`/executions/${execution.id}/revise`}
          command
          extra={{ version: execution.version }}
          fields={[
            {
              name: 'quantity',
              label: `Новое количество (${execution.unit})`,
              type: 'decimal',
              required: true,
              value: execution.quantity,
            },
            { name: 'reason', label: 'Причина', type: 'textarea', required: true, minLength: 3 },
          ]}
          note="Ранее принятая версия сохранится. Для оплаченного счёта сначала снимите распределение оплаты, затем аннулируйте счёт."
          onClose={() => setExecutionAction(undefined)}
          onSuccess={executionDone}
        />
      )}
      {execution && executionAction === 'cancel' && (
        <RecordForm
          title="Отменить принятую позицию"
          endpoint={`/executions/${execution.id}/cancel`}
          command
          extra={{ version: execution.version }}
          fields={[
            { name: 'reason', label: 'Причина', type: 'textarea', required: true, minLength: 3 },
          ]}
          note="Операция оставит запись в истории. Активные счета и распределения по волнам нужно исправить до отмены позиции."
          onClose={() => setExecutionAction(undefined)}
          onSuccess={executionDone}
        />
      )}
      <WorkflowApprovals requestId={requestId} />
    </>
  );
}
function WaveAssignment({
  requestId,
  execution,
  onClose,
  onSuccess,
}: {
  requestId: string;
  execution: Entity;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [wave, setWave] = useState('');
  const [waveQuery, setWaveQuery] = useState('');
  const [next, setNext] = useState(false);
  const waves = useApi<Page>('/waves?open=true');
  const allOpenWaves = waves.data?.items || [];
  const needle = waveQuery.trim().toLocaleLowerCase('ru');
  const filteredWaves = needle
    ? allOpenWaves.filter(
        (w) =>
          w.id === wave ||
          [w.number, w.supplier_name, w.route].some((val) =>
            String(val || '')
              .toLocaleLowerCase('ru')
              .includes(needle),
          ),
      )
    : allOpenWaves;
  return !next ? (
    <Modal title="Выбрать волну" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setNext(true);
        }}
      >
        <div className="form-body">
          {allOpenWaves.length > 6 && (
            <label className="field">
              Быстрый поиск волны
              <input
                placeholder="Поставщик, номер волны или маршрут…"
                value={waveQuery}
                onChange={(e) => setWaveQuery(e.target.value)}
              />
            </label>
          )}
          <label className="field">
            Открытая волна
            <select required value={wave} onChange={(e) => setWave(e.target.value)}>
              <option value="">Выберите волну</option>
              {filteredWaves.map((w) => (
                <option key={w.id} value={w.id}>
                  {waveKindLabel(w)} · {String(w.supplier_name ? `${w.supplier_name} · ` : '')}
                  {String(w.number)} · {String(w.route)} · {waveWeekLabel(w, 'departure')}
                </option>
              ))}
            </select>
            <small>
              Позиция, добавленная в плановую волну, попадёт в её открытую рабочую волну.
            </small>
          </label>
        </div>
        <div className="modal-footer">
          <Button variant="secondary" type="button" onClick={onClose}>
            Отмена
          </Button>
          <Button type="submit">Далее</Button>
        </div>
      </form>
    </Modal>
  ) : (
    <RecordForm
      title="Распределить количество в волну"
      endpoint={`/waves/${wave}/allocations`}
      fields={[
        {
          name: 'approval_id',
          label: 'Действующее согласование',
          required: true,
          type: 'select',
          source: `/requests/${requestId}/approvals`,
        },
        { name: 'quantity', label: 'Количество', type: 'decimal', required: true },
      ]}
      extra={{ execution_id: execution.id }}
      command
      onClose={() => setNext(false)}
      onSuccess={onSuccess}
    />
  );
}
export function ApprovalDecision({
  row,
  onClose,
  onSuccess,
}: {
  row: Entity;
  onClose: () => void;
  onSuccess: () => void;
}) {
  // Business remark of 28 October 2026: the leader names the wave the approved orders go to.
  const waves = useApi<{
    items: (Entity & { label: string; supplier_id?: string | null })[];
    wave_id: string | null;
    required: boolean;
    lines?: { execution_id: string; supplier_id: string | null; label: string }[];
    positions?: ApprovalPosition[];
    expenses?: ApprovalExpense[] | null;
  }>(`/approvals/${row.id}/waves`);
  const choice = waves.data;
  if (!choice || waves.error) {
    return (
      <Modal title="Согласование исполнения" onClose={onClose}>
        <div className="form-body">
          {waves.error ? <ErrorBox error={waves.error} retry={waves.refresh} /> : <Loading />}
        </div>
      </Modal>
    );
  }
  const lines = choice?.required ? choice.lines || [] : [];
  const positions = choice?.positions || [];
  const byExecution = Object.fromEntries(
    positions.map((position) => [position.execution_id, position]),
  );
  // Business remark of 5 November 2026 (Тимур): each position may go to its own wave — two positions with the
  // big supply later, one with the nearest.
  const lineFields: Field[] =
    lines.length > 1
      ? lines.map((line) => ({
          name: `line_wave:${line.execution_id}`,
          label: line.label,
          type: 'select' as const,
          value: '',
          help: positionFacts(byExecution[line.execution_id]),
          options: [
            { value: '', label: 'Как выбрано выше' },
            ...choice!.items
              .filter((wave) => !line.supplier_id || wave.supplier_id === line.supplier_id)
              .map((wave) => ({ value: wave.id, label: wave.label })),
          ],
          wide: true,
        }))
      : [];
  const waveField: Field[] = choice?.required
    ? [
        {
          name: 'wave_id',
          label: lines.length > 1 ? 'Волна поставки для всех позиций' : 'Волна поставки',
          type: 'select',
          value: choice.wave_id || '',
          options: [
            ...(lines.length > 1 ? [{ value: '', label: 'Выберите волну' }] : []),
            ...choice.items.map((wave) => ({ value: wave.id, label: wave.label })),
          ],
          help: choice.items.length
            ? 'Обязательно при согласовании. Открытая рабочая волна поставщика — заказ добавится в неё; «Новая рабочая волна» — копия плановой волны с этим заказом, плановая остаётся для других расчётов.' +
              (lines.length > 1
                ? ' Ниже у каждой позиции можно выбрать свою волну: например, две — с большой поставкой позже, одну — с ближайшей.'
                : '')
            : 'У поставщика нет открытой волны: заведите плановую волну в «Волнах поставок».',
          wide: true,
        },
        ...lineFields,
      ]
    : [];
  const lineChoices = (values: Record<string, unknown>) =>
    Object.fromEntries(
      lines
        .map((line) => [line.execution_id, String(values[`line_wave:${line.execution_id}`] || '')])
        .filter(([, wave]) => wave),
    );
  return (
    <RecordForm
      title={`Решение по составу исполнения${row.title ? ` · ${String(row.title)}` : ''}`}
      endpoint={`/approvals/${row.id}/decision`}
      extra={{ version: row.version }}
      command
      fields={[
        {
          name: 'decision',
          label: 'Решение',
          type: 'select',
          required: true,
          options: [
            { value: 'approved', label: 'Согласовать и передать в закупки' },
            { value: 'returned', label: 'Вернуть на доработку' },
            { value: 'rejected', label: 'Отклонить' },
          ],
        },
        ...waveField,
        {
          name: 'reason',
          label: 'Комментарий к решению',
          type: 'textarea',
          help: 'Обязательно при возврате и отклонении.',
        },
      ]}
      transform={(values) => {
        const approved = values.decision === 'approved';
        const rest = Object.fromEntries(
          Object.entries(values).filter(([key]) => !key.startsWith('line_wave:')),
        );
        return {
          ...rest,
          wave_id: approved && values.wave_id ? values.wave_id : null,
          line_waves: approved ? lineChoices(values) : {},
        };
      }}
      validate={(values): Record<string, string> => {
        if (values.decision !== 'approved' && String(values.reason || '').trim().length < 3)
          return { reason: 'Укажите причину возврата или отказа, минимум 3 символа' };
        if (!choice.required || values.decision !== 'approved' || values.wave_id) return {};
        const chosen = lineChoices(values);
        const missing = lines.filter((line) => !chosen[line.execution_id]);
        return lines.length > 1 && !missing.length
          ? {}
          : {
              wave_id:
                lines.length > 1
                  ? 'Укажите волну для всех позиций или для каждой позиции ниже'
                  : 'Укажите волну, в которую уходят заказы',
            };
      }}
      note="Согласование передаёт подтверждённые позиции в закупки, в указанную волну. Заявка переходит в эту волну: следующие расчёты делят её расходы с её заказами. Оплата может поступить позже по условиям заказа."
      wide
      before={<ApprovalPositions positions={positions} />}
      after={choice?.expenses ? <ApprovalExpenses expenses={choice.expenses} /> : null}
      onClose={onClose}
      onSuccess={onSuccess}
    />
  );
}

type ApprovalPosition = {
  execution_id: string;
  description: string;
  article?: string | null;
  quantity: string;
  unit: string;
  supplier_name: string | null;
  delivery_days: number | null;
  profitability_percent: string | null;
  terms?: string | null;
  amount?: string | null;
  currency?: string | null;
};
type ApprovalExpense = {
  name: string;
  method: string | null;
  currency: string | null;
  amount: string | null;
  share: string;
};

const days = (value: number | null | undefined) => (value == null ? '—' : `${value} дн.`);

/** Подсказка у выбора волны позиции: поставщик и срок его квоты */
function positionFacts(position: ApprovalPosition | undefined): string | undefined {
  if (!position) return undefined;
  return [
    position.supplier_name,
    position.delivery_days != null && `срок по квоте ${days(position.delivery_days)}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * Business remark of 13 November 2026: in the decision window each position shows its supplier, the delivery term of
 * its quote and its profitability (the column is there only for those who may see profit).
 */
function ApprovalPositions({ positions }: { positions: ApprovalPosition[] }) {
  if (!positions.length) return null;
  const profit = positions.some((position) => position.profitability_percent != null);
  const amount = positions.some((position) => position.amount != null);
  const terms = Array.from(new Set(positions.map((position) => position.terms).filter(Boolean)));
  return (
    <div className="approval-positions">
      <h3>Позиции на согласовании</h3>
      {terms.length > 0 && (
        <DetailPairs values={{ 'Условия поставки и оплаты': terms.join('; ') }} />
      )}
      <DataTable<ApprovalPosition & { id: string }>
        cardsOnMobile
        rows={positions.map((position) => ({ ...position, id: position.execution_id }))}
        columns={[
          {
            key: 'description',
            label: 'Позиция',
            render: (position) =>
              `${position.description} — ${decimal(position.quantity)} ${position.unit}`,
          },
          { key: 'article', label: 'Артикул', render: (position) => position.article || '—' },
          {
            key: 'supplier_name',
            label: 'Поставщик',
            render: (position) => position.supplier_name || '—',
          },
          {
            key: 'delivery_days',
            label: 'Срок по квоте',
            render: (position) => days(position.delivery_days),
          },
          ...(amount
            ? [
                {
                  key: 'amount',
                  label: 'Сумма',
                  render: (position: ApprovalPosition) =>
                    position.amount == null
                      ? '—'
                      : `${decimal(position.amount)} ${position.currency || ''}`,
                },
              ]
            : []),
          ...(profit
            ? [
                {
                  key: 'profitability_percent',
                  label: 'Рентабельность',
                  render: (position: ApprovalPosition) =>
                    position.profitability_percent == null
                      ? '—'
                      : `${metric(position.profitability_percent)} %`,
                },
              ]
            : []),
        ]}
      />
    </div>
  );
}

const DISTRIBUTION: Record<string, string> = {
  BY_QUANTITY: 'по количеству',
  BY_PURCHASE_VALUE: 'по закупочной стоимости',
  EQUALLY_BY_POSITION: 'поровну по строкам',
  BY_WEIGHT: 'по весу',
  MANUAL: 'вручную',
};

/** Business remark of 13 November 2026: the expenses the calculation laid on these positions, with the total. */
function ApprovalExpenses({ expenses }: { expenses: ApprovalExpense[] }) {
  if (!expenses.length) return null;
  const total = expenses.reduce((sum, row) => sum + Number(row.share || 0), 0);
  return (
    <div className="approval-expenses">
      <h3>Расходы, заложенные в расчёт</h3>
      <DataTable<ApprovalExpense & { id: string }>
        cardsOnMobile
        rows={expenses.map((row, index) => ({ ...row, id: String(index) }))}
        columns={[
          { key: 'name', label: 'Расход' },
          { key: 'share', label: 'На эти позиции, ₽', render: (row) => decimal(row.share) },
          { key: 'amount', label: 'Всего по расходу, ₽', render: (row) => decimal(row.amount) },
          {
            key: 'method',
            label: 'Как делится',
            render: (row) => DISTRIBUTION[String(row.method)] || row.method || '—',
          },
        ]}
      />
      <p className="approval-expenses-total">
        Итого на позиции согласования: <strong>{metric(total)} ₽</strong>
      </p>
    </div>
  );
}
const waveFields: Field[] = [
  {
    name: 'kind',
    label: 'Вид волны',
    type: 'select',
    required: true,
    value: 'plan',
    options: waveKindOptions,
    help: 'Плановая — одна на поставщика: плановый объём для расчётов, сроки можно ставить далёкие. Рабочие волны с реальными заказами создаются сами при подтверждении заказа.',
  },
  {
    name: 'number',
    label: 'Номер волны',
    help: 'Оставьте пустым для номера «Поставщик 1», «Поставщик 2»…',
  },
  {
    name: 'supplier_id',
    label: 'Поставщик',
    type: 'select',
    source: '/counterparties?kind=supplier',
    required: true,
  },
  { name: 'route', label: 'Маршрут', required: true },
  { name: 'origin_country', label: 'Страна отправления', required: true },
  { name: 'owner_id', label: 'Ответственный', type: 'select', source: '/users', required: true },
  {
    name: 'close_week',
    label: 'Неделя закрытия',
    type: 'week',
    yearField: 'close_year',
    required: true,
    help: 'Номер недели ISO от 1 до 53 — введите или выберите в календаре.',
  },
  {
    name: 'close_year',
    label: 'Год закрытия',
    type: 'number',
    required: true,
    value: new Date().getFullYear(),
  },
  {
    name: 'departure_week',
    label: 'Неделя отправки',
    type: 'week',
    yearField: 'departure_year',
    required: true,
  },
  {
    name: 'departure_year',
    label: 'Год отправки',
    type: 'number',
    required: true,
    value: new Date().getFullYear(),
  },
  {
    name: 'arrival_week',
    label: 'Неделя прибытия',
    type: 'week',
    yearField: 'arrival_year',
    required: true,
  },
  {
    name: 'arrival_year',
    label: 'Год прибытия',
    type: 'number',
    required: true,
    value: new Date().getFullYear(),
  },
];
/**
 * Business remark of 22 October 2026: when the first order of a plan goes to work, the other requests of the
 * plan are gathered into its working wave, so their calculations share its costs with its orders.
 */
function PlanRequests({ wave, onMoved }: { wave: Entity; onMoved: (wave: Entity) => void }) {
  const requests = useApi<Page>(`/waves/${String(wave.id)}/plan-requests`);
  const command = useCommand();
  const [chosen, setChosen] = useState<string[]>([]);
  const rows = requests.data?.items || [];
  if (!requests.loading && !rows.length && !requests.error) return null;
  async function move() {
    const numbers = rows
      .filter((row) => chosen.includes(String(row.id)))
      .map((row) => `№${String(row.number)}`)
      .join(', ');
    if (
      !window.confirm(
        `Перенести заявки ${numbers} в рабочую волну ${String(wave.number)}? ` +
          'Их следующие расчёты будут делить общие расходы с заказами этой волны и остатком плана.',
      )
    )
      return;
    try {
      const result = await command.run<{ moved: string[]; wave: Entity }>(
        `/waves/${String(wave.id)}/take-plan-requests`,
        { version: wave.version, request_ids: chosen },
        'POST',
        true,
      );
      if (result) {
        setChosen([]);
        requests.refresh();
        onMoved(result.wave);
      }
    } catch {
      /* ErrorBox shows the failure. */
    }
  }
  return (
    <>
      <h3>Заявки плановой волны</h3>
      <p className="muted">
        Заявки плана {String(wave.plan_number || '')}, ещё не собранные в рабочую волну. Перенесите
        их сюда, чтобы расчёты делили общие расходы с заказами этой волны (и с остатком плана, пока
        волна комплектуется). Уже сохранённые расчёты не меняются — скопируйте их в новый расчёт.
      </p>
      <ErrorBox error={command.error || requests.error} />
      <DataTable<Entity>
        rows={rows}
        columns={[
          {
            key: 'chosen',
            label: 'Перенести',
            sortable: false,
            render: (row) => (
              <input
                type="checkbox"
                aria-label={`Перенести заявку №${String(row.number)}`}
                checked={chosen.includes(String(row.id))}
                onChange={(event) =>
                  setChosen((current) =>
                    event.target.checked
                      ? [...current, String(row.id)]
                      : current.filter((id) => id !== String(row.id)),
                  )
                }
              />
            ),
          },
          { key: 'number', label: 'Заявка', render: (row) => `№${String(row.number)}` },
          { key: 'client_name', label: 'Клиент' },
          {
            key: 'commercial_stage',
            label: 'Этап',
            render: (row) => <Badge value={row.commercial_stage} />,
          },
          {
            key: 'calculation_number',
            label: 'Последний расчёт',
            render: (row) => String(row.calculation_number || '—'),
          },
          { key: 'proposals', label: 'КП', render: (row) => String(row.proposals || 0) },
          {
            key: 'orders',
            label: 'Заказов в этой волне',
            render: (row) => String(row.orders || 0),
          },
          { key: 'owner_name', label: 'Ответственный' },
        ]}
      />
      <div className="inline-actions">
        <Button
          type="button"
          disabled={!chosen.length}
          busy={command.busy}
          onClick={() => void move()}
        >
          Перенести в эту рабочую волну{chosen.length ? ` (${chosen.length})` : ''}
        </Button>
      </div>
    </>
  );
}

const NEW_WAVE = 'plan:';
/**
 * Business remark of 3 November 2026: a position of a working wave goes to another working wave of the same
 * supplier, or to a new one copied from the supplier's plan, as the leader does when confirming an order.
 */
function TransferAllocation({
  allocation,
  wave,
  onClose,
  onSuccess,
}: {
  allocation: Entity;
  wave: Entity;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const waves = useApi<Page>('/waves?open=true');
  if (waves.loading && !waves.data) return null;
  if (waves.error)
    return (
      <Modal title="Перенести количество" onClose={onClose}>
        <div className="form-body">
          <ErrorBox error={waves.error} retry={waves.refresh} />
        </div>
      </Modal>
    );
  const same = (waves.data?.items || []).filter(
    (row) => row.id !== wave.id && (!wave.supplier_id || row.supplier_id === wave.supplier_id),
  );
  // The wave's own plan first, then a newer plan of the supplier if the old one went to the archive.
  const plans = same
    .filter((row) => row.kind === 'plan')
    .sort((a, b) => Number(b.id === wave.plan_id) - Number(a.id === wave.plan_id));
  const working = same.filter((row) => row.kind !== 'plan');
  return (
    <RecordForm
      title="Перенести количество"
      endpoint={`/allocations/${String(allocation.id)}/transfer`}
      extra={{ version: allocation.version }}
      initial={{
        quantity: plainNumber(allocation.quantity),
        target_wave_id: plans.length ? NEW_WAVE + String(plans[0].id) : '',
      }}
      command
      fields={[
        {
          name: 'target_wave_id',
          label: 'Куда перенести',
          required: true,
          type: 'select',
          options: [
            ...plans.map((row) => ({
              value: NEW_WAVE + String(row.id),
              label: `Новая рабочая волна из плановой «${String(row.number)}»`,
            })),
            ...working.map((row) => ({
              value: String(row.id),
              label: `${String(row.number)} · ${String(row.supplier_name || 'Поставщик не указан')}`,
            })),
          ],
        },
        { name: 'quantity', label: 'Количество', type: 'decimal', required: true },
        {
          name: 'reason',
          label: 'Причина переноса',
          type: 'textarea',
          required: true,
          minLength: 3,
        },
      ]}
      transform={(values) =>
        String(values.target_wave_id).startsWith(NEW_WAVE)
          ? {
              ...values,
              target_wave_id: null,
              new_wave: true,
              plan_id: String(values.target_wave_id).slice(NEW_WAVE.length),
            }
          : { ...values, new_wave: false }
      }
      note={`Позиция: ${String(allocation.position || 'без названия')}, заявка №${String(
        allocation.request_number || '—',
      )}. Перенести можно в другую открытую рабочую волну этого же поставщика или в новую: она создаётся копией плановой волны — со сроками, маршрутом и бюджетом. Если в старой волне у заявки не останется позиций, заявка и её следующие расчёты перейдут в новую волну. Отправленное количество перенести нельзя, история распределения сохраняется.`}
      onClose={onClose}
      onSuccess={onSuccess}
    />
  );
}
function plainNumber(value: unknown): string {
  const raw = String(value ?? '');
  return raw.includes('.') ? raw.replace(/\.?0+$/, '') : raw;
}

function WaveFinancialSummary({ summary }: { summary: Entity }) {
  const rows = ((summary.allocations || []) as Entity[]).map((row, index) => ({
    ...row,
    id: String(row.id || index),
  }));
  return (
    <section className="calculation-section">
      <h3>Текущие расходы волны</h3>
      {Boolean(summary.actual) && (
        <>
          <h4>Фактическая рентабельность принятого состава</h4>
          <p>
            {String((summary.actual as Entity).basis || (summary.actual as Entity).message || '')}
          </p>
          <DetailPairs
            values={{
              'Продажа с НДС, ₽': decimal((summary.actual as Entity).sales),
              'Себестоимость, ₽': decimal((summary.actual as Entity).cost),
              'Валовая прибыль, ₽': decimal((summary.actual as Entity).profit),
              'Рентабельность, %': metric((summary.actual as Entity).profitability_percent),
              'Доходность затрат, %': metric((summary.actual as Entity).cost_profitability_percent),
              'Предоплата по заказам, ₽': decimal((summary.actual as Entity).prepayment_total),
              'Отсрочка по заказам, ₽': decimal((summary.actual as Entity).deferred_total),
              ...(Number((summary.actual as Entity).planned_quantity || 0) > 0 && {
                'Плановый остаток в расходах, шт.': decimal(
                  (summary.actual as Entity).planned_quantity,
                ),
                'Если отправить только принятые, %': metric(
                  (summary.actual as Entity).accepted_only_profitability_percent,
                ),
              }),
            }}
          />
        </>
      )}

      {summary.status === 'unconfigured' && (
        <p className="info-note">
          Для предварительных расходов нужен опубликованный профиль расчёта с тарифами волны.
        </p>
      )}
      {summary.status === 'partial' && (
        <p className="info-note">
          Для части ранее принятых позиций нет сохранённой базы. Доступные расходы распределены по
          известному количеству.
        </p>
      )}
      {Boolean(summary.provisional) && (
        <p className="info-note">
          Волна пока пустая. Минимальные расходы предварительные и пересчитаются при добавлении
          товаров.
        </p>
      )}
      {Boolean(summary.error) && (
        <p className="field-error" role="alert">
          {String(summary.error)}
        </p>
      )}
      <DetailPairs
        values={{
          'Реальные позиции, шт.': decimal(summary.real_quantity || 0),
          'Прогнозный остаток, шт.': decimal(summary.forecast_quantity || 0),
          'База распределения, шт.': decimal(summary.total_quantity),
          'Таможенная стоимость, ₽': decimal(summary.customs_value),
          'Таможенный сбор, ₽': decimal(summary.customs_fee),
          'Сбор 1 — обычные товары, ₽': decimal(summary.customs_fee_1),
          'Сбор 2 — колонки, ₽': decimal(summary.customs_fee_2),
          'Ввозной НДС, ₽': decimal(summary.import_vat),
          'Общие расходы, ₽': decimal(summary.expenses_total),
        }}
      />
      {rows.length > 0 && (
        <DataTable<Entity>
          rows={rows}
          columns={[
            {
              key: 'request_number',
              label: 'Состав',
              render: (row) => (row.forecast ? 'Прогноз' : String(row.request_number || '—')),
            },
            { key: 'description', label: 'Товар' },
            { key: 'quantity', label: 'Количество', render: (row) => decimal(row.quantity) },
            {
              key: 'customs_fee',
              label: 'Таможенный сбор, ₽',
              render: (row) => decimal(row.customs_fee),
            },
            {
              key: 'import_vat',
              label: 'Ввозной НДС, ₽',
              render: (row) => decimal(row.import_vat),
            },
            {
              key: 'expenses_total',
              label: 'Расходы, ₽',
              render: (row) => decimal(row.expenses_total),
            },
          ]}
        />
      )}
    </section>
  );
}
export function Waves() {
  const auth = useAuth();
  const [archive, setArchive] = useState(false);
  const mobile = useMobileViewport();
  const [desktopView, setDesktopView] = useState<WaveView>(savedView);
  const [mobileView, setMobileView] = useState<WaveView>('board');
  const view = mobile ? mobileView : desktopView;
  const canCreate = auth.can('waves.write');
  const [creating, setCreating] = useState(false);
  const [forecast, setForecast] = useState<Entity>();
  const [addingForecast, setAddingForecast] = useState(false);
  // Business remark of 22 October 2026: planned volume can be taken off the wave.
  const [removingForecast, setRemovingForecast] = useState<Entity>();
  const [showRemoved, setShowRemoved] = useState(false);
  const [selected, setSelected] = useState<Entity>();
  const [waveTab, setWaveTab] = useState<'overview' | 'expenses'>('overview');
  const [history, setHistory] = useState(false);
  const [editing, setEditing] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [allocation, setAllocation] = useState<Entity>();
  const [allocationAction, setAllocationAction] = useState<'event' | 'transfer'>();
  const [openError, setOpenError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  function done() {
    setSelected(undefined);
    setWaveTab('overview');
    setForecast(undefined);
    setAddingForecast(false);
    setEditing(false);
    setArchiving(false);
    setCompleting(false);
    setAllocation(undefined);
    setAllocationAction(undefined);
    setRevision((v) => v + 1);
  }
  function openWave(id: string, initialTab: 'overview' | 'expenses' = 'overview') {
    setOpenError(undefined);
    setWaveTab(initialTab);
    api<Entity>(`/waves/${id}`).then(setSelected, setOpenError);
  }
  function chooseView(next: WaveView) {
    if (mobile) {
      setMobileView(next);
      return;
    }
    setDesktopView(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      /* the choice is only a convenience */
    }
  }
  const plan = selected?.kind === 'plan';
  const writable = auth.can('waves.write') && !selected?.archived;
  // A wave in work keeps its state until its orders move on or a leader moves it.
  const leader = auth.can('approvals.decide');
  const orderLines = (selected?.order_lines || {}) as Record<string, number>;
  const orderLineLabels: [string, string][] = [
    ['waiting', 'ожидаем'],
    ['delivery', 'в пути'],
    ['arrived_ru', 'прибыло в РФ'],
    ['delivered', 'доставлено клиенту'],
    ['cancelled', 'отменено'],
  ];
  const allForecasts = (selected?.forecasts || []) as Entity[];
  const removedForecasts = allForecasts.filter((row) => !row.active).length;
  const forecasts = showRemoved ? allForecasts : allForecasts.filter((row) => row.active);
  const working = (selected?.working_waves || []) as Entity[];
  return (
    <>
      <PageHeading
        title="Волны поставок"
        description={
          mobile
            ? undefined
            : 'Плановая волна поставщика задаёт плановый объём для расчётов, подтверждённые заказы собираются в её рабочих волнах. Ненужные волны убирайте в архив.'
        }
      />
      <div className="tabs wave-view-tabs" role="group" aria-label="Представление волн">
        <button
          type="button"
          aria-pressed={!archive && view === 'board'}
          className={!archive && view === 'board' ? 'active' : ''}
          onClick={() => {
            setArchive(false);
            chooseView('board');
          }}
        >
          {mobile ? 'Список' : 'Доска'}
        </button>
        {!mobile && (
          <button
            type="button"
            aria-pressed={!archive && view === 'table'}
            className={!archive && view === 'table' ? 'active' : ''}
            onClick={() => {
              setArchive(false);
              chooseView('table');
            }}
          >
            Таблица
          </button>
        )}
        <button
          type="button"
          aria-pressed={!archive && view === 'positions'}
          className={!archive && view === 'positions' ? 'active' : ''}
          onClick={() => {
            setArchive(false);
            chooseView('positions');
          }}
        >
          Позиции
        </button>
        <button
          type="button"
          aria-pressed={archive}
          className={archive ? 'active' : ''}
          onClick={() => setArchive(true)}
        >
          Архив
        </button>
      </div>
      {!archive && view === 'board' && (
        <>
          {canCreate && (
            <div className="inline-actions">
              <Button onClick={() => setCreating(true)}>Новая волна</Button>
            </div>
          )}
          <WaveBoard refreshKey={revision} onOpen={openWave} canCreate={canCreate} />
        </>
      )}
      {!archive && view === 'positions' && <WavePositions onOpenWave={openWave} />}
      {(archive || view === 'table') && (
        <WavesTable
          archive={archive}
          refreshKey={revision}
          onOpen={(row) => {
            setWaveTab('overview');
            setSelected(row);
          }}
          action={
            !archive && canCreate ? (
              <Button onClick={() => setCreating(true)}>
                <Plus size={16} /> Новая волна
              </Button>
            ) : undefined
          }
        />
      )}
      {creating && (
        <RecordForm
          title="Новая волна"
          endpoint="/waves"
          fields={waveFields}
          command
          onClose={() => setCreating(false)}
          onSuccess={() => {
            setCreating(false);
            setRevision((v) => v + 1);
          }}
        />
      )}
      <ErrorBox error={openError} />
      {selected &&
        !editing &&
        !archiving &&
        !completing &&
        !allocationAction &&
        !addingForecast && (
          <Modal
            title={`Волна ${selected.number}`}
            wide
            className="wave-modal"
            onClose={() => {
              setHistory(false);
              setWaveTab('overview');
              setSelected(undefined);
            }}
          >
            <WaveHistoryTab onOpen={() => setHistory(true)} expanded={history} />
            {history && (
              <WaveHistory
                waveId={String(selected.id)}
                number={String(selected.number)}
                onClose={() => setHistory(false)}
              />
            )}
            <div className="form-body">
              {Boolean(selected.archived) && (
                <p className="info-note">
                  Волна в архиве: её не предлагают в заявках и расчётах, изменить её нельзя. Верните
                  её из архива, если она снова нужна.
                </p>
              )}
              {((auth.can('finance.purchase.read') && auth.can('finance.calculations.read')) ||
                Boolean(selected.expenses_tab)) && (
                <div className="tabs wave-modal-tabs" role="tablist" aria-label="Вкладки волны">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={waveTab === 'overview'}
                    className={waveTab === 'overview' ? 'active' : ''}
                    onClick={() => setWaveTab('overview')}
                  >
                    Обзор волны
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={waveTab === 'expenses'}
                    className={waveTab === 'expenses' ? 'active' : ''}
                    onClick={() => setWaveTab('expenses')}
                  >
                    Расходы
                  </button>
                </div>
              )}
              {waveTab === 'expenses' ? (
                <WaveExpensesTab
                  data={selected.expenses_tab as WaveExpensesTabData | undefined}
                  onOpenWave={(id) => openWave(id, 'expenses')}
                />
              ) : (
                <>
                  <DetailPairs
                    values={{
                      Вид: waveKindLabel(selected),
                      ...(selected.plan_number ? { 'Плановая волна': selected.plan_number } : {}),
                      Поставщик: selected.supplier_name,
                      Маршрут: selected.route,
                      Статус: selected.status,
                      'Приём до': waveWeekLabel(selected, 'close'),
                      Отправка: waveWeekLabel(selected, 'departure'),
                      Прибытие: waveWeekLabel(selected, 'arrival'),
                      'Заказы поставщику': Object.keys(orderLines).length
                        ? orderLineLabels
                            .filter(([key]) => orderLines[key])
                            .map(([key, label]) => `${label}: ${orderLines[key]}`)
                            .join(' · ')
                        : 'Пока нет',
                    }}
                  />
                  <div className="inline-actions">
                    {writable && (
                      <Button variant="secondary" onClick={() => setEditing(true)}>
                        {plan || !leader
                          ? 'Изменить название и сроки'
                          : 'Изменить название, сроки и состояние'}
                      </Button>
                    )}
                    {writable && leader && selected.status !== 'cancelled' && (
                      <Button onClick={() => setCompleting(true)}>Поставка выполнена</Button>
                    )}
                    {writable &&
                      plan &&
                      auth.can('finance.purchase.read') &&
                      ['planned', 'assembling'].includes(String(selected.status)) && (
                        <Button
                          variant="secondary"
                          onClick={() => {
                            setForecast(undefined);
                            setAddingForecast(true);
                          }}
                        >
                          Добавить плановый объём
                        </Button>
                      )}
                    {auth.can('waves.write') && (
                      <Button variant="secondary" onClick={() => setArchiving(true)}>
                        {selected.archived ? 'Вернуть из архива' : 'В архив'}
                      </Button>
                    )}
                  </div>
                  {plan && (
                    <>
                      <h3>Рабочие волны</h3>
                      <p className="muted">
                        Подтверждённые заказы по заявкам с этой плановой волной попадают в её
                        открытую рабочую волну. Если открытой нет, при подтверждении заказа
                        создаётся новая — копия плановой со сроками, маршрутом и бюджетом, но без
                        планового объёма.
                      </p>
                      {working.length ? (
                        <DataTable<Entity>
                          rows={working}
                          onRow={(row) => openWave(row.id)}
                          columns={[
                            { key: 'number', label: 'Волна' },
                            {
                              key: 'status',
                              label: 'Состояние',
                              render: (r) => <Badge value={r.status} />,
                            },
                            {
                              key: 'archived',
                              label: 'Архив',
                              render: (r) => (r.archived ? 'В архиве' : '—'),
                            },
                          ]}
                        />
                      ) : (
                        <p className="muted">
                          Пока нет: появится при первом подтверждённом заказе.
                        </p>
                      )}
                    </>
                  )}
                  {(plan || allForecasts.length > 0) && (
                    <>
                      <h3>Плановые позиции</h3>
                      <p className="muted">
                        {plan
                          ? 'Ожидаемый объём поставки по группам. Расчёты по плановой волне делят на него общие расходы. «План» — остаток после заказов, уже собранных в открытой рабочей волне.'
                          : 'Прогноз остался со времени, когда плановый объём вели в самой волне. Рабочая волна учитывает только реальные заказы: отключите прогноз.'}
                      </p>
                      <DataTable<Entity>
                        rows={forecasts}
                        onRow={
                          writable && auth.can('finance.purchase.read')
                            ? (row) => {
                                setForecast(row);
                                setAddingForecast(true);
                              }
                            : undefined
                        }
                        columns={[
                          { key: 'product_group_name', label: 'Товарная группа' },
                          {
                            key: 'remaining_quantity',
                            label: 'План, шт.',
                            render: (row) =>
                              decimal(
                                row.remaining_quantity === undefined
                                  ? row.target_quantity
                                  : row.remaining_quantity,
                              ),
                          },
                          {
                            key: 'target_quantity',
                            label: 'Первоначальный план, шт.',
                            render: (row) => decimal(row.target_quantity),
                          },
                          {
                            key: 'filled_quantity',
                            label: plan ? 'В рабочей волне, шт.' : 'В закупках, шт.',
                            render: (row) =>
                              decimal(row.filled_quantity === undefined ? 0 : row.filled_quantity),
                          },
                          {
                            key: 'unit_price_rub',
                            label: 'Ожидаемая цена за шт., ₽',
                            render: (row) => metric(row.unit_price_rub),
                          },
                          {
                            key: 'weight_per_unit',
                            label: 'Вес за шт., кг',
                            render: (row) => decimal(row.weight_per_unit),
                          },
                          {
                            key: 'active',
                            label: 'Прогноз',
                            render: (row) => (row.active ? 'Включён' : 'Убран'),
                          },
                          ...(writable && auth.can('finance.purchase.read')
                            ? [
                                {
                                  key: 'remove',
                                  label: 'Действия',
                                  sortable: false,
                                  render: (row: Entity) =>
                                    row.active ? (
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          setRemovingForecast(row);
                                        }}
                                      >
                                        Убрать
                                      </Button>
                                    ) : null,
                                },
                              ]
                            : []),
                        ]}
                      />
                      {removedForecasts > 0 && (
                        <label className="calculation-internal-toggle">
                          <input
                            type="checkbox"
                            checked={showRemoved}
                            onChange={(event) => setShowRemoved(event.target.checked)}
                          />{' '}
                          Показать убранные ({removedForecasts})
                        </label>
                      )}
                    </>
                  )}
                  {!plan && Boolean(selected.plan_id) && writable && (
                    <PlanRequests
                      wave={selected}
                      onMoved={(wave) => {
                        setSelected(wave);
                        setRevision((value) => value + 1);
                      }}
                    />
                  )}
                  {Boolean(selected.financial_summary) && (
                    <WaveFinancialSummary summary={selected.financial_summary as Entity} />
                  )}
                  {!plan && (
                    <>
                      <h3>Распределённые позиции</h3>
                      <DataTable
                        className="wave-allocations"
                        rows={(selected.allocations || []) as Entity[]}
                        onRow={(row) => {
                          setAllocation(row);
                          setAllocationAction('event');
                        }}
                        columns={[
                          {
                            // Business remark of 31 October 2026: the position, not its id.
                            key: 'position',
                            label: 'Позиция',
                            render: (r) => (
                              <span className="stacked">
                                <strong>{String(r.position || 'Позиция без названия')}</strong>
                                <small>
                                  {[
                                    r.article ? `Арт. ${String(r.article)}` : '',
                                    r.packaging ? `Фасовка: ${String(r.packaging)}` : '',
                                    r.manufacturer ? String(r.manufacturer) : '',
                                  ]
                                    .filter(Boolean)
                                    .join(' · ') || '—'}
                                </small>
                              </span>
                            ),
                          },
                          {
                            key: 'client_name',
                            label: 'Клиент',
                            render: (r) => String(r.client_name || '—'),
                          },
                          {
                            key: 'request_number',
                            label: 'Заявка',
                            render: (r) =>
                              r.request_id ? (
                                <TextLink to={`/requests/${String(r.request_id)}`}>
                                  №{String(r.request_number || '')}
                                </TextLink>
                              ) : (
                                '—'
                              ),
                          },
                          {
                            key: 'quantity',
                            label: 'Количество',
                            render: (r) => decimal(r.quantity),
                          },
                          ...(auth.can('finance.purchase.read') &&
                          auth.can('finance.calculations.read')
                            ? [
                                {
                                  key: 'purchase_unit_price',
                                  label: 'Закупочная цена, ₽/шт.',
                                  render: (r: Entity) => decimal(r.purchase_unit_price),
                                },
                                {
                                  key: 'sale_unit_price',
                                  label: 'Цена реализации, ₽/шт.',
                                  render: (r: Entity) => decimal(r.sale_unit_price),
                                },
                                ...(auth.can('finance.profit.read')
                                  ? [
                                      {
                                        key: 'profitability_percent',
                                        label: 'Рентабельность, %',
                                        render: (r: Entity) => metric(r.profitability_percent),
                                      },
                                    ]
                                  : []),
                              ]
                            : []),
                          {
                            key: 'shipped',
                            label: 'Отправлено',
                            render: (r) => decimal(r.shipped),
                          },
                          {
                            key: 'delivered',
                            label: 'Доставлено',
                            render: (r) => decimal(r.delivered),
                          },
                          {
                            key: 'actions',
                            label: 'Действие',
                            render: (r) => (
                              <Button
                                variant="ghost"
                                onClick={() => {
                                  setAllocation(r);
                                  setAllocationAction('transfer');
                                }}
                              >
                                Перенести
                              </Button>
                            ),
                          },
                        ]}
                      />
                    </>
                  )}
                </>
              )}
            </div>
          </Modal>
        )}
      {selected && completing && (
        <RecordForm
          title={`Поставка выполнена: ${String(selected.number)}`}
          endpoint={`/waves/${selected.id}/complete`}
          command
          extra={{ version: selected.version }}
          submitLabel="Поставка выполнена"
          fields={[
            {
              name: 'reason',
              label: 'Комментарий',
              type: 'textarea',
              required: true,
              minLength: 3,
              value: 'Поставка выполнена',
            },
          ]}
          note={
            plan
              ? 'Плановая волна и все её рабочие волны будут отмечены выполненными и убраны в архив. Для следующей поставки заведите новую плановую волну.'
              : 'Волна будет отмечена выполненной и убрана в архив. Волна завершается и сама, когда все её заказы доставлены клиентам.'
          }
          onClose={() => setCompleting(false)}
          onSuccess={done}
        />
      )}
      {selected && archiving && (
        <RecordForm
          title={selected.archived ? 'Вернуть волну из архива' : 'Убрать волну в архив'}
          endpoint={`/waves/${selected.id}/archive`}
          command
          extra={{ version: selected.version, archived: !selected.archived }}
          fields={[
            { name: 'reason', label: 'Причина', type: 'textarea', required: true, minLength: 3 },
          ]}
          note={
            selected.archived
              ? 'Волна снова появится в списке и в выборе волны в заявках.'
              : 'Волна пропадёт из списка и из выбора волны в заявках, история сохранится. Заявкам, где она назначена, перед следующим расчётом или подтверждением заказа нужно выбрать другую волну. Рабочую волну с заказами в работе сначала завершите или отмените.'
          }
          onClose={() => setArchiving(false)}
          onSuccess={done}
        />
      )}
      {selected && removingForecast && (
        <RecordForm
          title="Убрать плановый объём"
          endpoint={`/waves/${selected.id}/forecasts/${String(removingForecast.id)}/remove`}
          method="POST"
          command
          extra={{ version: selected.version }}
          fields={[
            {
              name: 'reason',
              label: 'Причина',
              type: 'textarea',
              required: true,
              minLength: 3,
            },
          ]}
          note={`Группа «${String(removingForecast.product_group_name)}», ${decimal(removingForecast.target_quantity)} шт. Расчёты по волне перестанут делить на этот объём общие расходы. Строка останется в истории как убранная.`}
          onClose={() => setRemovingForecast(undefined)}
          onSuccess={(row) => {
            // The wave card stays open with the volume taken off.
            setRemovingForecast(undefined);
            setSelected(row);
            setRevision((value) => value + 1);
          }}
        />
      )}
      {selected && addingForecast && (
        <RecordForm
          title={forecast ? 'Изменить плановый объём' : 'Добавить плановый объём'}
          endpoint={`/waves/${selected.id}/forecasts`}
          method="PUT"
          command
          initial={forecast || { active: true, weight_per_unit: '0' }}
          extra={{ version: selected.version }}
          fields={[
            {
              name: 'product_group_id',
              label: 'Товарная группа',
              type: 'select',
              source: '/product-groups',
              required: true,
            },
            {
              name: 'target_quantity',
              label: 'Ожидаемый общий объём, шт.',
              type: 'number',
              required: true,
            },
            {
              name: 'unit_price_rub',
              label: 'Ожидаемая закупочная цена за штуку, ₽',
              type: 'decimal',
              required: true,
            },
            {
              name: 'weight_per_unit',
              label: 'Вес одной штуки, кг',
              type: 'decimal',
              help: 'Необходим при распределении расходов по весу.',
            },
            { name: 'active', label: 'Учитывать прогноз в расчётах', type: 'checkbox' },
            {
              name: 'reason',
              label: 'Комментарий',
              type: 'textarea',
              required: true,
              minLength: 3,
            },
          ]}
          note={
            plan
              ? 'Плановый объём — ожидаемый объём группы в одной поставке. Расчёты по плановой волне делят на него общие расходы.'
              : 'В рабочей волне прогноз можно только отключить.'
          }
          onClose={() => setAddingForecast(false)}
          onSuccess={done}
        />
      )}
      {selected && editing && (
        <RecordForm
          title="Изменить волну"
          endpoint={`/waves/${selected.id}`}
          method="PATCH"
          command
          initial={{ ...selected, ...waveWeekInitial(selected) }}
          extra={{ version: selected.version }}
          fields={[
            // Business remark of 5 November 2026: the name of a wave can be changed.
            { name: 'number', label: 'Название волны', required: true },
            ...(plan || !leader
              ? []
              : [
                  {
                    name: 'status',
                    label: 'Состояние',
                    type: 'select' as const,
                    options: [
                      { value: 'planned', label: 'Планируется' },
                      { value: 'assembling', label: 'Комплектуется' },
                      { value: 'closed', label: 'Закрыта для добавления' },
                      { value: 'shipped', label: 'Отправлена' },
                      { value: 'arrived', label: 'Прибыла' },
                      { value: 'completed', label: 'Завершена' },
                      { value: 'cancelled', label: 'Отменена' },
                    ],
                  },
                ]),
            ...waveFields.filter((f) => f.name.endsWith('_week') || f.name.endsWith('_year')),
            {
              name: 'reason',
              label: 'Причина изменения',
              type: 'textarea',
              required: true,
              minLength: 3,
            },
          ]}
          note={
            plan
              ? 'У плановой волны нет этапов поставки: они ведутся в рабочих волнах.'
              : leader
                ? undefined
                : 'Состояние волны меняет руководитель. Когда все заказы волны доставлены клиентам, она завершается сама.'
          }
          onClose={() => setEditing(false)}
          onSuccess={(row) => {
            // Business remark of 11 November 2026: the card stays open with the new name and dates.
            setEditing(false);
            setSelected(row);
            setRevision((value) => value + 1);
          }}
        />
      )}{' '}
      {allocation && allocationAction === 'event' && (
        <RecordForm
          title="Зафиксировать событие исполнения"
          endpoint={`/allocations/${allocation.id}/events`}
          command
          fields={[
            {
              name: 'kind',
              label: 'Событие',
              required: true,
              type: 'select',
              options: [
                { value: 'ordered', label: 'Заказ подтверждён' },
                { value: 'ready', label: 'Готовность' },
                { value: 'shipped', label: 'Отправлено' },
                { value: 'arrived', label: 'Прибыло' },
                { value: 'delivered', label: 'Передано клиенту' },
                { value: 'claim_opened', label: 'Открыта претензия' },
                { value: 'claim_resolved', label: 'Претензия закрыта' },
                { value: 'correction', label: 'Корректировка' },
              ],
            },
            { name: 'quantity', label: 'Фактическое количество', type: 'decimal', required: true },
            {
              name: 'occurred_at',
              label: 'Дата события',
              type: 'datetime-local',
              required: true,
              value: nowLocal(),
            },
            {
              name: 'reason',
              label: 'Основание / комментарий',
              required: true,
              type: 'textarea',
              minLength: 3,
            },
            { name: 'evidence_file_id', label: 'Подтверждающий файл (ID)' },
            { name: 'correction_of', label: 'ID корректируемого события' },
          ]}
          onClose={() => setAllocationAction(undefined)}
          onSuccess={done}
        />
      )}{' '}
      {allocation && allocationAction === 'transfer' && selected && (
        <TransferAllocation
          allocation={allocation}
          wave={selected}
          onClose={() => setAllocationAction(undefined)}
          onSuccess={done}
        />
      )}
    </>
  );
}
