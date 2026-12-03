import {
  AlertCircle,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Inbox,
  LoaderCircle,
  X,
} from 'lucide-react';
import { Fragment, useEffect, useId, useRef } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../app/Auth';
import { ApiError, errorMessage } from '../lib/api';
import { display } from '../lib/format';
import { useMobileViewport } from '../lib/useMobileViewport';
import type { ReactNode } from 'react';
import type { Column, Entity } from '../lib/types';
export function Badge({ value, tone }: { value: unknown; tone?: string }) {
  const v = String(value || '');
  const color =
    tone ||
    ([
      'approved',
      'confirmed',
      'verified',
      'sale_confirmed',
      'completed',
      'paid',
      'delivered',
    ].includes(v)
      ? 'green'
      : ['rejected', 'closed_lost', 'cancelled', 'overdue'].includes(v)
        ? 'red'
        : ['pending', 'declared', 'awaiting_payment', 'requires_review', 'needs_review'].includes(v)
          ? 'amber'
          : ['new', 'draft', 'planned'].includes(v)
            ? 'gray'
            : 'purple');
  return (
    <span className={`badge ${color}`}>
      <i />
      {display(value)}
    </span>
  );
}
export function Button({
  children,
  variant = 'primary',
  busy,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  busy?: boolean;
}) {
  return (
    <button
      {...props}
      className={`button ${variant} ${props.className || ''}`}
      disabled={props.disabled || busy}
      aria-busy={busy || undefined}
    >
      {busy && <LoaderCircle size={16} className="spin" />}
      {children}
    </button>
  );
}
export function PageHeading({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="page-heading">
      <div>
        <div className={eyebrow ? 'eyebrow' : 'eyebrow workspace-eyebrow'}>
          {eyebrow ?? 'Рабочее пространство'}
        </div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="heading-actions">{actions}</div>}
    </div>
  );
}
export function Empty({
  title = 'Здесь пока нет записей',
  description = 'Добавьте первую запись, чтобы начать работу.',
  action,
  compact = false,
}: {
  title?: string;
  description?: string;
  action?: ReactNode;
  compact?: boolean;
}) {
  return (
    <div className={`empty ${compact ? 'compact' : ''}`}>
      <div className="empty-icon">
        <Inbox size={26} />
      </div>
      <h3>{title}</h3>
      <p>{description}</p>
      {action}
    </div>
  );
}
export function Loading() {
  return (
    <div className="loading" role="status">
      <LoaderCircle className="spin" size={24} />
      <span>Загружаем данные…</span>
    </div>
  );
}
export function ErrorBox({ error, retry }: { error: unknown; retry?: () => void }) {
  if (!error) return null;
  const status = error instanceof ApiError ? error.status : undefined;
  const title = !navigator.onLine
    ? 'Нет связи'
    : status === 403
      ? 'Нет доступа'
      : status === 409
        ? 'Данные изменились'
        : status === 422
          ? 'Проверьте введённые данные'
          : status && status >= 500
            ? 'Сервис временно недоступен'
            : 'Не удалось выполнить действие';
  return (
    <div role="alert" className="error-box">
      <AlertCircle size={19} />
      <div>
        <strong>{title}</strong>
        <p>{errorMessage(error)}</p>
        {error instanceof ApiError && Boolean(error.fields?.length) && (
          <ul className="error-fields">
            {error.fields!.slice(0, 5).map((item) => (
              <li key={item.field + item.message}>
                {item.field ? `${item.field}: ` : ''}
                {item.message}
              </li>
            ))}
          </ul>
        )}
        {error instanceof ApiError && error.requestId && (
          <small>Код обращения: {error.requestId}</small>
        )}
        {retry && (
          <Button variant="secondary" onClick={retry}>
            Повторить
          </Button>
        )}
      </div>
    </div>
  );
}
export function Modal({
  title,
  description,
  children,
  onClose,
  wide = false,
  className = '',
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const auth = useAuth();
  const headingId = useId();
  const descriptionId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = document.activeElement;
    const viewport = window.visualViewport;
    function fitViewport() {
      if (!viewport) return;
      dialog?.style.setProperty('--dialog-height', `${viewport.height}px`);
      dialog?.style.setProperty('--dialog-offset', `${viewport.offsetTop}px`);
    }
    dialog.showModal();
    fitViewport();
    viewport?.addEventListener('resize', fitViewport);
    viewport?.addEventListener('scroll', fitViewport);
    return () => {
      viewport?.removeEventListener('resize', fitViewport);
      viewport?.removeEventListener('scroll', fitViewport);
      dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={`modal ${wide ? 'wide' : ''} ${className}`}
      aria-labelledby={headingId}
      aria-describedby={description ? descriptionId : undefined}
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
      onClick={(event) => {
        if (event.target !== ref.current) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        )
          onClose();
      }}
    >
      <div className="modal-header">
        {description ? (
          <div>
            <h2 id={headingId}>{title}</h2>
            <p className="modal-description" id={descriptionId}>
              {description}
            </p>
          </div>
        ) : (
          <h2 id={headingId}>{title}</h2>
        )}
        <button type="button" className="icon-button" aria-label="Закрыть" onClick={onClose}>
          <X size={20} />
        </button>
      </div>
      {auth.session && auth.phase === 'checking' && (
        <p className="modal-network-status info-note" role="status">
          Проверяем сессию…
        </p>
      )}
      {auth.session && (auth.phase === 'offline' || auth.phase === 'error') && (
        <div className="modal-network-status info-note">
          <p role="status">
            {auth.phase === 'offline'
              ? 'Нет связи. Введённые данные останутся в открытой форме.'
              : 'Не удалось проверить сессию. Проверьте подключение.'}
          </p>
          <Button type="button" variant="secondary" onClick={auth.recheck}>
            Повторить проверку
          </Button>
        </div>
      )}
      {children}
    </dialog>
  );
}
export function DataTable<T extends Entity>({
  rows,
  columns,
  onRow,
  empty,
  sort,
  direction,
  onSort,
  rowClassName,
  columnFilters,
  filterKeys,
  onFilter,
  className = '',
  group,
  cardsOnMobile = false,
  cardColumns,
}: {
  rows: T[];
  columns: Column<NoInfer<T>>[];
  onRow?: (row: T) => void;
  empty?: ReactNode;
  sort?: string;
  /** Shown as an arrow next to the sorted column. */
  direction?: string;
  onSort?: (key: string) => void;
  rowClassName?: (row: T) => string;
  columnFilters?: Record<string, string>;
  filterKeys?: string[];
  onFilter?: (key: string, value: string) => void;
  className?: string;
  cardsOnMobile?: boolean;
  cardColumns?: Column<NoInfer<T>>[];
  /** Rows sorted by group get a heading row whenever the group changes. */
  group?: (row: T) => { key: string; label: ReactNode };
}) {
  const mobile = useMobileViewport();
  const sortId = useId();
  if (cardsOnMobile && mobile) {
    const fields = cardColumns || columns;
    const titleField = fields.find((column) => column.key !== '__selection');
    const sortChoices = columns.filter((column) => column.sortable !== false);
    const selection = fields.find((column) => column.key === '__selection');
    return (
      <div className={`mobile-cards ${className}`}>
        {(onSort || onFilter || selection) && (
          <div className="mobile-cards-controls">
            {selection?.label}
            {onSort && sortChoices.length > 0 && (
              <div className="mobile-sort-controls">
                <label htmlFor={sortId}>Сортировка</label>
                <select
                  id={sortId}
                  value={sortChoices.some((column) => column.key === sort) ? sort : ''}
                  onChange={(event) => onSort(event.target.value)}
                >
                  <option value="" disabled>
                    Поле сортировки
                  </option>
                  {sortChoices.map((column) => (
                    <option key={column.key} value={column.key}>
                      {typeof column.label === 'string' ? column.label : column.key}
                    </option>
                  ))}
                </select>
                {sort && (
                  <Button
                    type="button"
                    variant="secondary"
                    aria-label="Изменить направление сортировки"
                    onClick={() => onSort(sort)}
                  >
                    {direction === 'desc' ? '↓' : '↑'}
                  </Button>
                )}
              </div>
            )}
            {onFilter &&
              columns
                .filter((column) => filterKeys?.includes(column.key))
                .map((column) => (
                  <label key={column.key}>
                    {column.label}
                    <input
                      value={columnFilters?.[column.key] || ''}
                      placeholder="Фильтр…"
                      onChange={(event) => onFilter(column.key, event.target.value)}
                    />
                  </label>
                ))}
          </div>
        )}
        {rows.length === 0 ? (
          empty || <Empty />
        ) : (
          <ul className="mobile-card-list">
            {rows.map((row, index) => {
              const heading = group?.(row);
              const title =
                titleField &&
                (titleField.render ? titleField.render(row) : display(row[titleField.key]));
              return (
                <Fragment key={row.id}>
                  {heading && (index === 0 || group?.(rows[index - 1]).key !== heading.key) && (
                    <li className="mobile-card-group">{heading.label}</li>
                  )}
                  <li className={`mobile-card ${rowClassName?.(row) || ''}`}>
                    <div className="mobile-card-heading">
                      {selection?.render?.(row)}
                      {onRow ? (
                        <button type="button" className="row-link" onClick={() => onRow(row)}>
                          {title}
                          <ArrowUpRight size={16} aria-hidden="true" />
                        </button>
                      ) : (
                        <span>{title}</span>
                      )}
                    </div>
                    <dl>
                      {fields
                        .filter((column) => column !== titleField && column !== selection)
                        .map((column) => (
                          <div key={column.key}>
                            <dt>{column.label}</dt>
                            <dd>{column.render ? column.render(row) : display(row[column.key])}</dd>
                          </div>
                        ))}
                    </dl>
                  </li>
                </Fragment>
              );
            })}
          </ul>
        )}
      </div>
    );
  }
  if (rows.length === 0 && !filterKeys?.length) return empty || <Empty />;
  const linkIndex = columns.findIndex((column) => column.key !== '__selection');
  return (
    <div className={`table-scroll ${className}`}>
      <table>
        <thead>
          <tr>
            {columns.map((col) => (
              <th
                key={col.key}
                aria-sort={
                  sort === col.key && direction
                    ? direction === 'desc'
                      ? 'descending'
                      : 'ascending'
                    : undefined
                }
              >
                {onSort && col.sortable !== false ? (
                  <button type="button" onClick={() => onSort(col.key)}>
                    {col.label}
                    <span className={sort === col.key ? 'sorted' : ''}>
                      {sort === col.key && direction ? (direction === 'desc' ? '↓' : '↑') : '↕'}
                    </span>
                  </button>
                ) : (
                  col.label
                )}
              </th>
            ))}
          </tr>
          {filterKeys && filterKeys.length > 0 && (
            <tr className="column-filter-row">
              {columns.map((col) => (
                <th key={col.key}>
                  {filterKeys.includes(col.key) && (
                    <input
                      aria-label={`Фильтр: ${typeof col.label === 'string' ? col.label : col.key}`}
                      placeholder="Фильтр…"
                      value={columnFilters?.[col.key] || ''}
                      onChange={(event) => onFilter?.(col.key, event.target.value)}
                    />
                  )}
                </th>
              ))}
            </tr>
          )}
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={columns.length}>{empty || <Empty />}</td>
            </tr>
          )}
          {rows.map((row, rowIndex) => (
            <Fragment key={row.id}>
              {group && (rowIndex === 0 || group(rows[rowIndex - 1]).key !== group(row).key) && (
                <tr className="table-group-row">
                  <th colSpan={columns.length} scope="colgroup">
                    {group(row).label}
                  </th>
                </tr>
              )}
              <tr
                className={[rowClassName?.(row), onRow ? 'clickable-row' : '']
                  .filter(Boolean)
                  .join(' ')}
                onClick={
                  onRow
                    ? (event) => {
                        if (
                          !(event.target as HTMLElement).closest(
                            'button, a, input, select, textarea, [role="button"]',
                          )
                        )
                          onRow(row);
                      }
                    : undefined
                }
              >
                {columns.map((col, index) => (
                  <td
                    key={col.key}
                    data-label={typeof col.label === 'string' ? col.label : undefined}
                  >
                    {index === linkIndex && onRow ? (
                      <button className="row-link" onClick={() => onRow(row)}>
                        {col.render ? col.render(row) : display(row[col.key])}
                        <ArrowUpRight size={14} />
                      </button>
                    ) : col.render ? (
                      col.render(row)
                    ) : (
                      display(row[col.key])
                    )}
                  </td>
                ))}
              </tr>
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}
export function Pagination({
  page,
  total,
  pageSize = 25,
  onChange,
}: {
  page: number;
  total: number;
  pageSize?: number;
  onChange: (page: number) => void;
}) {
  return (
    <div className="pagination">
      <span>
        {total
          ? `${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} из ${total}`
          : 'Нет записей'}
      </span>
      <div>
        <button
          className="icon-button"
          aria-label="Предыдущая страница"
          disabled={page === 1}
          onClick={() => onChange(page - 1)}
        >
          <ChevronLeft size={18} />
        </button>
        <span>Страница {page}</span>
        <button
          className="icon-button"
          aria-label="Следующая страница"
          disabled={page * pageSize >= total}
          onClick={() => onChange(page + 1)}
        >
          <ChevronRight size={18} />
        </button>
      </div>
    </div>
  );
}
export function Section({
  title,
  description,
  action,
  children,
  className = '',
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`panel ${className}`}>
      <div className="section-heading">
        <div>
          <h2>{title}</h2>
          {description && <p>{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}
export function DetailPairs({
  values,
  rendered = {},
  formulas = {},
}: {
  values: Record<string, unknown>;
  rendered?: Record<string, ReactNode>;
  formulas?: Record<string, string>;
}) {
  return (
    <dl className="detail-pairs">
      {Object.entries(values).map(([key, value]) => (
        <div key={key}>
          <dt title={formulas[key]} tabIndex={formulas[key] ? 0 : undefined}>
            {key}
            {formulas[key] ? ' ⓘ' : ''}
          </dt>
          <dd>{rendered[key] ?? display(value)}</dd>
        </div>
      ))}
    </dl>
  );
}
export function TextLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link className="text-link" to={to}>
      {children}
      <ArrowUpRight size={14} />
    </Link>
  );
}
