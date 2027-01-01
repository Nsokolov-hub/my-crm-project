import { useState } from 'react';
import { Button, ErrorBox, Loading } from '../components/ui';
import { date } from '../lib/format';
import { useApi, useCommand } from '../lib/hooks';

const PATH = '/stock-catalog/management';

type SourcePolicy = {
  every_days: number;
  refresh_hours: number;
  pause_seconds: number;
  priority: number;
};
type QualityPolicy = {
  quality_min_rows: number;
  quality_loss_ratio: number;
  quality_price_ratio: number;
  quality_quantity_ratio: number;
};
type Source = {
  name: string;
  url?: string;
  stock_mode: string;
  stock_enabled: boolean;
  feed_enabled?: boolean;
  reason?: string;
};
type SourceState = {
  manual_required?: boolean;
  retry_at?: string;
  reason?: string;
  next_discovery_at?: string;
  next_refresh_at?: string;
  failures?: number;
  last_attempt_at?: string;
  last_success_at?: string;
};
type Run = {
  source: string;
  lane: string;
  started_at?: string;
  checked_at?: string;
  pages?: number;
  offers?: number;
  matched?: number;
  errors?: number;
  complete?: boolean;
  refused?: string;
  incomplete?: string;
  cancelled?: boolean;
  duration_seconds?: number;
};
type Change = {
  id: string;
  source: string;
  external_id?: string | null;
  kind: string;
  state: string;
  observed_at: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  details?: Record<string, unknown> | null;
};
type Progress = {
  startedAt?: string;
  left: number;
  stats: Record<string, { completed_at?: string }>;
};
type Management = {
  enabled: boolean;
  settings: SourcePolicy &
    QualityPolicy & { source_policies: Record<string, Partial<SourcePolicy>> };
  sources: Record<string, Source>;
  sourceState: Record<string, SourceState>;
  configurableSources: string[];
  commands: Record<string, { requested?: string[]; cancelled?: string[] }>;
  refreshSources: string[];
  running?: Progress | null;
  refresh: { running?: Progress | null };
  runHistory: Run[];
  changes: Change[];
  issues: Change[];
};

type Submit = (body: Record<string, unknown>) => Promise<void>;

const MODES: Record<string, string> = {
  active: 'Активен',
  supported: 'Активен',
  review_only: 'Проверка менеджером',
  catalog_only: 'Только ассортимент',
  paused: 'Приостановлен',
  disabled: 'Отключён',
  temporarily_unavailable: 'Временно недоступен',
};
const CHANGE_KINDS: Record<string, string> = {
  created: 'Новое предложение',
  feed_observation: 'Получена строка выгрузки',
  updated: 'Изменение предложения',
  withdrawn: 'Снятие подтверждения',
  missing: 'Предложение исчезло из источника',
  expired: 'Подтверждение устарело',
  price_anomaly: 'Аномальное изменение цены',
  quantity_anomaly: 'Аномальное изменение количества',
  mass_withdrawal: 'Массовое снятие остатков',
  catalog_anomaly: 'Резкое сокращение ассортимента',
  invalid_offer: 'Некорректные данные поставщика',
};
const CHANGE_STATES: Record<string, string> = {
  applied: 'Применено',
  pending: 'Требует решения',
  approved: 'Подтверждено',
  rejected: 'Отклонено',
};

function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
}) {
  return (
    <label>
      {label}
      <input
        type="number"
        value={Number.isNaN(value) ? '' : value}
        required
        min={min}
        max={max}
        step={step}
        onChange={(e) => onChange(e.target.valueAsNumber)}
      />
    </label>
  );
}

function SourceSettings({
  source,
  current,
  policy,
  disabled,
  submit,
}: {
  source: string;
  current: Source;
  policy: SourcePolicy;
  disabled: boolean;
  submit: Submit;
}) {
  const [values, setValues] = useState(policy);
  const [enabled, setEnabled] = useState(!['paused', 'disabled'].includes(current.stock_mode));
  function update(key: keyof SourcePolicy, value: number) {
    setValues((old) => ({ ...old, [key]: value }));
  }
  return (
    <form
      className="stock-management-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit({ action: 'configure', source, enabled, policy: values });
      }}
    >
      <label className="stock-management-toggle">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />{' '}
        Автоматическая проверка включена
      </label>
      <div className="stock-management-fields">
        <NumberField
          label="Интервал обхода, суток"
          value={values.every_days}
          min={0.25}
          max={30}
          step={0.25}
          onChange={(value) => update('every_days', value)}
        />
        <NumberField
          label="Интервал перепроверки, ч"
          value={values.refresh_hours}
          min={0.5}
          max={24}
          step={0.5}
          onChange={(value) => update('refresh_hours', value)}
        />
        <NumberField
          label="Пауза между запросами, с"
          value={values.pause_seconds}
          min={2}
          max={60}
          step={0.1}
          onChange={(value) => update('pause_seconds', value)}
        />
        <NumberField
          label="Приоритет"
          value={values.priority}
          min={0}
          max={10}
          onChange={(value) => update('priority', value)}
        />
      </div>
      <Button type="submit" variant="secondary" disabled={disabled}>
        Сохранить настройки источника
      </Button>
    </form>
  );
}

function QualitySettings({
  settings,
  submit,
  disabled,
}: {
  settings: QualityPolicy;
  submit: Submit;
  disabled: boolean;
}) {
  const [values, setValues] = useState<QualityPolicy>({
    quality_min_rows: settings.quality_min_rows,
    quality_loss_ratio: settings.quality_loss_ratio,
    quality_price_ratio: settings.quality_price_ratio,
    quality_quantity_ratio: settings.quality_quantity_ratio,
  });
  return (
    <form
      className="stock-management-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit({ action: 'quality', quality: values });
      }}
    >
      <div className="stock-management-fields">
        <NumberField
          label="Мин. число строк для массовой проверки"
          value={values.quality_min_rows}
          min={2}
          max={10000}
          onChange={(value) => setValues((old) => ({ ...old, quality_min_rows: value }))}
        />
        <NumberField
          label="Доля исчезнувших предложений"
          value={values.quality_loss_ratio}
          min={0.05}
          max={1}
          step={0.01}
          onChange={(value) => setValues((old) => ({ ...old, quality_loss_ratio: value }))}
        />
        <NumberField
          label="Доля отклонения закупочной цены"
          value={values.quality_price_ratio}
          min={0.05}
          max={10}
          step={0.01}
          onChange={(value) => setValues((old) => ({ ...old, quality_price_ratio: value }))}
        />
        <NumberField
          label="Изменение количества, в разах"
          value={values.quality_quantity_ratio}
          min={2}
          max={1000}
          step={0.1}
          onChange={(value) => setValues((old) => ({ ...old, quality_quantity_ratio: value }))}
        />
      </div>
      <p className="muted">
        Доля 0,35 соответствует 35%. Превышение порога требует дополнительной проверки.
      </p>
      <Button type="submit" variant="secondary" disabled={disabled}>
        Сохранить пороги качества
      </Button>
    </form>
  );
}

function ChangeDetails({ change }: { change: Change }) {
  return (
    <details>
      <summary>Данные до и после</summary>
      {change.external_id && <p>Идентификатор поставщика: {change.external_id}</p>}
      <pre>
        {JSON.stringify(
          { До: change.before, После: change.after, Детали: change.details },
          null,
          2,
        )}
      </pre>
    </details>
  );
}

export function StockSourceManagement({ onChange }: { onChange: () => void }) {
  const [source, setSource] = useState('');
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState<string>();
  const state = useApi<Management>(
    `${PATH}${source ? `?source=${encodeURIComponent(source)}` : ''}`,
  );
  const command = useCommand();
  const data = state.data;
  const submit: Submit = async (body) => {
    setNotice('');
    try {
      const answer = await command.run<{ changed: boolean }>(PATH, body);
      if (!answer) return;
      setNotice(answer.changed ? 'Изменение сохранено.' : 'Состояние уже актуально.');
      setConfirm(undefined);
      state.refresh();
      onChange();
    } catch {
      /* useCommand renders the error and retains the command key. */
    }
  };
  const disabled = command.busy || command.uncertain;
  const selected = data?.sources[source];
  const scheduling = data?.sourceState[source];
  const global = data?.settings;
  const policy: SourcePolicy | undefined = global && {
    every_days: global.every_days,
    refresh_hours: global.refresh_hours,
    pause_seconds: global.pause_seconds,
    priority: 0,
    ...global.source_policies[source],
  };
  const canRun = Boolean(data?.enabled && selected?.stock_enabled);
  const pending = Boolean(
    data?.commands.discovery?.requested?.includes(source) ||
    (data?.running?.stats[source] && !data.running.stats[source].completed_at),
  );
  const refreshPending = Boolean(
    data?.commands.refresh?.requested?.includes(source) ||
    (data?.refresh.running?.stats[source] && !data.refresh.running.stats[source].completed_at),
  );
  const named = (id: string) => data?.sources[id]?.name || id;
  return (
    <div className="stock-management">
      <ErrorBox error={state.error} retry={state.refresh} />
      <ErrorBox error={command.error} />
      {command.uncertain && (
        <Button variant="secondary" onClick={() => void command.reconcile().then(state.refresh)}>
          Проверить результат последней операции
        </Button>
      )}
      {notice && <p role="status">{notice}</p>}
      {state.loading && <Loading />}
      {data && (
        <>
          {!data.enabled && (
            <p className="stock-source-warning">Сборщик отключён настройкой сервера.</p>
          )}
          <div className="stock-management-actions">
            <Button
              variant="secondary"
              disabled={disabled || !data.enabled}
              onClick={() => void submit({ action: 'run' })}
            >
              Полный обход всех поставщиков
            </Button>
            <Button
              variant="secondary"
              disabled={disabled || !data.enabled}
              onClick={() => void submit({ action: 'run', lane: 'refresh' })}
            >
              Перепроверить остатки всех
            </Button>
            <Button variant="ghost" onClick={state.refresh}>
              Обновить состояние
            </Button>
          </div>
          <div className="stock-management-actions">
            {Boolean(data.running?.left || data.commands.discovery?.requested?.length) && (
              <Button
                variant="ghost"
                disabled={disabled}
                onClick={() => void submit({ action: 'cancel' })}
              >
                Отменить все обходы
              </Button>
            )}
            {Boolean(data.refresh.running?.left || data.commands.refresh?.requested?.length) && (
              <Button
                variant="ghost"
                disabled={disabled}
                onClick={() => void submit({ action: 'cancel', lane: 'refresh' })}
              >
                Отменить все перепроверки
              </Button>
            )}
          </div>
          <p className="muted">
            Страниц в очереди обхода: {data.running?.left ?? 0}. Перепроверки:{' '}
            {data.refresh.running?.left ?? 0}.
          </p>
          <label className="stock-management-source">
            Поставщик
            <select
              value={source}
              onChange={(e) => {
                setSource(e.target.value);
                setConfirm(undefined);
              }}
            >
              <option value="">Все источники</option>
              {Object.entries(data.sources).map(([id, meta]) => (
                <option key={id} value={id}>
                  {meta.name}
                </option>
              ))}
            </select>
          </label>
          {selected && (
            <section>
              <h3>{selected.name}</h3>
              <p>
                {MODES[selected.stock_mode] || selected.stock_mode}. {selected.reason}
              </p>
              {selected.url && /^https?:\/\//i.test(selected.url) && (
                <p>
                  <a href={selected.url} target="_blank" rel="noreferrer">
                    Открыть источник
                  </a>
                </p>
              )}
              <p className="muted">
                Тип: {source === 'csdb' ? 'Публичный PDF' : 'Публичный веб-источник'}
              </p>
              {scheduling?.last_attempt_at && (
                <p>Последняя попытка: {date(scheduling.last_attempt_at, true)}</p>
              )}
              {scheduling?.last_success_at && (
                <p>Последний успешный запрос: {date(scheduling.last_success_at, true)}</p>
              )}
              {scheduling?.manual_required && (
                <p className="stock-source-warning">
                  Требуется ручная проверка доступа. {scheduling.reason}
                </p>
              )}
              {scheduling?.retry_at && (
                <p>
                  Приостановлено до {date(scheduling.retry_at, true)}. {scheduling.reason}
                </p>
              )}
              {scheduling?.next_discovery_at && (
                <p>Следующий обход: {date(scheduling.next_discovery_at, true)}</p>
              )}
              {scheduling?.next_refresh_at && (
                <p>Следующая перепроверка: {date(scheduling.next_refresh_at, true)}</p>
              )}
              <div className="stock-management-actions">
                <Button
                  variant="secondary"
                  disabled={!canRun || disabled}
                  onClick={() => void submit({ action: 'run', source })}
                >
                  {scheduling?.manual_required
                    ? 'Возобновить после ручной проверки'
                    : 'Запустить полный обход'}
                </Button>
                <Button
                  variant="secondary"
                  disabled={!canRun || disabled || !data.refreshSources.includes(source)}
                  onClick={() => void submit({ action: 'run', source, lane: 'refresh' })}
                >
                  Перепроверить остатки
                </Button>
                {pending && (
                  <Button
                    variant="ghost"
                    disabled={disabled}
                    onClick={() => void submit({ action: 'cancel', source })}
                  >
                    Отменить обход
                  </Button>
                )}
                {refreshPending && (
                  <Button
                    variant="ghost"
                    disabled={disabled}
                    onClick={() => void submit({ action: 'cancel', source, lane: 'refresh' })}
                  >
                    Отменить перепроверку
                  </Button>
                )}
              </div>
              <div className="stock-management-form">
                <span>
                  Авторизованные файлы поставщика:{' '}
                  {selected.feed_enabled ? 'включены' : 'отключены'}
                </span>
                <Button
                  variant="secondary"
                  disabled={disabled}
                  onClick={() =>
                    void submit({
                      action: 'configure',
                      source,
                      feed_enabled: !selected.feed_enabled,
                    })
                  }
                >
                  {selected.feed_enabled
                    ? 'Отключить импорт выгрузок'
                    : 'Разрешить импорт выгрузок'}
                </Button>
              </div>
              {data.configurableSources.includes(source) && policy && (
                <SourceSettings
                  key={source + JSON.stringify(policy) + selected.stock_mode}
                  source={source}
                  current={selected}
                  policy={policy}
                  disabled={disabled}
                  submit={submit}
                />
              )}
            </section>
          )}
          {global && (
            <details>
              <summary>Пороги качества данных</summary>
              <QualitySettings
                key={`${global.quality_min_rows}-${global.quality_loss_ratio}-${global.quality_price_ratio}-${global.quality_quantity_ratio}`}
                settings={global}
                disabled={disabled}
                submit={submit}
              />
            </details>
          )}
          <section>
            <h3>Заблокированные изменения</h3>
            {!data.issues.length && <p className="muted">Ожидающих решения изменений нет.</p>}
            {data.issues.map((change) => (
              <article key={change.id} className="stock-management-entry">
                <strong>
                  {named(change.source)} · {CHANGE_KINDS[change.kind] || change.kind}
                </strong>
                <span>{date(change.observed_at, true)}</span>
                <ChangeDetails change={change} />
                <div className="stock-management-actions">
                  {confirm === change.id ? (
                    <>
                      <Button
                        variant="danger"
                        disabled={disabled}
                        onClick={() =>
                          void submit({ action: 'review', issue_id: change.id, approve: true })
                        }
                      >
                        Подтвердить изменение данных
                      </Button>
                      <Button variant="ghost" onClick={() => setConfirm(undefined)}>
                        Отмена
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="secondary"
                      disabled={disabled}
                      onClick={() => setConfirm(change.id)}
                    >
                      Рассмотреть принятие
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    disabled={disabled}
                    onClick={() =>
                      void submit({ action: 'review', issue_id: change.id, approve: false })
                    }
                  >
                    Отклонить
                  </Button>
                </div>
              </article>
            ))}
          </section>
          <section>
            <h3>Последние запуски</h3>
            {data.runHistory
              .filter((run) => !source || run.source === source)
              .map((run, i) => (
                <article
                  key={`${run.source}-${run.lane}-${run.checked_at}-${i}`}
                  className="stock-management-entry"
                >
                  <strong>
                    {named(run.source)} · {run.lane === 'refresh' ? 'Остатки' : 'Каталог'}
                  </strong>
                  <span>
                    {run.checked_at && date(run.checked_at, true)} ·{' '}
                    {run.complete
                      ? 'Завершён'
                      : run.cancelled || run.incomplete === 'cancelled'
                        ? 'Отменён'
                        : 'Неполный'}
                  </span>
                  <span>
                    Страниц: {run.pages ?? 0}. Предложений: {run.offers ?? 0}. Совпадений:{' '}
                    {run.matched ?? 0}. Ошибок: {run.errors ?? 0}.
                  </span>
                  {run.started_at && run.checked_at && (
                    <span>
                      Длительность:{' '}
                      {Math.max(
                        0,
                        Math.round(
                          (Date.parse(run.checked_at) - Date.parse(run.started_at)) / 1000,
                        ),
                      )}{' '}
                      с.
                    </span>
                  )}
                  {(run.refused || run.incomplete) && (
                    <span className="stock-source-warning">{run.refused || run.incomplete}</span>
                  )}
                </article>
              ))}
            {!data.runHistory.some((run) => !source || run.source === source) && (
              <p className="muted">История запусков пока пуста.</p>
            )}
          </section>
          <details>
            <summary>Последние изменения предложений</summary>
            {data.changes.length ? (
              data.changes.map((change) => (
                <article className="stock-management-entry" key={change.id}>
                  <strong>
                    {named(change.source)} · {CHANGE_KINDS[change.kind] || change.kind}
                  </strong>
                  <span>
                    {date(change.observed_at, true)} · {CHANGE_STATES[change.state] || change.state}
                  </span>
                  <ChangeDetails change={change} />
                </article>
              ))
            ) : (
              <p className="muted">Изменений пока нет.</p>
            )}
          </details>
        </>
      )}
    </div>
  );
}
