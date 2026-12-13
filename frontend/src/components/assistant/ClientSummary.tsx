import { Link } from 'react-router-dom';
import { Badge, DataTable, Empty, ErrorBox, Loading } from '../ui';
import { date, decimal } from '../../lib/format';
import { useApi } from '../../lib/hooks';
import './assistant.scss';

type PaymentTerms = {
  document_id: string;
  document_number: string;
  prepayment_percent: string | null;
  deferred_percent: string | null;
  deferred_days: number | null;
  deferred_start_event: string | null;
};

type RequestHistory = {
  id: string;
  number: string;
  title: string;
  stage: string;
  created_at: string;
  payment_terms: PaymentTerms[];
  invoice_statuses: {
    id: string;
    number: string;
    status: string;
    currency: string;
    paid: string;
    remaining: string;
  }[];
};

type ClientHistory = {
  requests: RequestHistory[];
  recurring_items: {
    name: string;
    article: string | null;
    cas: string | null;
    requests_count: number;
  }[];
  payments: { currency: string; confirmed_amount: string; count: number }[];
  history_limited: boolean;
  financial_details_available?: boolean;
};

const deferredEvents: Record<string, string> = {
  shipment: 'с отгрузки',
  delivery: 'с поставки',
  invoice: 'с выставления счёта',
};

function termsDescription(terms: PaymentTerms) {
  const parts: string[] = [];
  if (terms.prepayment_percent != null)
    parts.push(`предоплата ${decimal(terms.prepayment_percent)}%`);
  if (terms.deferred_percent && Number(terms.deferred_percent) > 0) {
    const event = terms.deferred_start_event && deferredEvents[terms.deferred_start_event];
    parts.push(
      [
        `отсрочка ${decimal(terms.deferred_percent)}%`,
        terms.deferred_days == null ? '' : `на ${terms.deferred_days} дн.`,
        event,
      ]
        .filter(Boolean)
        .join(' '),
    );
  }
  return parts.join(', ') || 'условия не указаны';
}

export function ClientSummary({
  clientId,
  onNavigate,
}: {
  clientId: string;
  onNavigate: () => void;
}) {
  const { data, error, loading, refresh } = useApi<ClientHistory>(
    `/ai/clients/${encodeURIComponent(clientId)}/summary`,
  );

  return (
    <section className="assistant-panel assistant-client-panel" aria-label="Сводка по клиенту">
      <h3>Сводка по клиенту</h3>
      {loading && <Loading />}
      <ErrorBox error={error} retry={refresh} />
      {data && !error && (
        <>
          {data.history_limited && <p className="muted">Показаны последние доступные заявки.</p>}
          {data.financial_details_available === false && data.requests.length > 0 && (
            <p className="muted">Условия и суммы оплат показываются по назначенным правам CRM.</p>
          )}
          {data.recurring_items.length > 0 && (
            <section>
              <h4>Повторяющиеся позиции</h4>
              <DataTable
                rows={data.recurring_items.map((row, index) => ({ ...row, id: String(index) }))}
                columns={[
                  { key: 'name', label: 'Наименование' },
                  { key: 'article', label: 'Артикул' },
                  { key: 'cas', label: 'CAS' },
                  { key: 'requests_count', label: 'Заявок' },
                ]}
                cardsOnMobile
              />
            </section>
          )}
          {data.payments.length > 0 && (
            <section>
              <h4>Подтверждённые оплаты по этим заявкам</h4>
              <ul className="assistant-records">
                {data.payments.map((payment) => (
                  <li key={payment.currency}>
                    <strong>
                      {decimal(payment.confirmed_amount)} {payment.currency}
                    </strong>
                    <span className="muted">{`Платежей ${payment.count}`}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <section>
            <h4>Заявки и условия оплаты</h4>
            {data.requests.length ? (
              <ul className="assistant-records">
                {data.requests.map((request) => (
                  <li key={request.id}>
                    <div className="inline-actions">
                      <Link to={`/requests/${request.id}`} onClick={onNavigate}>
                        {request.number} · {request.title}
                      </Link>
                      <Badge value={request.stage} />
                      <time dateTime={request.created_at}>{date(request.created_at)}</time>
                    </div>
                    {request.payment_terms.map((terms) => (
                      <span key={terms.document_id}>
                        {terms.document_number} · {termsDescription(terms)}
                      </span>
                    ))}
                    {request.invoice_statuses.map((invoice) => (
                      <div className="inline-actions" key={invoice.id}>
                        <span>Счёт {invoice.number}</span>
                        <Badge
                          value={invoice.status === 'partial' ? 'partially_paid' : invoice.status}
                        />
                        <span>
                          Оплачено {decimal(invoice.paid)} {invoice.currency}, остаток{' '}
                          {decimal(invoice.remaining)} {invoice.currency}
                        </span>
                      </div>
                    ))}
                  </li>
                ))}
              </ul>
            ) : (
              <Empty compact title="Нет доступных заявок клиента" description="" />
            )}
          </section>
        </>
      )}
    </section>
  );
}
