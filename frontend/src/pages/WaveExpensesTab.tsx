import { ArrowUpRight } from 'lucide-react';
import { Badge, Button, DataTable, Empty, TextLink } from '../components/ui';
import { date, decimal, metric } from '../lib/format';
import type { Entity } from '../lib/types';

export type WaveExpenseProposalRow = Entity & {
  proposal_id: string;
  proposal_number: string;
  request_id: string;
  request_number: string;
  client_name: string | null;
  calculation_number: string | null;
  calculated_at: string | null;
  quantity: string;
  covered_amount: string;
  covered_rub: string;
  currency: string;
  fill_percent: string;
  is_target_source: boolean;
};

export type WaveExpenseItem = {
  name: string;
  stage: string;
  calculation_type: string;
  method: string;
  currency: string;
  target_amount: string;
  target_rub: string;
  covered_amount: string;
  covered_rub: string;
  remaining_amount: string;
  remaining_rub: string;
  overcovered_amount: string;
  fill_percent: string;
  filled: boolean;
  source_calculation_id: string;
  source_calculation_number: string | null;
  source_request_id: string;
  source_request_number: string | null;
  source_calculated_at: string | null;
  proposals: WaveExpenseProposalRow[];
};

export type WaveExpensesTabData = {
  kind: 'plan' | 'work';
  status: 'current' | 'empty' | 'restricted' | 'plan';
  wave_id: string;
  wave_number: string;
  calculations_count?: number;
  proposals_count?: number;
  items: WaveExpenseItem[];
  proposals: Entity[];
  totals_rub: {
    target_rub: string;
    covered_rub: string;
    remaining_rub: string;
    fill_percent: string;
    filled: boolean;
  } | null;
  working_waves?: WaveExpensesTabData[];
};

function currencyLabel(currency: string): string {
  return currency === 'RUB' ? '₽' : currency;
}

export function formatExpenseAmount(value: string | null | undefined, currency = 'RUB'): string {
  if (value === null || value === undefined || value === '') return '—';
  return `${decimal(value)} ${currencyLabel(currency)}`;
}

function progressWidth(percentValue: string): string {
  const num = Number(percentValue);
  if (!Number.isFinite(num) || num <= 0) return '0%';
  return `${Math.min(100, Math.max(0, num))}%`;
}

function ExpenseProgressBar({
  percentValue,
  filled,
  label,
}: {
  percentValue: string;
  filled: boolean;
  label: string;
}) {
  const num = Number(percentValue) || 0;
  return (
    <div
      className={`wave-expense-progress ${filled ? 'filled' : ''}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(Math.min(100, Math.max(0, num)) * 100) / 100}
    >
      <div className="wave-expense-progress-fill" style={{ width: progressWidth(percentValue) }} />
    </div>
  );
}

export function WaveExpensesTab({
  data,
  onOpenWave,
}: {
  data: WaveExpensesTabData | null | undefined;
  onOpenWave?: (waveId: string) => void;
}) {
  if (!data) {
    return (
      <p className="info-note">
        Нет доступа к данным о закупках и расчётах для просмотра расходов волны.
      </p>
    );
  }

  if (data.kind === 'plan') {
    const children = data.working_waves || [];
    return (
      <section className="wave-expenses-section" aria-label="Расходы волны">
        <p className="muted">
          Согласованные расчёты и принятые КП ведутся в рабочих волнах этого плана. Выберите рабочую
          волну, чтобы увидеть заложенные расходы и процент их заполнения.
        </p>
        {!children.length ? (
          <Empty
            compact
            title="Открытых рабочих волн пока нет"
            description="Расходы появятся, когда первый расчёт по этой плановой волне будет согласован и приведён в работу."
          />
        ) : (
          <div className="wave-expenses-list">
            {children.map((child) => (
              <article key={child.wave_id} className="wave-expense-card">
                <header className="wave-expense-card-header">
                  <div>
                    <h4>{child.wave_number}</h4>
                    <small className="muted">
                      {child.status === 'current' && child.totals_rub
                        ? `Заложено: ${formatExpenseAmount(child.totals_rub.target_rub)} · Закрыто: ${formatExpenseAmount(child.totals_rub.covered_rub)} (${metric(child.totals_rub.fill_percent)} %)`
                        : child.status === 'restricted'
                          ? 'Есть заявки без финансового доступа'
                          : 'Согласованных расчётов пока нет'}
                    </small>
                  </div>
                  {onOpenWave && (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => onOpenWave(child.wave_id)}
                    >
                      Открыть расходы <ArrowUpRight size={15} />
                    </Button>
                  )}
                </header>
                {child.totals_rub && (
                  <ExpenseProgressBar
                    percentValue={child.totals_rub.fill_percent}
                    filled={child.totals_rub.filled}
                    label={`Заполнение расходов волны ${child.wave_number}`}
                  />
                )}
              </article>
            ))}
          </div>
        )}
      </section>
    );
  }

  if (data.status === 'restricted') {
    return (
      <section className="wave-expenses-section" aria-label="Расходы волны">
        <p className="info-note">
          Суммы расходов скрыты: в волне есть заявки, к которым у вас нет финансового доступа.
        </p>
      </section>
    );
  }

  if (data.status === 'empty' || !data.items.length) {
    return (
      <section className="wave-expenses-section" aria-label="Расходы волны">
        <Empty
          compact
          title="Согласованных расчётов в работе пока нет"
          description="Заложенные расходы на логистику и другие статьи волны появятся здесь, когда расчёт по КП будет согласован и передан в работу."
        />
      </section>
    );
  }

  const totals = data.totals_rub;

  return (
    <section className="wave-expenses-section" aria-label="Расходы волны">
      <p className="muted">
        Отображаются общие расходы из согласованных и переданных в работу расчётов. Если в следующем
        расчёте волны сумма расхода изменена, прежняя сумма не складывается с новой — указывается
        актуальная сумма последнего расчёта и процент её заполнения принятыми КП.
      </p>

      {totals && (
        <div className="wave-expenses-overview">
          <div className="wave-expenses-overview-top">
            <div>
              <strong>Общее заполнение расходов волны</strong>
              <small className="muted">
                Согласовано КП в работе: {data.proposals_count || 0} · расчётов:{' '}
                {data.calculations_count || 0}
              </small>
            </div>
            <span className="wave-expense-percent">{metric(totals.fill_percent)} %</span>
          </div>
          <ExpenseProgressBar
            percentValue={totals.fill_percent}
            filled={totals.filled}
            label="Общее заполнение расходов волны"
          />
          <dl className="wave-expense-figures">
            <div>
              <dt>Всего заложено (в ₽)</dt>
              <dd>{formatExpenseAmount(totals.target_rub, 'RUB')}</dd>
            </div>
            <div>
              <dt>Оплачивают КП в работе</dt>
              <dd>{formatExpenseAmount(totals.covered_rub, 'RUB')}</dd>
            </div>
            <div>
              <dt>Осталось добрать</dt>
              <dd className={Number(totals.remaining_rub) > 0 ? 'remaining' : 'covered'}>
                {Number(totals.remaining_rub) > 0
                  ? formatExpenseAmount(totals.remaining_rub, 'RUB')
                  : 'Полностью закрыто'}
              </dd>
            </div>
          </dl>
        </div>
      )}

      <div className="wave-expenses-list">
        {data.items.map((item) => {
          const foreign = item.currency !== 'RUB';
          const remaining = Number(item.remaining_amount) > 0;
          const over = Number(item.overcovered_amount) > 0;
          const rows = item.proposals.map((row) => ({ ...row, id: row.proposal_id }));
          return (
            <article
              key={item.name}
              className={`wave-expense-card ${item.stage === 'INTERNATIONAL_LOGISTICS' ? 'logistics' : ''}`}
            >
              <header className="wave-expense-card-header">
                <div className="wave-expense-card-title">
                  <h4>{item.name}</h4>
                  <Badge
                    value={
                      item.filled
                        ? 'Закрыто полностью'
                        : `Нужно добрать ${formatExpenseAmount(item.remaining_amount, item.currency)}`
                    }
                    tone={item.filled ? 'green' : 'amber'}
                  />
                </div>
                <span className="wave-expense-percent">{metric(item.fill_percent)} %</span>
              </header>

              <ExpenseProgressBar
                percentValue={item.fill_percent}
                filled={item.filled}
                label={`Заполнение расхода «${item.name}»`}
              />

              <dl className="wave-expense-figures">
                <div>
                  <dt>Заложено (актуальный расчёт)</dt>
                  <dd>
                    {formatExpenseAmount(item.target_amount, item.currency)}
                    {foreign && <small>≈ {formatExpenseAmount(item.target_rub, 'RUB')}</small>}
                    {(item.source_calculation_number || item.source_request_number) && (
                      <small>
                        норма из расчёта{' '}
                        {item.source_calculation_number || `заявки №${item.source_request_number}`}
                        {item.source_calculated_at ? ` от ${date(item.source_calculated_at)}` : ''}
                      </small>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Оплачивают КП в работе</dt>
                  <dd>
                    {formatExpenseAmount(item.covered_amount, item.currency)}
                    {foreign && <small>≈ {formatExpenseAmount(item.covered_rub, 'RUB')}</small>}
                  </dd>
                </div>
                <div>
                  <dt>{over ? 'Сверх заложенного' : 'Осталось нагнать'}</dt>
                  <dd className={remaining ? 'remaining' : 'covered'}>
                    {remaining
                      ? formatExpenseAmount(item.remaining_amount, item.currency)
                      : over
                        ? `+${formatExpenseAmount(item.overcovered_amount, item.currency)}`
                        : `0 ${currencyLabel(item.currency)}`}
                    {foreign && remaining && (
                      <small>≈ {formatExpenseAmount(item.remaining_rub, 'RUB')}</small>
                    )}
                  </dd>
                </div>
              </dl>

              {rows.length > 0 && (
                <DataTable<WaveExpenseProposalRow>
                  cardsOnMobile
                  className="wave-expense-proposals"
                  rows={rows}
                  columns={[
                    {
                      key: 'proposal_number',
                      label: 'КП',
                      render: (row) => <strong>{row.proposal_number}</strong>,
                    },
                    {
                      key: 'request_number',
                      label: 'Заявка',
                      render: (row) => (
                        <TextLink to={`/requests/${row.request_id}`}>
                          №{row.request_number}
                        </TextLink>
                      ),
                    },
                    {
                      key: 'client_name',
                      label: 'Клиент',
                      render: (row) => row.client_name || '—',
                    },
                    {
                      key: 'calculation_number',
                      label: 'Расчёт',
                      render: (row) => (
                        <span className="inline-actions compact">
                          <span>{row.calculation_number || '—'}</span>
                          {row.is_target_source && data.calculations_count! > 1 && (
                            <Badge value="Актуальная сумма" tone="purple" />
                          )}
                        </span>
                      ),
                    },
                    {
                      key: 'quantity',
                      label: 'Штук',
                      render: (row) => decimal(row.quantity),
                    },
                    {
                      key: 'covered_amount',
                      label: `Оплачивает (${currencyLabel(item.currency)})`,
                      render: (row) => formatExpenseAmount(row.covered_amount, item.currency),
                    },
                    {
                      key: 'fill_percent',
                      label: 'Доля заполнения',
                      render: (row) => `${metric(row.fill_percent)} %`,
                    },
                  ]}
                />
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
