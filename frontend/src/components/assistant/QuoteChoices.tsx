import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { useCommand, useDebounced } from '../../lib/hooks';
import { queryClient } from '../../lib/queryClient';
import { Button, ErrorBox } from '../ui';
import type { OfferDetails } from './quoteTypes';

const fields = {
  product_group: { label: 'Группа', example: 'Название группы' },
  storage_temperature: { label: 't °C', example: '2-8 или -20' },
  transport_hazard: { label: 'Опасность', example: 'UN1234 или Не опасный' },
};
export type ChoiceKey = keyof typeof fields;
export type ChoiceLists = Record<ChoiceKey, string[]>;
export const choicesPath = '/ai/quote-choices';
type Properties = Pick<OfferDetails, ChoiceKey>;

export function QuoteChoice({
  kind,
  rowNumber,
  value,
  options,
  editable,
  onChange,
}: {
  kind: ChoiceKey;
  rowNumber: number;
  value: string;
  options: string[];
  editable: boolean;
  onChange: (next: string) => void;
}) {
  const latest = useRef(onChange);
  useLayoutEffect(() => {
    latest.current = onChange;
  });
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState('');
  const save = useCommand();
  const { label, example } = fields[kind];
  const create = async () => {
    try {
      const added = await save.run<{ value: string }>(choicesPath, { kind, value: text });
      if (!added) return;
      queryClient.setQueryData<ChoiceLists>(['api', choicesPath], (old) => ({
        ...old!,
        [kind]: [...new Set([...(old?.[kind] || []), added.value])].sort(),
      }));
      if (kind === 'product_group')
        void queryClient.invalidateQueries({
          predicate: (q) => String(q.queryKey[1]).startsWith('/product-groups'),
        });
      latest.current(added.value);
      setAdding(false);
    } catch {
      // Show the validation error next to this field.
    }
  };
  return (
    <div className="quote-choice">
      <span>{label}</span>
      <div className="choice-line">
        <select
          title={value || label}
          aria-label={label + ', строка ' + rowNumber}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">Не указано</option>
          {value && !options.includes(value) && <option value={value}>{value}</option>}
          {options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
        {editable && (
          <button
            type="button"
            className="review-toggle"
            aria-expanded={adding}
            disabled={save.busy}
            aria-label={'Добавить значение «' + label + '», строка ' + rowNumber}
            title={'Добавить в справочник · ' + label}
            onClick={() => {
              setText(options.includes(value) ? '' : value);
              setAdding(!adding);
              save.setError(undefined);
            }}
          >
            <Plus size={15} />
          </button>
        )}
      </div>
      {adding && (
        <div className="choice-edit">
          <input
            aria-label={'Новое значение · ' + label}
            placeholder={example}
            value={text}
            maxLength={kind === 'product_group' ? 150 : 80}
            onChange={(event) => setText(event.target.value)}
            disabled={save.busy}
          />
          <Button
            type="button"
            variant="secondary"
            disabled={!text.trim()}
            busy={save.busy}
            onClick={() => void create()}
          >
            Добавить
          </Button>
          <ErrorBox error={save.error} />
        </div>
      )}
    </div>
  );
}

type Reference = Partial<Properties> & {
  cas: string;
  book?: string;
  pubchem?: string;
  conflicts?: string[];
};
const keys = Object.keys(fields) as ChoiceKey[];
function validCas(value: string) {
  if (!/^[0-9]{2,7}-[0-9]{2}-[0-9]$/.test(value)) return false;
  const digits = value.replaceAll('-', '').split('').reverse().map(Number);
  return digits.reduce((sum, n, i) => sum + n * i, 0) % 10 === digits[0];
}

// Keep long workbooks from filling the browser's entire connection pool.
let active = 0;
const queue: (() => void)[] = [];
async function reference(cas: string, signal: AbortSignal) {
  if (active >= 2) await new Promise<void>((resolve) => queue.push(resolve));
  active++;
  try {
    signal.throwIfAborted();
    return await api<Reference>('/ai/cas/' + cas, { signal });
  } finally {
    active--;
    queue.shift()?.();
  }
}

export function CasHint({
  cas,
  details,
  apply,
}: {
  cas: string;
  details: Properties;
  apply?: (v: Partial<Properties>) => void;
}) {
  const number = useDebounced(cas.trim(), 500);
  const ready = validCas(number) && number === cas.trim() && keys.some((k) => !details[k]);
  const lookup = useQuery(
    {
      queryKey: ['cas-reference', number],
      enabled: ready,
      queryFn: ({ signal }) => reference(number, signal),
      staleTime: 900000,
    },
    queryClient,
  );
  if (!ready) return null;
  const facts = lookup.data;
  const missing = keys.filter((key) => !details[key] && facts?.[key]);
  return (
    <div className="cas-hint">
      {lookup.isFetching ? (
        <span>Ищем по CAS {number}…</span>
      ) : (
        <>
          <span>Аналог · CAS {number}</span>
          {facts?.book && (
            <a href={facts.book} target="_blank" rel="noreferrer">
              ChemicalBook
            </a>
          )}
          {facts?.pubchem && (
            <a href={facts.pubchem} target="_blank" rel="noreferrer">
              PubChem
            </a>
          )}
          <a
            href={
              'https://www.sigmaaldrich.com/US/en/search/' +
              number +
              '?focus=products&term=' +
              number +
              '&type=cas_number'
            }
            target="_blank"
            rel="noreferrer"
          >
            Sigma
          </a>
          {missing.map((key) => {
            const value = facts?.[key] || '';
            const text = fields[key].label + ' · ' + value;
            return apply && key === 'product_group' ? (
              <button
                key={key}
                type="button"
                className="review-toggle"
                onClick={() => apply({ [key]: value })}
              >
                + {text}
              </button>
            ) : (
              <span key={key}>
                {text}
                {key !== 'product_group' ? ' (аналог, требуется SDS именно товара)' : ''}
              </span>
            );
          })}
          {facts?.conflicts?.length && !details.transport_hazard ? (
            <span>Разные номера UN · {facts.conflicts.join(', ')}</span>
          ) : null}
          {!missing.length && !facts?.conflicts?.length && <span>Нет однозначных подсказок</span>}
          {apply && (
            <span>Сверьте условия хранения и перевозки с паспортом безопасности поставщика.</span>
          )}
          {lookup.isError && (
            <button type="button" className="review-toggle" onClick={() => void lookup.refetch()}>
              Повторить поиск
            </button>
          )}
        </>
      )}
    </div>
  );
}
