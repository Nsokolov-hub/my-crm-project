import { useState } from 'react';
import { useAuth } from '../app/Auth';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { queryClient } from '../lib/queryClient';
import { Button, DetailPairs, ErrorBox, Section } from './ui';

export const mailboxEndpoint = '/me/mailbox';

export type MailboxStatus = {
  mailbox: { email: string; smtp_host: string; smtp_port: number } | null;
  hosts: string[];
};

export function PersonalMailboxSettings() {
  const auth = useAuth();
  const status = useApi<MailboxStatus>(mailboxEndpoint);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const mailbox = status.data?.mailbox;

  async function change(method: 'PUT' | 'DELETE', body?: Record<string, unknown>) {
    setBusy(true);
    setError(undefined);
    try {
      const current = await api<MailboxStatus>(mailboxEndpoint, { method, body });
      queryClient.setQueryData(['api', mailboxEndpoint], current);
      setEditing(false);
    } catch (issue) {
      setError(issue);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title="Почта для отправки КП">
      <div className="form-body">
        <ErrorBox error={error || status.error} retry={status.error ? status.refresh : undefined} />
        {status.loading && <p role="status">Загружаем настройки почты…</p>}
        {status.data &&
          (mailbox && !editing ? (
            <>
              <DetailPairs
                values={{
                  'Подключённый ящик': mailbox.email,
                  'Сервер исходящей почты': mailbox.smtp_host + ':' + mailbox.smtp_port,
                }}
              />
              <div className="inline-actions">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => setEditing(true)}
                >
                  Изменить почту
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  busy={busy}
                  onClick={() => void change('DELETE')}
                >
                  Отключить
                </Button>
              </div>
            </>
          ) : (
            <MailboxForm
              key={mailbox?.email || 'new'}
              status={status.data}
              accountEmail={auth.session?.user.email || ''}
              busy={busy}
              onSubmit={(body) => void change('PUT', body)}
              onCancel={mailbox ? () => setEditing(false) : undefined}
            />
          ))}
      </div>
    </Section>
  );
}

function MailboxForm({
  status,
  accountEmail,
  busy,
  onSubmit,
  onCancel,
}: {
  status: MailboxStatus;
  accountEmail: string;
  busy: boolean;
  onSubmit: (data: Record<string, unknown>) => void;
  onCancel?: () => void;
}) {
  const [email, setEmail] = useState(status.mailbox?.email || accountEmail);
  const [host, setHost] = useState(status.mailbox?.smtp_host || '');
  const [port, setPort] = useState(status.mailbox?.smtp_port || 465);
  const [password, setPassword] = useState('');
  return (
    <form
      className="form-grid"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) onSubmit({ email, smtp_host: host, smtp_port: port, password });
      }}
    >
      <label className="field">
        Адрес почты
        <input
          type="email"
          autoComplete="email"
          required
          maxLength={254}
          value={email}
          disabled={busy}
          onChange={(event) => setEmail(event.target.value)}
        />
      </label>
      <label className="field">
        Сервер SMTP
        <select
          required
          disabled={busy}
          value={host}
          onChange={(event) => setHost(event.target.value)}
        >
          <option value="">Выбрать сервер</option>
          {status.hosts.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        Защищённое соединение
        <select
          disabled={busy}
          value={port}
          onChange={(event) => setPort(Number(event.target.value))}
        >
          <option value={465}>465 · TLS</option>
          <option value={587}>587 · STARTTLS</option>
        </select>
      </label>
      <label className="field">
        Пароль приложения
        <input
          type="password"
          autoComplete="new-password"
          required
          maxLength={512}
          value={password}
          disabled={busy}
          onChange={(event) => setPassword(event.target.value)}
        />
      </label>
      <div className="field wide inline-actions">
        <Button type="submit" busy={busy} disabled={!host}>
          Проверить и подключить
        </Button>
        {onCancel && (
          <Button type="button" variant="secondary" disabled={busy} onClick={onCancel}>
            Отмена
          </Button>
        )}
      </div>
    </form>
  );
}
