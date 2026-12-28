import { useState } from 'react';
import { Button, DataTable, ErrorBox, Loading, PageHeading } from '../components/ui';
import { useApi, useCommand } from '../lib/hooks';

type Operations = {
  model_configured: boolean;
  chat_parallelism: number;
  document_max_bytes: number;
  document_max_files: number;
  queues: Record<string, Record<string, number>>;
};

const queueLabels: Record<string, string> = {
  chat_documents: 'Документы диалогов',
  quotes: 'КП поставщиков',
  customs_imports: 'Импорт для брокера',
  customs_checks: 'Проверка товаров',
  monthly_reports: 'Ежемесячные отчёты',
};
const statusLabels: Record<string, string> = {
  queued: 'В очереди',
  pending: 'В очереди',
  processing: 'В работе',
  running: 'В работе',
  ready: 'Готово',
  completed: 'Готово',
  succeeded: 'Готово',
  failed: 'Ошибка',
  rejected: 'Заблокировано',
  idle: 'Черновик',
  removed: 'Удалено',
  cancelled: 'Отменено',
};

type Employee = {
  id: string;
  name: string;
  email: string;
  version: number;
  manager: boolean;
  enabled: boolean;
};

export function AssistantAccess() {
  const { data, error, refresh, loading } = useApi<{ items: Employee[] }>('/ai/access');
  const operations = useApi<Operations>('/ai/operations/metrics');
  const change = useCommand();
  const [search, setSearch] = useState('');
  const [notice, setNotice] = useState('');
  async function toggle(row: Employee) {
    setNotice('');
    try {
      const saved = await change.run<Employee>('/ai/access/' + encodeURIComponent(row.id), {
        enabled: !row.enabled,
        version: row.version,
      });
      if (saved)
        setNotice(saved.name + (saved.enabled ? ' — доступ предоставлен.' : ' — доступ отозван.'));
    } catch {
      // The server returns a conflict if another manager has changed this employee.
    } finally {
      refresh();
    }
  }
  const rows = (data?.items || []).filter((row) =>
    [row.name, row.email].join(' ').toLowerCase().includes(search.trim().toLowerCase()),
  );
  return (
    <>
      <PageHeading
        eyebrow="Команда"
        title="Доступ к ИИ"
        description="Чат, сводки по клиентам и разбор КП. Права на заявки, цены и каталог остаются прежними."
      />
      <section className="panel assistant-panel">
        <div className="inline-actions">
          <h2>Работа ИИ и очередей</h2>
          <Button variant="secondary" onClick={operations.refresh}>
            Обновить
          </Button>
        </div>
        <ErrorBox error={operations.error} retry={operations.refresh} />
        {operations.loading ? (
          <Loading />
        ) : (
          operations.data && (
            <>
              <p>
                {operations.data.model_configured
                  ? 'Модель настроена'
                  : 'Модель ожидает подключения'}{' '}
                · параллельных запросов к модели: {operations.data.chat_parallelism}
              </p>
              <p>
                Вложения: до {operations.data.document_max_files} файлов по{' '}
                {Math.round(operations.data.document_max_bytes / 1048576)} МБ
              </p>
              <DataTable
                rows={Object.entries(operations.data.queues).map(([key, counts]) => ({
                  id: key,
                  key,
                  counts,
                }))}
                columns={[
                  {
                    key: 'key',
                    label: 'Очередь',
                    render: (item) => queueLabels[item.key] || item.key,
                  },
                  {
                    key: 'counts',
                    label: 'Состояние',
                    render: (item) =>
                      Object.entries(item.counts)
                        .map(([status, count]) => `${statusLabels[status] || status}: ${count}`)
                        .join(' · ') || 'Нет задач',
                  },
                ]}
              />
            </>
          )
        )}
      </section>
      <section className="panel assistant-panel">
        <label className="field">
          Сотрудник
          <input
            type="search"
            placeholder="Имя или почта"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <ErrorBox error={error || change.error} retry={refresh} />
        {notice && <p role="status">{notice}</p>}
        {loading ? (
          <Loading />
        ) : (
          <DataTable
            rows={rows}
            cardsOnMobile
            columns={[
              { key: 'name', label: 'Сотрудник' },
              { key: 'email', label: 'Почта' },
              {
                key: 'enabled',
                label: 'ИИ-ассистент',
                render: (row) =>
                  row.manager
                    ? 'Управляет доступом'
                    : row.enabled
                      ? 'Доступ открыт'
                      : 'Доступ закрыт',
              },
              {
                key: 'change',
                label: 'Действие',
                render: (row) =>
                  row.manager ? null : (
                    <Button
                      type="button"
                      variant={row.enabled ? 'secondary' : 'primary'}
                      aria-label={
                        (row.enabled ? 'Отозвать доступ у ' : 'Дать доступ сотруднику ') + row.name
                      }
                      disabled={change.busy}
                      onClick={() => void toggle(row)}
                    >
                      {row.enabled ? 'Отозвать доступ' : 'Дать доступ'}
                    </Button>
                  ),
              },
            ]}
          />
        )}
      </section>
    </>
  );
}
