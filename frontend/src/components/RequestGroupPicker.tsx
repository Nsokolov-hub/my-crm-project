import type { Entity } from '../lib/types';
import { Button } from './ui';

export function RequestGroupPicker({
  rows,
  selected,
  onChange,
  disabled,
  countLabel = 'поз.',
}: {
  rows: Entity[];
  selected: (id: string) => boolean;
  onChange: (ids: string[], checked: boolean, only?: boolean) => void;
  disabled?: boolean;
  countLabel?: string;
}) {
  const groups = new Map<string, Entity[]>();
  for (const row of rows) {
    const name = String(row.rfq_group || '');
    groups.set(name, [...(groups.get(name) || []), row]);
  }
  if (![...groups.keys()].some(Boolean)) return null;
  return (
    <fieldset className="field" style={{ minWidth: 0, marginBlock: 8 }}>
      <legend>Группы отправки</legend>
      <div className="inline-actions">
        {[...groups.entries()]
          .sort(([a], [b]) => (a && b ? a.localeCompare(b, 'ru', { numeric: true }) : a ? -1 : 1))
          .map(([name, members]) => {
            const ids = members.map((row) => row.id);
            const count = ids.filter(selected).length;
            const label = name || 'Без группы';
            const full = count === ids.length;
            return (
              <span className="inline-actions" key={name}>
                <label>
                  <input
                    type="checkbox"
                    aria-label={label + ' — выбрать всю группу'}
                    checked={full}
                    ref={(input) => {
                      if (input) input.indeterminate = count > 0 && !full;
                    }}
                    disabled={disabled}
                    onChange={() => onChange(ids, !full)}
                  />{' '}
                  {label} ({count}/{ids.length} {countLabel})
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={disabled}
                  aria-label={'Только группа ' + label}
                  onClick={() => onChange(ids, true, true)}
                >
                  Только
                </Button>
              </span>
            );
          })}
      </div>
    </fieldset>
  );
}
