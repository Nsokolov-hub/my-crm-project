import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { date } from '../lib/format';
import { useApi, useCommand, useDebounced, usePolling } from '../lib/hooks';
import { useLiveEvents } from '../lib/liveEvents';
import type { Entity } from '../lib/types';
import { CertificateAttachments } from './CertificateAttachments';
import { mailboxEndpoint, type MailboxStatus } from './PersonalMailboxSettings';
import { Badge, Button, ErrorBox, Modal } from './ui';
import './ProposalEmailEditor.scss';

type Recipient = {
  client_id: string;
  contact_id: string | null;
  label: string;
  email: string;
};

type EmailStatus = {
  id: string;
  to: string;
  subject: string;
  status: string;
  error: string | null;
  created_at: string;
};

const companyCopy = 'info@ogk-chem.ru';
const defaultBody = 'Добрый день!\n\nНаправляю коммерческое предложение во вложении.';
const statuses: Record<string, string> = {
  pending: 'В очереди',
  running: 'Отправляем',
  succeeded: 'Отправлено',
  failed: 'Не отправлено',
};
const errors: Record<string, string> = {
  SMTP_AUTH: 'Почта отклонила вход. Проверьте пароль приложения в настройках.',
  SMTP_REJECTED: 'Почтовый сервер отклонил письмо.',
  SMTP_RESULT_UNKNOWN: 'Проверьте исходящую почту перед повторной отправкой.',
  SMTP_UNAVAILABLE: 'Почтовый сервер недоступен.',
  MAILBOX_CHANGED: 'Подключённая почта изменилась. Подготовьте письмо заново.',
  MAIL_RECIPIENT_CHANGED: 'Адрес получателя изменился. Подготовьте письмо заново.',
  FILE_NOT_READY: 'Вложение ещё не проверено антивирусом.',
  DOCUMENT_STATE: 'КП недоступно для отправки.',
};

function recipientKey(recipient: Recipient) {
  return recipient.contact_id ? `contact:${recipient.contact_id}` : `client:${recipient.client_id}`;
}

export function ProposalEmailEditor({
  proposal,
  requestId,
  onClose,
}: {
  proposal: Entity;
  requestId: string;
  onClose: () => void;
}) {
  const base = `/proposals/${encodeURIComponent(proposal.id)}`;
  const status = useApi<MailboxStatus>(mailboxEndpoint);
  const history = useApi<{ items: EmailStatus[] }>(`${base}/emails`);
  const [search, setSearch] = useState('');
  const q = useDebounced(search.trim(), 250);
  const directory = useApi<{ items: Recipient[]; preferred: Recipient | null }>(
    `${base}/email-recipients?q=${encodeURIComponent(q)}`,
  );
  const [selected, setSelected] = useState<Recipient | null | undefined>();
  const [subject, setSubject] = useState(
    `Коммерческое предложение №${String(proposal.display_number || proposal.number || '')}`.trim(),
  );
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [certificateIds, setCertificateIds] = useState<string[]>([]);
  const [templateError, setTemplateError] = useState<unknown>();
  const [templateBusy, setTemplateBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const command = useCommand();
  const key = selected ? recipientKey(selected) : '';
  const template = useApi<{ body: string | null; source: 'company' | 'contact' | null }>(
    selected
      ? `${base}/email-template?${new URLSearchParams({
          client_id: selected.client_id,
          ...(selected.contact_id ? { contact_id: selected.contact_id } : {}),
        })}`
      : null,
  );
  const body = texts[key] ?? template.data?.body ?? defaultBody;
  const items = directory.data?.items || [];
  const recipients =
    selected && !items.some((item) => recipientKey(item) === key) ? [selected, ...items] : items;
  const pending = history.data?.items.some((item) => ['pending', 'running'].includes(item.status));
  const refreshHistory = history.refresh;
  usePolling(refreshHistory, pending ? 2500 : null);
  useLiveEvents((event) => {
    if (pending && event.kind === 'notification') refreshHistory();
  });

  useEffect(() => {
    if (selected === undefined && !q && directory.data) setSelected(directory.data.preferred);
  }, [selected, q, directory.data]);

  const lockForm = command.busy || command.uncertain || templateBusy;

  async function saveTemplate(contactId: string | null) {
    if (!selected || lockForm) return;
    setTemplateBusy(true);
    setTemplateError(undefined);
    setNotice('');
    try {
      await api(`${base}/email-template`, {
        method: 'PUT',
        body: { client_id: selected.client_id, contact_id: contactId, body },
      });
      template.refresh();
      setNotice(contactId ? 'Шаблон контакта сохранён' : 'Шаблон компании сохранён');
    } catch (issue) {
      setTemplateError(issue);
    } finally {
      setTemplateBusy(false);
    }
  }

  async function send() {
    if (!selected || !status.data?.mailbox || command.busy || templateBusy || !subject.trim())
      return;
    setNotice('');
    try {
      const queued = await command.run<EmailStatus>(`${base}/emails`, {
        client_id: selected.client_id,
        contact_id: selected.contact_id,
        subject,
        body,
        certificate_ids: certificateIds,
      });
      if (queued) {
        setNotice(
          queued.status === 'succeeded' ? 'Письмо отправлено' : 'Письмо добавлено в очередь',
        );
        refreshHistory();
      }
    } catch {
      // useCommand keeps the same idempotency key if the response went missing.
    }
  }

  return (
    <Modal
      title="Отправить КП по почте"
      wide
      onClose={() => !command.busy && !templateBusy && onClose()}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <div className="form-body">
          <ErrorBox
            error={
              command.error ||
              templateError ||
              status.error ||
              directory.error ||
              template.error ||
              history.error
            }
          />
          {status.data && !status.data.mailbox && (
            <p className="info-note">
              Сначала <Link to="/settings?tab=account">подключите свою почту</Link> в настройках
              аккаунта.
            </p>
          )}
          <div className="proposal-email-fields">
            <fieldset disabled={lockForm} className="proposal-email-main">
              <label className="field">
                Отправитель
                <input readOnly value={status.data?.mailbox?.email || ''} />
              </label>
              <label className="field">
                Поиск компании или контакта
                <input
                  type="search"
                  value={search}
                  maxLength={200}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
              <label className="field">
                Кому
                <select
                  required
                  value={key}
                  onChange={(event) => {
                    setSelected(
                      recipients.find((item) => recipientKey(item) === event.target.value) || null,
                    );
                    setNotice('');
                    setTemplateError(undefined);
                  }}
                >
                  <option value="">
                    {directory.loading ? 'Ищем получателей…' : 'Выберите получателя'}
                  </option>
                  {recipients.map((item) => (
                    <option key={recipientKey(item)} value={recipientKey(item)}>
                      {item.label} · {item.email}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                Копия
                <input readOnly value={companyCopy} />
              </label>
              <label className="field">
                Тема
                <input
                  required
                  value={subject}
                  maxLength={250}
                  onChange={(event) => setSubject(event.target.value)}
                />
              </label>
              <label className="field">
                Сопроводительный текст
                <textarea
                  rows={7}
                  maxLength={12000}
                  disabled={!selected}
                  value={body}
                  onChange={(event) => {
                    const value = event.target.value;
                    setTexts((drafts) => ({ ...drafts, [key]: value }));
                  }}
                />
              </label>
              {selected && (
                <div className="inline-actions">
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={template.loading}
                    onClick={() => void saveTemplate(null)}
                  >
                    Сохранить для компании
                  </Button>
                  {selected.contact_id && (
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={template.loading}
                      onClick={() => void saveTemplate(selected.contact_id)}
                    >
                      Сохранить для контакта
                    </Button>
                  )}
                </div>
              )}
            </fieldset>
            <aside className="proposal-email-attachments" aria-label="Вложения письма">
              <strong>Вложения</strong>
              <p>
                {String(proposal.file_name || proposal.number || 'Коммерческое предложение')}.pdf
              </p>
              <CertificateAttachments
                requestId={requestId}
                selectedIds={certificateIds}
                onChange={setCertificateIds}
                disabled={lockForm}
              />
            </aside>
          </div>
          {notice && (
            <p className="info-note" role="status">
              {notice}
            </p>
          )}
          {!!history.data?.items.length && (
            <div className="proposal-email-history">
              <h3>История отправки</h3>
              <ul>
                {history.data.items.map((item) => (
                  <li key={item.id}>
                    <span>
                      {date(item.created_at, true)} · {item.to}
                    </span>
                    <Badge value={statuses[item.status] || item.status} />
                    {item.status === 'failed' && (
                      <span>
                        {errors[item.error || ''] || 'Проверьте настройки и вложения письма.'}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        <div className="modal-footer">
          <Button
            type="button"
            variant="secondary"
            disabled={command.busy || templateBusy}
            onClick={onClose}
          >
            Закрыть
          </Button>
          <Button
            type="submit"
            busy={command.busy}
            disabled={
              !status.data?.mailbox ||
              !selected ||
              !subject.trim() ||
              templateBusy ||
              template.loading
            }
          >
            {command.uncertain ? 'Повторить отправку' : 'Отправить КП'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
