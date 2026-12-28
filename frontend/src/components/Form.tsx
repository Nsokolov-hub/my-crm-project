import { Plus, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { z } from 'zod';
import { useAuth } from '../app/Auth';
import { getReleaseState, watchRelease } from '../lib/releaseReload';
import { ApiError, api } from '../lib/api';
import { label } from '../lib/format';
import { useApi, useCommand, useDebounced, useDirtyProtection } from '../lib/hooks';
import type { Entity, Field, Page } from '../lib/types';
import { Button, ErrorBox, Modal } from './ui';
import { CounterpartyDetailsEditor } from './CounterpartyDetailsEditor';
import { WeekPicker } from './WeekPicker';
import '../styles/forms-v2.scss';
/**
 * Business remark of 31 October 2026: phone numbers with 10–15 digits and their city or country code; several
 * numbers separated by «,» or «;», an extension as «доб. 12». The same rule as the API's.
 */
// Digits of a whole international number where a country has one length (as in the API, longest codes first).
const PHONE_LENGTHS: Record<string, number> = {
  '375': 12,
  '374': 11,
  '373': 11,
  '380': 12,
  '992': 12,
  '993': 11,
  '994': 12,
  '995': 12,
  '996': 12,
  '998': 12,
  '7': 11,
  '1': 11,
};
export function phoneError(value: string): string | undefined {
  const message =
    'Укажите телефон с кодом города или страны: 10–15 цифр, например +7 495 123-45-67. Добавочный — «доб. 123», несколько номеров — через запятую';
  const normalized = value.replace(/[,;]\s*((?:доб\.?|вн\.?|ext\.?|x|#)\s*\d{1,6})/gi, ' $1');
  for (const part of normalized.split(/[,;]/)) {
    const number = part.trim().replace(/\s*(?:доб\.?|вн\.?|ext\.?|x|#)\s*\d{1,6}\s*$/i, '');
    if (!number || !/^\+?[\d\s().-]+$/.test(number)) return message;
    const digits = number.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15 || new Set(digits).size === 1) return message;
    const code = number.startsWith('+')
      ? Object.keys(PHONE_LENGTHS).find((prefix) => digits.startsWith(prefix))
      : undefined;
    if (code && digits.length !== PHONE_LENGTHS[code]) return message;
  }
  return undefined;
}
export type ContactDraft = {
  name?: string;
  position?: string;
  department?: string;
  purchase_area?: string;
  phone?: string;
  phone_extension?: string;
  email?: string;
  comment?: string;
};

function isContactDraftFilled(contact: ContactDraft): boolean {
  return Boolean(
    contact.name?.trim() ||
    contact.position?.trim() ||
    contact.department?.trim() ||
    contact.purchase_area?.trim() ||
    contact.phone?.trim() ||
    contact.phone_extension?.trim() ||
    contact.email?.trim() ||
    contact.comment?.trim(),
  );
}

function combinePhoneAndExtension(phone?: string, extension?: string): string {
  const rawPhone = (phone || '').trim();
  const extDigits = (extension || '').replace(/\D/g, '').slice(0, 6);
  if (!extDigits) return rawPhone;
  const base = rawPhone.replace(/\s*,?\s*(?:доб\.?|вн\.?|ext\.?|x|#)\s*\d{0,6}\s*$/i, '').trim();
  return base ? `${base} доб. ${extDigits}` : `доб. ${extDigits}`;
}

export function serializeContactDrafts(value: unknown) {
  if (!Array.isArray(value)) return [];
  return (value as ContactDraft[]).filter(isContactDraftFilled).map((contact) => {
    const combinedPhone = combinePhoneAndExtension(contact.phone, contact.phone_extension);
    return {
      name: (contact.name || '').trim(),
      ...(contact.position?.trim() ? { position: contact.position.trim() } : {}),
      ...(contact.department?.trim() ? { department: contact.department.trim() } : {}),
      ...(contact.purchase_area?.trim() ? { purchase_area: contact.purchase_area.trim() } : {}),
      ...(combinedPhone ? { phone: combinedPhone } : {}),
      ...(contact.email?.trim() ? { email: contact.email.trim() } : {}),
      ...(contact.comment?.trim() ? { comment: contact.comment.trim() } : {}),
    };
  });
}

export function validateFields(fields: Field[], values: Record<string, unknown>) {
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const value = values[field.name];
    if (
      field.required &&
      (value === undefined ||
        value === null ||
        value === '' ||
        (Array.isArray(value) && !value.length))
    ) {
      errors[field.name] = 'Заполните это поле';
      continue;
    }
    if (value === undefined || value === '') continue;
    if (
      field.type === 'date' &&
      ((field.min !== undefined && String(value) < String(field.min)) ||
        (field.max !== undefined && String(value) > String(field.max)))
    )
      errors[field.name] = 'Выберите дату в допустимом диапазоне';
    if (field.type === 'email' && !z.email().safeParse(String(value).trim()).success)
      errors[field.name] = 'Укажите корректную электронную почту, например name@company.ru';
    if (field.type === 'tel' && typeof value === 'string' && value.trim()) {
      const message = phoneError(value);
      if (message) errors[field.name] = message;
    }
    if (
      field.type === 'week' &&
      (!Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 53)
    )
      errors[field.name] = 'Номер недели ISO: от 1 до 53';
    if (field.type === 'decimal' && !/^\d+(?:\.\d{1,8})?$/.test(String(value)))
      errors[field.name] = 'Введите неотрицательное число, до 8 знаков после точки';
    if (field.minLength && String(value).length < field.minLength)
      errors[field.name] = `Минимум ${field.minLength} символов`;
    if (field.type === 'json' && typeof value === 'string')
      try {
        JSON.parse(value);
      } catch {
        errors[field.name] = 'Проверьте формат JSON: кавычки, запятые и скобки';
      }
    if (field.type === 'contacts-list' && Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const contact = (value[i] || {}) as ContactDraft;
        if (!isContactDraftFilled(contact)) continue;
        if (!contact.name?.trim()) {
          errors[field.name] = `Контакт №${i + 1}: укажите имя контакта`;
          break;
        }
        if (contact.email?.trim() && !z.email().safeParse(contact.email.trim()).success) {
          errors[field.name] = `Контакт №${i + 1}: укажите корректную электронную почту`;
          break;
        }
        const combinedPhone = combinePhoneAndExtension(contact.phone, contact.phone_extension);
        if (combinedPhone) {
          const message = phoneError(combinedPhone);
          if (message) {
            errors[field.name] = `Контакт №${i + 1}: ${message}`;
            break;
          }
        }
      }
    }
  }
  return errors;
}
function directoryLabel(field: Field, row: Entity) {
  if (field.formatLabel) return field.formatLabel(row);
  return field.labelKey ? String(row[field.labelKey] || label(row)) : label(row);
}

export function DirectorySelect({
  field,
  value,
  error,
  onChange,
}: {
  field: Field;
  value: unknown;
  error?: string;
  onChange: (value: unknown) => void;
}) {
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<Entity[]>([]);
  const [selected, setSelected] = useState<{ id: string; label: string }>();
  const debounced = useDebounced(search, 250);
  const sourcePath = field.source
    ? `${field.source}${field.source.includes('?') ? '&' : '?'}page_size=100${debounced ? `&q=${encodeURIComponent(debounced)}` : ''}`
    : null;
  const source = useApi<Page>(sourcePath);
  const selectedId = String(value ?? '');
  const formatLabel = field.formatLabel;
  const labelKey = field.labelKey;
  const fieldSource = field.source;
  const textOf = useCallback(
    (row: Entity) =>
      directoryLabel(
        {
          name: 'pick',
          label: 'Выбор',
          type: 'select',
          formatLabel,
          labelKey,
          source: fieldSource,
        },
        row,
      ),
    [formatLabel, labelKey, fieldSource],
  );
  const rows = useMemo(
    () => [...created, ...(source.data?.items || [])],
    [created, source.data?.items],
  );
  const options = rows
    .filter((row, index) => rows.findIndex((candidate) => candidate.id === row.id) === index)
    .map((row) => ({
      value: row.id,
      label: textOf(row),
    }))
    .filter((option) => option.label.toLocaleLowerCase().includes(search.toLocaleLowerCase()));

  useEffect(() => {
    if (!selectedId || selected?.id === selectedId) return;
    const found = rows.find((row) => row.id === selectedId);
    if (found) {
      setSelected({
        id: found.id,
        label: textOf(found),
      });
      return;
    }
    if (source.loading || !fieldSource) return;
    const controller = new AbortController();
    const base = fieldSource.split('?')[0];
    void api<Entity>(`${base}/${encodeURIComponent(selectedId)}`, { signal: controller.signal })
      .then((row) => {
        setSelected({
          id: row.id,
          label: textOf(row),
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setSelected({ id: selectedId, label: 'Выбрано' });
      });
    return () => controller.abort();
  }, [selectedId, selected?.id, source.loading, fieldSource, rows, textOf]);

  function choose(id: string, optionLabel: string) {
    setSelected({ id, label: optionLabel });
    setSearch('');
    setOpen(false);
    onChange(id);
  }

  return (
    <div
      className="directory-select"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <input
        id={`field-${field.name}`}
        name={`${field.name}-search`}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={`options-${field.name}`}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `error-${field.name}` : undefined}
        placeholder="Найти в справочнике…"
        value={open ? search : selected?.id === selectedId ? selected.label : ''}
        onFocus={() => {
          setSearch('');
          setOpen(true);
        }}
        onChange={(event) => {
          if (selectedId) onChange('');
          setSearch(event.target.value);
          setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpen(false);
          if (event.key === 'Enter' && open && options.length === 1) {
            event.preventDefault();
            choose(options[0].value, options[0].label);
          }
        }}
      />
      {open && (
        <div className="directory-options" id={`options-${field.name}`} role="listbox">
          {source.loading && <p>Загрузка…</p>}
          {options.map((option) => (
            <button
              type="button"
              key={option.value}
              role="option"
              aria-selected={option.value === selectedId}
              onClick={() => choose(option.value, option.label)}
            >
              {option.label}
            </button>
          ))}
          {!source.loading && !options.length && <p>Совпадений нет</p>}
          {field.create && (
            <button
              type="button"
              className="directory-create"
              onClick={() => {
                setOpen(false);
                setCreating(true);
              }}
            >
              + Создать {field.label.toLocaleLowerCase()}
            </button>
          )}
        </div>
      )}
      {Boolean(source.error) && (
        <p className="field-error">
          {source.error instanceof ApiError
            ? source.error.message
            : 'Не удалось загрузить справочник.'}
        </p>
      )}
      {creating &&
        field.create &&
        createPortal(
          <RecordForm
            title={field.create.title}
            endpoint={field.create.endpoint}
            fields={field.create.fields}
            onClose={() => setCreating(false)}
            onSuccess={(row) => {
              setCreated((current) => [row, ...current]);
              choose(row.id, textOf(row));
              setCreating(false);
            }}
          />,
          document.body,
        )}
    </div>
  );
}
function PhoneFieldInput({
  common,
  field,
  value,
  onChange,
}: {
  common: {
    id: string;
    name: string;
    'aria-invalid': boolean;
    'aria-describedby'?: string;
    required?: boolean;
  };
  field: Field;
  value: unknown;
  onChange: (value: unknown) => void;
}) {
  const text = String(value ?? '');
  const extMatch = text.match(/\s*,?\s*(?:доб\.?|вн\.?|ext\.?|x|#)\s*(\d{1,6})\s*$/i);
  const [pendingExt, setPendingExt] = useState('');
  const extensionValue = extMatch ? extMatch[1] : pendingExt;

  function handlePhoneChange(nextPhone: string) {
    const hasOwnExt = /\s*,?\s*(?:доб\.?|вн\.?|ext\.?|x|#)\s*\d{1,6}\s*$/i.test(nextPhone);
    if (!hasOwnExt && pendingExt && nextPhone.trim()) {
      onChange(`${nextPhone.trim()} доб. ${pendingExt}`);
      return;
    }
    if (!nextPhone.trim()) setPendingExt('');
    onChange(nextPhone);
  }

  function handleExtensionChange(rawExtension: string) {
    const digits = rawExtension.replace(/\D/g, '').slice(0, 6);
    setPendingExt(digits);
    const base = text.replace(/\s*,?\s*(?:доб\.?|вн\.?|ext\.?|x|#)\s*\d{0,6}\s*$/i, '').trim();
    if (base) {
      onChange(digits ? `${base} доб. ${digits}` : base);
    }
  }

  return (
    <div className="phone-input-row">
      <input
        {...common}
        type="tel"
        inputMode="tel"
        placeholder={field.placeholder ?? '+7 495 123-45-67'}
        value={text}
        onChange={(e) => handlePhoneChange(e.target.value)}
      />
      <input
        type="text"
        inputMode="numeric"
        className="phone-extension-input"
        aria-label={
          field.name === 'phone' ? 'Добавочный номер' : `Добавочный номер (${field.label})`
        }
        placeholder="доб. 123"
        value={extensionValue}
        onChange={(e) => handleExtensionChange(e.target.value)}
      />
    </div>
  );
}

function ClientContactsEditor({
  value,
  onChange,
}: {
  value: unknown;
  onChange: (value: ContactDraft[]) => void;
}) {
  const rows: ContactDraft[] = Array.isArray(value) ? (value as ContactDraft[]) : [];

  function addContact() {
    onChange([
      ...rows,
      {
        name: '',
        position: '',
        department: '',
        purchase_area: '',
        phone: '',
        phone_extension: '',
        email: '',
        comment: '',
      },
    ]);
  }

  function patchContact(index: number, patch: Partial<ContactDraft>) {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  function removeContact(index: number) {
    onChange(rows.filter((_, i) => i !== index));
  }

  return (
    <div className="client-contacts-editor">
      <div className="inline-actions">
        <Button type="button" variant="secondary" onClick={addContact}>
          <Plus size={15} /> Добавить контакт
        </Button>
      </div>
      {rows.map((contact, index) => (
        <fieldset className="client-contact-draft" key={index}>
          <div className="client-contact-draft-header">
            <strong>Контакт №{index + 1}</strong>
            <Button type="button" variant="ghost" onClick={() => removeContact(index)}>
              <Trash2 size={14} /> Убрать контакт
            </Button>
          </div>
          <div className="form-grid">
            <label className="field">
              <span>Имя контакта *</span>
              <input
                aria-label={`Имя контакта ${index + 1}`}
                value={contact.name || ''}
                placeholder="ФИО контактного лица"
                onChange={(e) => patchContact(index, { name: e.target.value })}
              />
            </label>
            <label className="field">
              <span>Должность</span>
              <input
                aria-label={`Должность контакта ${index + 1}`}
                value={contact.position || ''}
                onChange={(e) => patchContact(index, { position: e.target.value })}
              />
            </label>
            <label className="field">
              <span>Отдел</span>
              <input
                aria-label={`Отдел контакта ${index + 1}`}
                value={contact.department || ''}
                onChange={(e) => patchContact(index, { department: e.target.value })}
              />
            </label>
            <label className="field">
              <span>Направление закупок</span>
              <input
                aria-label={`Направление закупок контакта ${index + 1}`}
                value={contact.purchase_area || ''}
                onChange={(e) => patchContact(index, { purchase_area: e.target.value })}
              />
            </label>
            <div className="field">
              <label htmlFor={`contact-phone-${index}`}>Телефон</label>
              <div className="phone-input-row">
                <input
                  id={`contact-phone-${index}`}
                  type="tel"
                  inputMode="tel"
                  aria-label={`Телефон контакта ${index + 1}`}
                  placeholder="+7 495 123-45-67"
                  value={contact.phone || ''}
                  onChange={(e) => patchContact(index, { phone: e.target.value })}
                />
                <input
                  type="text"
                  inputMode="numeric"
                  className="phone-extension-input"
                  aria-label={`Добавочный номер контакта ${index + 1}`}
                  placeholder="доб. 123"
                  value={contact.phone_extension || ''}
                  onChange={(e) =>
                    patchContact(index, {
                      phone_extension: e.target.value.replace(/\D/g, '').slice(0, 6),
                    })
                  }
                />
              </div>
            </div>
            <label className="field">
              <span>Электронная почта</span>
              <input
                type="email"
                aria-label={`Электронная почта контакта ${index + 1}`}
                value={contact.email || ''}
                placeholder="name@company.ru"
                onChange={(e) => patchContact(index, { email: e.target.value })}
              />
            </label>
            <label className="field wide">
              <span>Комментарий</span>
              <textarea
                rows={2}
                aria-label={`Комментарий контакта ${index + 1}`}
                value={contact.comment || ''}
                onChange={(e) => patchContact(index, { comment: e.target.value })}
              />
            </label>
          </div>
        </fieldset>
      ))}
    </div>
  );
}

function FieldControl({
  field,
  value,
  error,
  onChange,
  values = {},
  onChangeMany,
}: {
  field: Field;
  value: unknown;
  error?: string;
  onChange: (value: unknown) => void;
  values?: Record<string, unknown>;
  onChangeMany?: (patch: Record<string, unknown>) => void;
}) {
  const source = useApi<Page>(
    field.source && field.type !== 'select'
      ? `${field.source}${field.source.includes('?') ? '&' : '?'}page_size=100`
      : null,
  );
  const options =
    field.options ||
    source.data?.items.map((row) => ({
      value: row.id,
      label: field.labelKey ? String(row[field.labelKey] || label(row)) : label(row),
    })) ||
    [];
  const common = {
    id: `field-${field.name}`,
    name: field.name,
    'aria-invalid': Boolean(error),
    'aria-describedby': error ? `error-${field.name}` : undefined,
    required: field.required,
  };
  return (
    <div
      className={`field ${field.wide || field.type === 'textarea' || field.type === 'json' || field.type === 'counterparty-details' || field.type === 'contacts-list' ? 'wide' : ''} ${field.type === 'checkbox' ? 'checkbox-field' : ''}`}
    >
      {field.type === 'counterparty-details' || field.type === 'contacts-list' ? (
        <div className="field-group-title">{field.label}</div>
      ) : (
        <label htmlFor={common.id}>
          {field.label}
          {field.required && <span> *</span>}
        </label>
      )}
      {field.type === 'checkbox' ? (
        <input
          {...common}
          type="checkbox"
          checked={Boolean(value)}
          onChange={(e) => onChange(e.target.checked)}
        />
      ) : field.type === 'counterparty-details' ? (
        <CounterpartyDetailsEditor kind={field.placeholder} value={value} onChange={onChange} />
      ) : field.type === 'contacts-list' ? (
        <ClientContactsEditor value={value} onChange={onChange} />
      ) : field.type === 'tel' ? (
        <PhoneFieldInput common={common} field={field} value={value} onChange={onChange} />
      ) : field.type === 'week' ? (
        <WeekPicker
          id={common.id}
          week={value}
          year={field.yearField ? values[field.yearField] : undefined}
          invalid={Boolean(error)}
          describedBy={common['aria-describedby']}
          onWeek={(next) => onChange(next)}
          onPick={(week, year) =>
            onChangeMany
              ? onChangeMany({
                  [field.name]: week,
                  ...(field.yearField ? { [field.yearField]: year } : {}),
                })
              : onChange(week)
          }
        />
      ) : field.type === 'select' && field.source ? (
        <DirectorySelect field={field} value={value} error={error} onChange={onChange} />
      ) : field.type === 'select' || field.type === 'multiselect' ? (
        <select
          {...common}
          multiple={field.type === 'multiselect'}
          value={
            field.type === 'multiselect'
              ? Array.isArray(value)
                ? value.map(String)
                : []
              : String(value ?? '')
          }
          onChange={(e) =>
            onChange(
              field.type === 'multiselect'
                ? Array.from(e.target.selectedOptions, (v) => v.value)
                : e.target.value,
            )
          }
        >
          <option value="" disabled={field.type === 'multiselect'}>
            {source.loading ? 'Загрузка…' : 'Выберите…'}
          </option>
          {options.map((option) => (
            <option value={option.value} key={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      ) : field.type === 'textarea' || field.type === 'json' ? (
        <textarea
          {...common}
          rows={field.type === 'json' ? 9 : 3}
          spellCheck={field.type !== 'json'}
          className={field.type === 'json' ? 'code-input' : ''}
          value={typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value ?? '')}
          placeholder={field.placeholder}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <input
          {...common}
          type={field.type === 'decimal' ? 'text' : field.type || 'text'}
          min={field.min}
          max={field.max}
          inputMode={field.type === 'decimal' ? 'decimal' : undefined}
          autoComplete={field.type === 'password' ? 'new-password' : undefined}
          placeholder={field.placeholder}
          value={String(value ?? '')}
          onChange={(e) =>
            onChange(field.type === 'decimal' ? e.target.value.replace(',', '.') : e.target.value)
          }
        />
      )}{' '}
      {field.help && <small>{field.help}</small>}
      {error && (
        <p className="field-error" id={`error-${field.name}`}>
          {error}
        </p>
      )}
      {Boolean(source.error) && (
        <p className="field-error">
          {source.error instanceof ApiError
            ? source.error.message
            : 'Справочник недоступен. Проверьте права или повторно откройте форму.'}
        </p>
      )}
    </div>
  );
}
function initialFieldValues(fields: Field[], initial: Record<string, unknown>) {
  return Object.fromEntries(
    fields.map((field) => {
      let value =
        initial[field.name] ??
        field.value ??
        (field.type === 'checkbox'
          ? false
          : field.type === 'multiselect' || field.type === 'contacts-list'
            ? []
            : '');
      if (field.type === 'datetime-local' && typeof value === 'string' && value) {
        const date = new Date(value);
        if (!Number.isNaN(date.getTime())) {
          value = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
            .toISOString()
            .slice(0, 16);
        }
      }
      return [field.name, value];
    }),
  );
}

const reviewableRecord = /^\/(requests|counterparties|contacts|tasks)\/[^/?]+$/;

export function RecordForm({
  title,
  fields,
  endpoint,
  method = 'POST',
  initial = {},
  extra = {},
  command = false,
  onClose,
  onSuccess,
  transform,
  validate,
  deriveValues,
  submitLabel = 'Сохранить',
  note,
  before,
  after,
  wide,
}: {
  title: string;
  fields: Field[];
  endpoint: string;
  method?: string;
  initial?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  command?: boolean;
  onClose: () => void;
  onSuccess: (result: Entity) => void;
  transform?: (values: Record<string, unknown>) => Record<string, unknown>;
  /** Checks that depend on several fields; returns messages by field name. */
  validate?: (values: Record<string, unknown>) => Record<string, string>;
  deriveValues?: (values: Record<string, unknown>, changedField: string) => Record<string, unknown>;
  submitLabel?: string;
  note?: React.ReactNode;
  /** Сведения над полями и под ними — например, позиции и расходы в окне решения по согласованию */
  before?: React.ReactNode;
  after?: React.ReactNode;
  wide?: boolean;
}) {
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    initialFieldValues(fields, initial),
  );
  const baseline = useRef(values);
  const reviewable =
    method === 'PATCH' && reviewableRecord.test(endpoint) && typeof extra.version === 'number';
  const [version, setVersion] = useState(extra.version);
  const [recordConflict, setRecordConflict] = useState(false);
  const [recordReviewed, setRecordReviewed] = useState(false);
  const auth = useAuth();
  const sessionBlocked = Boolean(
    auth.session && ['checking', 'offline', 'error'].includes(auth.phase),
  );
  const release = useSyncExternalStore(watchRelease, getReleaseState, getReleaseState);
  const [dirty, setDirty] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const operation = useCommand();
  const [reconciling, setReconciling] = useState(false);
  const [reconciled, setReconciled] = useState(false);
  async function reconcile() {
    setReconciling(true);
    try {
      await operation.reconcile();
      setReconciled(true);
    } catch (error) {
      operation.setError(error);
    } finally {
      setReconciling(false);
    }
  }
  async function reviewRecord() {
    setReconciling(true);
    try {
      const previous = baseline.current;
      const latest = await api<Entity>(endpoint);
      if (typeof latest.version !== 'number')
        throw new Error('Актуальная версия записи недоступна.');
      const current = initialFieldValues(fields, latest);
      baseline.current = current;
      setValues((draft) =>
        Object.fromEntries(
          fields.map(({ name }) => [
            name,
            JSON.stringify(draft[name]) !== JSON.stringify(previous[name])
              ? draft[name]
              : current[name],
          ]),
        ),
      );
      setVersion(latest.version);
      setRecordConflict(false);
      setRecordReviewed(true);
      setErrors({});
      operation.setError(undefined);
    } catch (error) {
      operation.setError(error);
    } finally {
      setReconciling(false);
    }
  }
  const clearDirty = useDirtyProtection(dirty);
  const form = useRef<HTMLFormElement>(null);
  const focusField = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!focusField.current) return;
    const control =
      form.current?.elements.namedItem(focusField.current) ||
      form.current?.elements.namedItem(`${focusField.current}-search`);
    if (control instanceof HTMLElement) {
      control.focus({ preventScroll: true });
      control.closest('.field')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
    focusField.current = undefined;
  }, [errors]);
  function reportErrors(messages: Record<string, string>) {
    focusField.current = fields.find((field) => messages[field.name])?.name;
    setErrors(messages);
  }
  function close() {
    if (operation.busy || operation.uncertain || reconciling) return;
    if (!dirty || window.confirm('Есть несохранённые изменения. Закрыть форму без сохранения?'))
      onClose();
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (reconciling || sessionBlocked || recordConflict) return;
    setReconciled(false);
    const validation = { ...(validate ? validate(values) : {}), ...validateFields(fields, values) };
    reportErrors(validation);
    if (Object.keys(validation).length) return;
    const body: Record<string, unknown> = { ...extra, ...(reviewable ? { version } : {}) };
    for (const field of fields) {
      const value = values[field.name];
      if (field.type === 'contacts-list') {
        const serializedContacts = serializeContactDrafts(value);
        if (serializedContacts.length) body[field.name] = serializedContacts;
        continue;
      }
      if (value === '' && !field.required) continue;
      body[field.name] =
        field.type === 'json' && typeof value === 'string'
          ? JSON.parse(value)
          : field.type === 'number' || field.type === 'week'
            ? Number(value)
            : field.type === 'datetime-local' && value
              ? (() => {
                  // datetime-local inputs produce 'YYYY-MM-DDTHH:MM' (no timezone).
                  // We must interpret this as user's local time, not UTC.
                  const local = new Date(String(value));
                  // Guard: if the Date is invalid, send the raw string
                  if (Number.isNaN(local.getTime())) return value;
                  return local.toISOString();
                })()
              : value;
    }
    try {
      const result = await operation.run<Entity>(
        endpoint,
        transform ? transform(body) : body,
        method,
        command,
      );
      if (result) {
        clearDirty();
        setDirty(false);
        onSuccess(result);
      }
    } catch (error) {
      if (error instanceof ApiError) {
        if (reviewable && error.code === 'VERSION_CONFLICT' && !operation.uncertain) {
          setRecordConflict(true);
          setRecordReviewed(false);
        }
        const messages = Object.fromEntries(
          (error.fields || []).map((item) => [item.field, item.message]),
        );
        if (error.field) messages[error.field] = error.message;
        reportErrors(messages);
      }
    }
  }
  return (
    <Modal title={title} onClose={close} wide={wide ?? fields.length > 5} className="record-modal">
      <form ref={form} noValidate onSubmit={submit}>
        <div className="form-body">
          {release.available && (
            <p role="status" className="info-note">
              Доступна новая версия. Сохраните или закройте форму, чтобы обновить CRM.
            </p>
          )}
          {note && <div className="info-note">{note}</div>}
          {before}
          <ErrorBox error={operation.error} />
          {recordConflict && (
            <Button
              type="button"
              variant="secondary"
              busy={reconciling}
              disabled={sessionBlocked}
              onClick={() => void reviewRecord()}
            >
              Перечитать актуальную запись
            </Button>
          )}
          {recordReviewed && (
            <p className="info-note" role="status">
              Актуальная версия загружена. Ваши правки остались в форме. Проверьте поля перед
              сохранением.
            </p>
          )}
          {operation.uncertain && (
            <Button
              type="button"
              variant="secondary"
              busy={reconciling}
              disabled={sessionBlocked}
              onClick={() => void reconcile()}
            >
              Перечитать данные
            </Button>
          )}
          {reconciled && (
            <p role="status" className="info-note">
              Данные перечитаны. Проверьте результат перед новой отправкой.
            </p>
          )}
          <div className="form-grid">
            {fields.map((field) => (
              <FieldControl
                key={field.name}
                field={
                  field.name === 'entity_id'
                    ? {
                        ...field,
                        label: 'Выберите связанный объект',
                        type: 'select',
                        required: Boolean(values.entity_type),
                        source: (
                          {
                            request: '/requests',
                            counterparty: '/counterparties',
                            wave: '/waves',
                          } as Record<string, string>
                        )[String(values.entity_type || '')],
                      }
                    : field.type === 'counterparty-details'
                      ? { ...field, placeholder: String(values.kind || 'client') }
                      : field
                }
                value={values[field.name]}
                error={errors[field.name]}
                values={values}
                onChangeMany={(patch) => {
                  setValues((v) => {
                    let next = { ...v, ...patch };
                    for (const name of Object.keys(patch))
                      next = deriveValues ? deriveValues(next, name) : next;
                    return next;
                  });
                  setDirty(true);
                  setErrors((e) => ({
                    ...e,
                    ...Object.fromEntries(Object.keys(patch).map((k) => [k, ''])),
                  }));
                }}
                onChange={(value) => {
                  setValues((v) => {
                    const next = { ...v, [field.name]: value };
                    if (field.name === 'entity_type') next.entity_id = null;
                    return deriveValues ? deriveValues(next, field.name) : next;
                  });
                  setDirty(true);
                  setErrors((e) => ({ ...e, [field.name]: '' }));
                }}
              />
            ))}
          </div>
          {after}
        </div>
        <div className="modal-footer">
          <Button
            type="button"
            variant="secondary"
            disabled={operation.busy || operation.uncertain}
            onClick={close}
          >
            Отмена
          </Button>
          <Button
            type="submit"
            busy={operation.busy}
            disabled={reconciling || sessionBlocked || recordConflict}
          >
            {operation.uncertain ? 'Повторить отправку' : submitLabel}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
