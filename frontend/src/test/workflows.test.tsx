import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '../app/Auth';
import { RecordForm } from '../components/Form';
import { ApiError, api } from '../lib/api';
import { requestEditFields } from '../lib/fields';
import { Tasks } from '../pages/Clients';

vi.mock('../app/Auth', () => ({ useAuth: vi.fn() }));
vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  api: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(api).mockReset();
  vi.mocked(useAuth)
    .mockReset()
    .mockReturnValue({
      phase: 'signed-out',
      loading: false,
      login: vi.fn(),
      logout: vi.fn(),
      saveAppearance: vi.fn(),
      recheck: vi.fn(),
      can: () => false,
    });
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
});

describe('everyday CRM forms', () => {
  it('keeps the stored UTC deadline when editing an existing task', async () => {
    vi.mocked(useAuth).mockReturnValue({
      phase: 'ready',
      loading: false,
      login: vi.fn(),
      logout: vi.fn(),
      saveAppearance: vi.fn(),
      recheck: vi.fn(),
      session: {
        user: {
          id: 'staff',
          email: 'staff@example.com',
          name: 'Пользователь',
          active: true,
          version: 1,
          mfa_enabled: false,
          own_requests_only: false,
          roles: [],
          grants: [],
          permissions: {},
        },
        csrf_token: 'test',
        appearance_theme: 'basic',
        can_audit_chats: false,
        permissions: { 'tasks.read': 'all', 'tasks.write': 'all' },
      },
      can: (key) => key === 'tasks.read' || key === 'tasks.write',
    });
    const task = {
      id: 'task-1',
      title: 'Перезвонить клиенту',
      status: 'assigned',
      priority: 'normal',
      due_at: '2026-09-21T12:00:00Z',
      version: 1,
    };
    vi.mocked(api).mockImplementation(async (_path, options) =>
      options?.method === 'PATCH' ? task : { items: [task], total: 1 },
    );
    render(
      <MemoryRouter>
        <Tasks />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Перезвонить клиенту' }));
    const due = screen.getByLabelText(/Срок/);
    const date = new Date(task.due_at);
    const expectedLocal = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16);
    expect(due).toHaveValue(expectedLocal);
    fireEvent.change(screen.getByLabelText(/Название/), {
      target: { value: 'Обновить договорённость' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(
        '/tasks/task-1',
        expect.objectContaining({
          method: 'PATCH',
          body: expect.objectContaining({ due_at: '2026-09-21T12:00:00.000Z' }),
        }),
      ),
    );
  });

  it('reviews the latest version after a conflict and retains only edited fields', async () => {
    const path = '/requests/request-2';
    vi.mocked(api)
      .mockImplementationOnce(async () => {
        throw new ApiError(409, 'VERSION_CONFLICT', 'Запись изменена', 'version');
      })
      .mockResolvedValueOnce({
        id: 'request-2',
        version: 2,
        title: 'Прежняя тема',
        reason: 'Примечание коллеги',
      })
      .mockResolvedValueOnce({ id: 'request-2', version: 3 });
    const saved = vi.fn();

    render(
      <RecordForm
        title="Изменить заявку"
        endpoint={path}
        method="PATCH"
        fields={[
          { name: 'title', label: 'Тема заявки', required: true },
          { name: 'reason', label: 'Примечание' },
        ]}
        initial={{ title: 'Прежняя тема', reason: 'Прежнее примечание' }}
        extra={{ version: 1 }}
        onClose={vi.fn()}
        onSuccess={saved}
      />,
    );

    fireEvent.change(screen.getByLabelText(/Тема заявки/), { target: { value: 'Моя тема' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    const review = await screen.findByRole('button', { name: 'Перечитать актуальную запись' });
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    expect(screen.getByLabelText(/Тема заявки/)).toHaveValue('Моя тема');

    fireEvent.click(review);
    await waitFor(() =>
      expect(screen.getByLabelText('Примечание')).toHaveValue('Примечание коллеги'),
    );
    expect(screen.getByLabelText(/Тема заявки/)).toHaveValue('Моя тема');
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(saved).toHaveBeenCalled());
    expect(api).toHaveBeenLastCalledWith(
      path,
      expect.objectContaining({
        method: 'PATCH',
        body: { version: 2, title: 'Моя тема', reason: 'Примечание коллеги' },
      }),
    );
  });

  it('submits the configured loss reason separately from the edit reason', async () => {
    vi.mocked(api).mockImplementation(async (path, options) => {
      if (options?.method === 'PATCH') return { id: 'request-1' };
      if (path.startsWith('/dictionaries/loss_reasons')) {
        return { items: [{ id: 'no_budget', name: 'Нет бюджета' }] };
      }
      return { items: [] };
    });
    render(
      <RecordForm
        title="Изменить заявку"
        fields={requestEditFields}
        endpoint="/requests/request-1"
        method="PATCH"
        initial={{ title: 'Поставка', commercial_stage: 'new' }}
        extra={{ version: 1 }}
        onClose={vi.fn()}
        onSuccess={vi.fn()}
      />,
    );
    fireEvent.focus(screen.getByLabelText('Причина закрытия без продажи'));
    fireEvent.click(await screen.findByRole('option', { name: 'Нет бюджета' }));
    fireEvent.change(screen.getByLabelText('Коммерческий этап'), {
      target: { value: 'closed_lost' },
    });
    fireEvent.change(screen.getByLabelText(/Причина изменения/), {
      target: { value: 'Клиент отменил закупку' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(
        '/requests/request-1',
        expect.objectContaining({
          method: 'PATCH',
          body: expect.objectContaining({
            commercial_stage: 'closed_lost',
            loss_reason: 'no_budget',
            reason: 'Клиент отменил закупку',
          }),
        }),
      ),
    );
  });
});
