import { TriangleAlert } from 'lucide-react';
import {
  positionsLabel,
  selectedTransportSummary,
  visibleTransportHazard,
} from '../../lib/calculations';
import type { Entity } from '../../lib/types';
import './CalculationTransport.scss';

export function QuoteTransport({ row }: { row: Entity }) {
  const hazard = visibleTransportHazard(row.transport_hazard);
  return (
    <small className="calculation-transport">
      <span>
        Температурный режим: {String(row.storage_temperature ?? '').trim() || 'не указан'}
      </span>
      {hazard && (
        <span className="calculation-hazard">
          <TriangleAlert size={15} aria-hidden="true" />
          Опасность: {hazard}
        </span>
      )}
    </small>
  );
}

export function TransportSummary({ rows, saved = false }: { rows: Entity[]; saved?: boolean }) {
  if (!rows.length) return null;
  const summary = selectedTransportSummary(rows);
  return (
    <div
      className="transport-summary"
      aria-label={saved ? 'Транспортные условия расчёта' : 'Транспортная сводка'}
    >
      <strong>{saved ? 'Транспортные условия' : 'Транспортные условия выбранных позиций'}</strong>
      {summary.hazards.map((group) => (
        <span className="calculation-hazard" key={`hazard-${group.value}`}>
          <TriangleAlert size={15} aria-hidden="true" />
          Опасность {group.value}: {positionsLabel(group.count)}
        </span>
      ))}
      {summary.temperatures.map((group) => (
        <span key={`temperature-${group.value}`}>
          Температура {group.value}: {positionsLabel(group.count)}
        </span>
      ))}
    </div>
  );
}
