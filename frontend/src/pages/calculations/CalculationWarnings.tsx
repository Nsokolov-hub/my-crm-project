import { Badge } from '../../components/ui';
import { decimal, metric } from '../../lib/format';
import { detailLabels } from './model';

import './CalculationWarnings.scss';

export type ProfitabilityWarning = {
  code: 'loss' | 'low_margin';
  line_id: string | null;
  description: string | null;
  profit: string;
  profitability_percent: string;
  minimum_profitability_percent: string | null;
  sale_net: string;
  cost: string;
  cost_drivers: { field: string; amount: string }[];
};

function WarningRow({ warning }: { warning: ProfitabilityWarning }) {
  const loss = warning.code === 'loss';
  const margin = metric(warning.profitability_percent);
  const minimum = metric(warning.minimum_profitability_percent);

  return (
    <div className="calculation-warning">
      <div className="calculation-warning-heading">
        <strong>{warning.description || 'Весь расчёт'}</strong>
        <Badge value={loss ? 'Убыток' : 'Маржа ниже порога'} tone={loss ? 'red' : 'amber'} />
      </div>
      <div>
        Продажа без НДС {decimal(warning.sale_net)} ₽ · себестоимость {decimal(warning.cost)} ₽
        {' · '}валовая прибыль {decimal(warning.profit)} ₽
      </div>
      {!loss && (
        <div>
          {margin === minimum
            ? `Рентабельность чуть ниже порога ${minimum} %`
            : `Рентабельность ${margin} % при пороге ${minimum} %`}
        </div>
      )}
      {warning.cost_drivers.length > 0 && (
        <div>
          Основные затраты —{' '}
          {warning.cost_drivers
            .map(
              ({ field, amount }) =>
                `${(detailLabels[field] ?? field).replace(', ₽', '')} ${decimal(amount)} ₽`,
            )
            .join(' · ')}
        </div>
      )}
    </div>
  );
}

export function CalculationWarnings({ items }: { items?: ProfitabilityWarning[] }) {
  if (!items?.length) return null;
  const summary = items.find((item) => item.line_id === null);
  const lines = items.filter((item) => item.line_id !== null);
  return (
    <aside className="calculation-warnings" aria-label="Риски рентабельности" aria-live="polite">
      {summary && <WarningRow warning={summary} />}
      {lines.length > 0 && (
        <details open={lines.length === 1}>
          <summary>Позиции с риском — {lines.length}</summary>
          {lines.map((warning) => (
            <WarningRow key={warning.line_id} warning={warning} />
          ))}
        </details>
      )}
    </aside>
  );
}
