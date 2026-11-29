import { Plus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../app/Auth';
import { RecordForm } from '../components/Form';
import {
  Badge,
  Button,
  DataTable,
  DetailPairs,
  ErrorBox,
  Loading,
  Modal,
  PageHeading,
  Pagination,
  Section,
} from '../components/ui';
import { taskFields } from '../lib/fields';
import { date } from '../lib/format';
import { useApi, useDebounced } from '../lib/hooks';
import type { Entity, Field, Page } from '../lib/types';
import { useMobileViewport } from '../lib/useMobileViewport';
import { scopedPreferenceKey } from '../pwa/preferences';

type TaskPage = Page & { groups?: { key: string; label: string; count: number }[] };
type View = {
  q: string;
  due: string;
  assignee: string;
  status: string;
  priority: string;
  group: string;
};

const PAGE_SIZE = 50;
const VIEW_KEY = 'tasks:view';
const DEFAULT_VIEW: View = { q: '', due: '', assignee: '', status: '', priority: '', group: 'due' };
const statusLabels: Record<string, string> = {
  assigned: 'Назначена',
  in_progress: 'В работе',
  completed: 'Завершена',
  cancelled: 'Отменена',
};
const editFields: Field[] = [
  { name: 'title', label: 'Название', required: true },
  {
    name: 'status',
    label: 'Статус',
    required: true,
    type: 'select',
    options: Object.entries(statusLabels).map(([value, label]) => ({ value, label })),
  },
  { name: 'due_at', label: 'Срок', type: 'datetime-local', required: true },
  {
    name: 'result',
    label: 'Результат / причина отмены',
    type: 'textarea',
    help: 'Обязательно при завершении и отмене задачи.',
  },
];

function initialView(preferenceKey: string | undefined, params: URLSearchParams, me: string): View {
  let saved: Partial<View> = {};
  try {
    if (preferenceKey)
      saved = JSON.parse(localStorage.getItem(preferenceKey) || '{}') as Partial<View>;
  } catch {
    saved = {};
  }
  const view = { ...DEFAULT_VIEW, ...saved, q: '' };
  if (params.has('mine') || params.has('due') || params.get('overdue') === 'true') {
    return {
      ...DEFAULT_VIEW,
      status: 'active',
      assignee: params.get('mine') === 'true' ? me : '',
      due: params.get('overdue') === 'true' ? 'overdue' : params.get('due') || '',
    };
  }
  return view;
}

export function Tasks() {
  const auth = useAuth();
  const mobile = useMobileViewport();
  const [query, setQuery] = useSearchParams();
  const taskId = query.get('task_id');
  const openedFromLink = useRef<string | null>(null);
  const me = auth.session?.user.id || '';
  const preferenceKey = me ? scopedPreferenceKey(me, VIEW_KEY) : undefined;
  const [view, setView] = useState<View>(() => initialView(preferenceKey, query, me));
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Entity>();
  const [creating, setCreating] = useState(false);
  const search = useDebounced(view.q, 300);
  const canRead = auth.can('tasks.read');
  const canWrite = auth.can('tasks.write');
  const permissions = auth.session?.permissions || auth.session?.user.permissions || {};
  const users = useApi<Page>(canRead ? '/users' : null);
  const params = new URLSearchParams({
    page: String(page),
    page_size: String(PAGE_SIZE),
    q: search,
    ...(view.due ? { due: view.due } : {}),
    ...(view.assignee ? { assignee_id: view.assignee } : {}),
    ...(view.status ? { status: view.status } : {}),
    ...(view.priority ? { priority: view.priority } : {}),
    ...(view.group ? { group: view.group } : {}),
  });
  const list = useApi<TaskPage>(canRead ? `/tasks?${params.toString()}` : null);
  useEffect(() => {
    if (!taskId || openedFromLink.current === taskId) return;
    const linked = list.data?.items.find((row) => row.id === taskId);
    if (linked) {
      openedFromLink.current = taskId;
      setSelected(linked);
    }
  }, [list.data, taskId]);
  const groups = Object.fromEntries((list.data?.groups || []).map((group) => [group.key, group]));
  const filtered = Boolean(view.q || view.due || view.assignee || view.status || view.priority);
  const mayEditSelected =
    canWrite &&
    (permissions['tasks.write'] === 'all' ||
      Boolean(permissions['*']) ||
      selected?.assignee_id === me ||
      selected?.author_id === me);

  function change(next: Partial<View>) {
    setView((current) => {
      const value = { ...current, ...next };
      try {
        if (preferenceKey) localStorage.setItem(preferenceKey, JSON.stringify({ ...value, q: '' }));
      } catch {
        /* Фильтры просто не запомнятся. */
      }
      return value;
    });
    setPage(1);
  }
  function refresh() {
    list.refresh();
  }
  function closeTask() {
    setSelected(undefined);
    if (taskId) {
      const next = new URLSearchParams(query);
      next.delete('task_id');
      setQuery(next, { replace: true });
    }
  }

  return (
    <>
      <PageHeading
        title="Задачи"
        description="Договорённости, следующие контакты и сроки команды."
      />
      <Section
        title="Все задачи"
        action={
          canWrite && (
            <Button onClick={() => setCreating(true)}>
              <Plus size={16} /> Создать задачу
            </Button>
          )
        }
      >
        <div className="mobile-task-quick-filters" aria-label="Быстрые фильтры задач">
          <Button
            variant={view.assignee === me ? 'primary' : 'secondary'}
            aria-pressed={view.assignee === me}
            onClick={() => change({ assignee: view.assignee === me ? '' : me })}
          >
            Мои
          </Button>
          <Button
            variant={view.due === 'today' ? 'primary' : 'secondary'}
            aria-pressed={view.due === 'today'}
            onClick={() => change({ due: view.due === 'today' ? '' : 'today' })}
          >
            Сегодня
          </Button>
          <Button
            variant={view.due === 'overdue' ? 'primary' : 'secondary'}
            aria-pressed={view.due === 'overdue'}
            onClick={() => change({ due: view.due === 'overdue' ? '' : 'overdue' })}
          >
            Просрочено
          </Button>
        </div>
        {mobile && (
          <label className="mobile-task-search task-filter">
            <span>Найти задачу</span>
            <input value={view.q} onChange={(event) => change({ q: event.target.value })} />
          </label>
        )}
        <details className="task-filter-panel" open={!mobile || undefined}>
          <summary>Все фильтры</summary>
          <div className="task-filters" role="search">
            {!mobile && (
              <div className="task-filter task-filter-wide">
                <span>Задача</span>
                <input
                  aria-label="Поиск по названию задачи"
                  placeholder="Название задачи…"
                  value={view.q}
                  onChange={(event) => change({ q: event.target.value })}
                />
              </div>
            )}
            <div className="task-filter">
              <span>Срок</span>
              <select
                aria-label="Период выполнения"
                value={view.due}
                onChange={(event) => change({ due: event.target.value })}
              >
                <option value="">Любой</option>
                <option value="overdue">Просрочено</option>
                <option value="today">Сегодня</option>
                <option value="tomorrow">Завтра</option>
                <option value="week">На этой неделе</option>
                <option value="later">Позже</option>
                <option value="closed">Завершены и отменены</option>
              </select>
            </div>
            <div className="task-filter">
              <span>Исполнитель</span>
              <select
                aria-label="Фильтр по исполнителю"
                value={view.assignee}
                onChange={(event) => change({ assignee: event.target.value })}
              >
                <option value="">Все</option>
                {me && <option value={me}>Мои задачи</option>}
                {(users.data?.items || [])
                  .filter((user) => user.id !== me)
                  .map((user) => (
                    <option key={user.id} value={user.id}>
                      {String(user.name)}
                    </option>
                  ))}
              </select>
            </div>
            <div className="task-filter">
              <span>Состояние</span>
              <select
                aria-label="Фильтр по состоянию"
                value={view.status}
                onChange={(event) => change({ status: event.target.value })}
              >
                <option value="">Все</option>
                <option value="active">Открытые</option>
                {Object.entries(statusLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="task-filter">
              <span>Приоритет</span>
              <select
                aria-label="Фильтр по приоритету"
                value={view.priority}
                onChange={(event) => change({ priority: event.target.value })}
              >
                <option value="">Любой</option>
                <option value="high">Высокий</option>
                <option value="normal">Обычный</option>
                <option value="low">Низкий</option>
              </select>
            </div>
            <div className="task-filter">
              <span>Группировка</span>
              <select
                aria-label="Группировка задач"
                value={view.group}
                onChange={(event) => change({ group: event.target.value })}
              >
                <option value="due">По сроку</option>
                <option value="assignee">По исполнителю</option>
                <option value="client">По клиенту</option>
                <option value="status">По состоянию</option>
                <option value="priority">По приоритету</option>
                <option value="">Без группировки</option>
              </select>
            </div>
            {filtered && (
              <Button
                type="button"
                variant="ghost"
                onClick={() => change({ ...DEFAULT_VIEW, group: view.group })}
              >
                <X size={15} /> Сбросить
              </Button>
            )}
          </div>
        </details>
        {!canRead ? (
          <p className="info-note" role="status">
            Нет доступа к задачам.
          </p>
        ) : list.loading ? (
          <Loading />
        ) : list.error ? (
          <ErrorBox error={list.error} retry={list.refresh} />
        ) : (
          <DataTable
            className="task-table"
            cardsOnMobile
            rows={list.data?.items || []}
            onRow={setSelected}
            group={
              view.group
                ? (row) => {
                    const group = groups[String(row.group)];
                    return {
                      key: String(row.group),
                      label: (
                        <span className="task-group-heading">
                          {group?.label || '—'}
                          <small>{group?.count ?? ''}</small>
                        </span>
                      ),
                    };
                  }
                : undefined
            }
            columns={[
              { key: 'title', label: 'Задача', sortable: false },
              {
                key: 'client_name',
                label: 'Клиент',
                render: (r) =>
                  r.client_name ? (
                    <span className="stacked">
                      <span>{String(r.client_name)}</span>
                      {Boolean(r.request_number) && (
                        <small>Заявка {String(r.request_number)}</small>
                      )}
                    </span>
                  ) : (
                    '—'
                  ),
              },
              { key: 'status', label: 'Состояние', render: (r) => <Badge value={r.status} /> },
              { key: 'priority', label: 'Приоритет', render: (r) => <Badge value={r.priority} /> },
              {
                key: 'due_at',
                label: 'Срок',
                render: (r) => (
                  <span className={r.due_group === 'overdue' ? 'overdue' : ''}>
                    {date(r.due_at, true)}
                  </span>
                ),
              },
              {
                key: 'assignee_name',
                label: 'Исполнитель',
                render: (r) => String(r.assignee_name || r.assignee_id || '—'),
              },
            ]}
          />
        )}
        <Pagination
          page={page}
          total={list.data?.total ?? 0}
          pageSize={PAGE_SIZE}
          onChange={setPage}
        />
      </Section>
      {creating && (
        <RecordForm
          title="Создать задачу"
          fields={taskFields}
          endpoint="/tasks"
          onClose={() => setCreating(false)}
          onSuccess={() => {
            setCreating(false);
            refresh();
          }}
        />
      )}
      {selected && !mayEditSelected && (
        <Modal title={String(selected.title)} onClose={closeTask}>
          <DetailPairs
            values={{
              Исполнитель: selected.assignee_name,
              Срок: date(selected.due_at, true),
              Состояние: selected.status,
              Клиент: selected.client_name,
              Результат: selected.result,
            }}
          />
          {selected.entity_type === 'request' && auth.can('requests.read') && (
            <div className="form-body">
              <Link className="text-link" to={`/requests/${String(selected.entity_id)}`}>
                Открыть заявку {String(selected.request_number || '')}
              </Link>
            </div>
          )}
        </Modal>
      )}
      {selected && mayEditSelected && (
        <RecordForm
          title="Изменить задачу"
          endpoint={`/tasks/${selected.id}`}
          method="PATCH"
          fields={editFields}
          before={
            <>
              <DetailPairs
                values={{ Исполнитель: selected.assignee_name, Клиент: selected.client_name }}
              />
              {selected.entity_type === 'request' && auth.can('requests.read') && (
                <Link className="text-link" to={`/requests/${String(selected.entity_id)}`}>
                  Открыть заявку {String(selected.request_number || '')}
                </Link>
              )}
            </>
          }
          validate={(values): Record<string, string> => {
            if (String(values.result || '').trim()) return {};
            if (values.status === 'completed') return { result: 'Укажите результат выполнения' };
            if (values.status === 'cancelled') return { result: 'Укажите причину отмены' };
            return {};
          }}
          initial={selected}
          extra={{ version: selected.version }}
          onClose={closeTask}
          onSuccess={() => {
            closeTask();
            refresh();
          }}
        />
      )}
    </>
  );
}
