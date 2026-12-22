import { useState } from 'react';
import { Button, DataTable, ErrorBox, Loading, PageHeading } from '../components/ui';
import { useApi, useCommand } from '../lib/hooks';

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
