import { useState } from 'react';
import { Button, ErrorBox } from '../../components/ui';
import { useCommand } from '../../lib/hooks';
import type { Entity } from '../../lib/types';

type Hit = { cas: string; name: string; blocked: boolean };
export type Review = { revision: string; items: Hit[]; can_decide: boolean };
export function blocked(row: Entity) {
  return Boolean((row.restriction as Hit | undefined)?.blocked);
}

export function RestrictionReview({
  review,
  requestId,
  refresh,
}: {
  review: Review;
  requestId?: string;
  refresh?: () => void;
}) {
  const operation = useCommand();
  const [decision, setDecision] = useState<boolean>();
  const pending = review.items.filter((r) => r.blocked).length;
  async function save() {
    try {
      if (
        await operation.run('/requests/' + requestId + '/restriction-decision', {
          approved: decision,
          revision: review.revision,
        })
      ) {
        setDecision(undefined);
        refresh?.();
      }
    } catch {
      /* displayed below */
    }
  }
  return (
    <section className="panel form-body" role="status">
      <strong className={pending ? 'field-error' : ''}>
        В квотах есть запрещённые позиции · {review.items.length}
      </strong>
      <div style={{ maxHeight: '12rem', overflow: 'auto' }}>
        {Array.from(
          new Set(
            review.items.map(
              (r) => r.cas + ' · ' + r.name + ' — ' + (r.blocked ? 'заблокировано' : 'согласовано'),
            ),
          ),
        ).map((s) => (
          <div key={s}>{s}</div>
        ))}
      </div>
      {requestId && review.can_decide && (
        <div className="inline-actions">
          {decision === undefined ? (
            <>
              {pending > 0 && (
                <Button onClick={() => setDecision(true)}>
                  Согласовать расчёт на запрещённые позиции
                </Button>
              )}
              {pending < review.items.length && (
                <Button variant="secondary" onClick={() => setDecision(false)}>
                  Отозвать согласование
                </Button>
              )}
            </>
          ) : (
            <>
              <span>
                {decision
                  ? 'Согласовать перечисленные позиции этой заявки?'
                  : 'Отозвать согласование всех позиций заявки?'}
              </span>
              <Button busy={operation.busy} onClick={() => void save()}>
                Сохранить
              </Button>
              <Button
                variant="ghost"
                disabled={operation.busy}
                onClick={() => setDecision(undefined)}
              >
                Отмена
              </Button>
            </>
          )}
        </div>
      )}
      <ErrorBox error={operation.error} />
    </section>
  );
}
