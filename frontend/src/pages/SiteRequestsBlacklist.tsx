import { Ban, Plus, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  Badge,
  Button,
  DataTable,
  Empty,
  ErrorBox,
  Loading,
  Modal,
  Pagination,
} from '../components/ui';
import { date } from '../lib/format';
import { useApi, useCommand, useDebounced } from '../lib/hooks';
import type { Entity, Page } from '../lib/types';

export type MatchedBlacklistEntry = {
  id: string;
  kind: string;
  kind_label: string;
  value: string;
  reason: string;
  version: number;
};

type BlacklistEntryRow = Entity & {
  kind: string;
  kind_label: string;
  value: string;
  normalized_value: string;
  reason: string;
  active: boolean;
  hits_count: number;
  last_hit_at?: string | null;
  created_at: string;
  author_name?: string | null;
  source_site_request_id?: string | null;
  source_site_request_number?: string | null;
  source_counterparty_id?: string | null;
  source_counterparty_name?: string | null;
  removed_at?: string | null;
  removed_by_name?: string | null;
  remove_reason?: string | null;
  version: number;
};

type BlacklistPage = Page<BlacklistEntryRow> & {
  counts: { active: number; archived: number };
  kinds: Record<string, string>;
  can_write: boolean;
};

const REASON_PRESETS = [
  'Не отвечает, спам',
  'Не отвечает, предлагает рекламу и пиар',
  'Не отвечает на звонки, уводит в WhatsApp (спам/реклама)',
  'Бот / массовая рассылка по формам',
];

const KIND_OPTIONS: [string, string][] = [
  ['email', 'Почта / домен (@domain.ru)'],
  ['phone', 'Телефон'],
  ['contact_name', 'Контакт (полное ФИО)'],
  ['company', 'Компания'],
  ['inn', 'ИНН'],
  ['phrase', 'Стоп-фраза в комментарии'],
];

function suggestSpamPhrase(comment?: string | null): string {
  if (!comment) return '';
  const text = comment.toLowerCase();
  const candidates = [
    'напишите в ватсап',
    'пишите в whatsapp',
    'напишите в вацап',
    'пишите в ватсап',
    'напишите мне пожалуйста в ватсапп',
    'напишите в whatsapp',
  ];
  return candidates.find((phrase) => text.includes(phrase)) || '';
}

export function SiteRequestBlacklistDialog({
  siteRequestId,
  version,
  email,
  phone,
  customerName,
  company,
  inn,
  comment,
  onClose,
  onDone,
}: {
  siteRequestId: string;
  version: number;
  email: string;
  phone: string;
  customerName: string;
  company: string;
  inn?: string | null;
  comment?: string | null;
  onClose: () => void;
  onDone: (rejectedOtherCount?: number) => void;
}) {
  const command = useCommand();
  const nameWords = customerName.trim().split(/\s+/).filter(Boolean).length;
  const genericCompany = company.trim().toLowerCase() === 'частное лицо';
  const suggestedPhrase = useMemo(() => suggestSpamPhrase(comment), [comment]);

  const [blockEmail, setBlockEmail] = useState(Boolean(email.trim()));
  const [blockPhone, setBlockPhone] = useState(Boolean(phone.trim()));
  const [blockName, setBlockName] = useState(nameWords >= 2);
  const [blockCompany, setBlockCompany] = useState(Boolean(company.trim()) && !genericCompany);
  const [blockInn, setBlockInn] = useState(Boolean(inn?.trim()));
  const [phrase, setPhrase] = useState('');
  const [reason, setReason] = useState('Не отвечает, предлагает рекламу и пиар');
  const [rejectOther, setRejectOther] = useState(true);

  const anySelected =
    (blockEmail && Boolean(email.trim())) ||
    (blockPhone && Boolean(phone.trim())) ||
    (blockName && Boolean(customerName.trim())) ||
    (blockCompany && Boolean(company.trim())) ||
    (blockInn && Boolean(inn?.trim())) ||
    phrase.trim().length >= 4;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!anySelected || reason.trim().length < 3) return;
    try {
      const result = await command.run<{ rejected_other_count?: number }>(
        `/site-requests/${siteRequestId}/blacklist`,
        {
          version,
          block_email: blockEmail,
          block_phone: blockPhone,
          block_name: blockName,
          block_company: blockCompany,
          block_inn: blockInn,
          phrase: phrase.trim() || null,
          reason: reason.trim(),
          reject_matching_open: rejectOther,
        },
        'POST',
        true,
      );
      if (result) onDone(result.rejected_other_count);
    } catch {
      /* ErrorBox renders API error */
    }
  }

  return (
    <Modal title="Добавить в чёрный список" wide onClose={onClose}>
      <form onSubmit={(e) => void submit(e)}>
        <div className="form-body">
          <p className="muted">
            Новые заявки с сайта с отмеченными контактами или стоп-фразой будут автоматически
            отклоняться без уведомлений и задач менеджерам. При необходимости блокировку всегда
            можно снять.
          </p>
          <ErrorBox error={command.error} />

          <fieldset className="blacklist-checks">
            <legend>Что заблокировать из этой заявки</legend>
            {email.trim() && (
              <label className="blacklist-check">
                <input
                  type="checkbox"
                  checked={blockEmail}
                  onChange={(e) => setBlockEmail(e.target.checked)}
                />
                <span>
                  <strong>Почта:</strong> {email}
                </span>
              </label>
            )}
            {phone.trim() && (
              <label className="blacklist-check">
                <input
                  type="checkbox"
                  checked={blockPhone}
                  onChange={(e) => setBlockPhone(e.target.checked)}
                />
                <span>
                  <strong>Телефон:</strong> {phone}
                </span>
              </label>
            )}
            {customerName.trim() && (
              <label className="blacklist-check">
                <input
                  type="checkbox"
                  checked={blockName}
                  onChange={(e) => setBlockName(e.target.checked)}
                />
                <span>
                  <strong>Контакт (ФИО):</strong> {customerName}
                  {nameWords < 2 && (
                    <small>
                      Указано только имя без фамилии — отмечайте, только если нужно блокировать всех
                      с таким именем.
                    </small>
                  )}
                </span>
              </label>
            )}
            {company.trim() && (
              <label className="blacklist-check">
                <input
                  type="checkbox"
                  checked={blockCompany}
                  onChange={(e) => setBlockCompany(e.target.checked)}
                />
                <span>
                  <strong>Компания:</strong> {company}
                  {genericCompany && (
                    <small>Общее значение «Частное лицо» лучше не блокировать.</small>
                  )}
                </span>
              </label>
            )}
            {inn?.trim() && (
              <label className="blacklist-check">
                <input
                  type="checkbox"
                  checked={blockInn}
                  onChange={(e) => setBlockInn(e.target.checked)}
                />
                <span>
                  <strong>ИНН:</strong> {inn}
                </span>
              </label>
            )}
          </fieldset>

          <label className="field">
            Стоп-фраза из комментария (необязательно, от 4 символов)
            <input
              value={phrase}
              placeholder="Например: напишите в ватсап"
              onChange={(e) => setPhrase(e.target.value)}
              maxLength={254}
            />
            {suggestedPhrase && phrase !== suggestedPhrase && (
              <small>
                Обнаружена спам-фраза в комментарии:{' '}
                <button
                  type="button"
                  className="link-button"
                  onClick={() => setPhrase(suggestedPhrase)}
                >
                  подставить «{suggestedPhrase}»
                </button>
              </small>
            )}
          </label>

          <div className="field">
            <span>Быстрая причина</span>
            <div className="blacklist-presets">
              {REASON_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={`chip-button ${reason === preset ? 'active' : ''}`}
                  onClick={() => setReason(preset)}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>

          <label className="field">
            Причина блокировки
            <textarea
              required
              minLength={3}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>

          <label className="blacklist-check">
            <input
              type="checkbox"
              checked={rejectOther}
              onChange={(e) => setRejectOther(e.target.checked)}
            />
            <span>
              Сразу отклонить другие открытые заявки с сайта, совпадающие с этими правилами
            </span>
          </label>
        </div>

        <div className="modal-footer">
          <Button type="button" variant="secondary" onClick={onClose}>
            Отмена
          </Button>
          <Button
            type="submit"
            variant="danger"
            busy={command.busy}
            disabled={!anySelected || reason.trim().length < 3}
          >
            <Ban size={15} /> В чёрный список и отклонить
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function SiteRequestUnblacklistDialog({
  siteRequestId,
  version,
  number,
  status,
  matched,
  onClose,
  onDone,
}: {
  siteRequestId: string;
  version: number;
  number: string;
  status: string;
  matched: MatchedBlacklistEntry[];
  onClose: () => void;
  onDone: () => void;
}) {
  const command = useCommand();
  const [reopen, setReopen] = useState(status === 'rejected');
  const [reason, setReason] = useState('Ошибочная блокировка, реальный клиент');

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    try {
      const result = await command.run(
        `/site-requests/${siteRequestId}/unblacklist`,
        { version, reopen, reason: reason.trim() || null },
        'POST',
        true,
      );
      if (result) onDone();
    } catch {
      /* ErrorBox handles errors */
    }
  }

  return (
    <Modal title={`Убрать из чёрного списка · ${number}`} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)}>
        <div className="form-body">
          <ErrorBox error={command.error} />
          {matched.length > 0 && (
            <div>
              <p className="muted">Будут отключены сработавшие правила чёрного списка:</p>
              <ul className="blacklist-matched-list">
                {matched.map((item) => (
                  <li key={item.id}>
                    <strong>{item.kind_label}:</strong> {item.value} — {item.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {status === 'rejected' && (
            <label className="blacklist-check">
              <input
                type="checkbox"
                checked={reopen}
                onChange={(e) => setReopen(e.target.checked)}
              />
              <span>Вернуть заявку {number} в статус «Новая» для обработки</span>
            </label>
          )}
          <label className="field">
            Комментарий
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} />
          </label>
        </div>
        <div className="modal-footer">
          <Button type="button" variant="secondary" onClick={onClose}>
            Отмена
          </Button>
          <Button type="submit" busy={command.busy}>
            <ShieldCheck size={15} /> Разблокировать
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function SiteBlacklistPanel({ onChanged }: { onChanged?: () => void }) {
  const [active, setActive] = useState(true);
  const [kind, setKind] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<BlacklistEntryRow>();
  const [newKind, setNewKind] = useState('email');
  const [newValue, setNewValue] = useState('');
  const [newReason, setNewReason] = useState('Не отвечает, предлагает рекламу и пиар');
  const [rejectOpen, setRejectOpen] = useState(true);
  const [notice, setNotice] = useState('');

  const debounced = useDebounced(q);
  const command = useCommand();
  const list = useApi<BlacklistPage>(
    `/site-requests/blacklist?active=${active}&page=${page}&page_size=25&q=${encodeURIComponent(debounced)}${kind ? `&kind=${kind}` : ''}`,
  );

  async function addEntry(event: React.FormEvent) {
    event.preventDefault();
    try {
      const result = await command.run<{ rejected_open_requests?: number; value: string }>(
        '/site-requests/blacklist',
        {
          kind: newKind,
          value: newValue.trim(),
          reason: newReason.trim(),
          reject_open_requests: rejectOpen,
        },
        'POST',
        true,
      );
      if (result) {
        setCreating(false);
        setNewValue('');
        setNotice(
          `Правило «${result.value}» добавлено в чёрный список.` +
            (result.rejected_open_requests
              ? ` Автоматически отклонено открытых заявок: ${result.rejected_open_requests}.`
              : ''),
        );
        list.refresh();
        onChanged?.();
      }
    } catch {
      /* ErrorBox shows error */
    }
  }

  async function confirmRemove() {
    if (!removing) return;
    try {
      const result = await command.run(
        `/site-requests/blacklist/${removing.id}/remove`,
        { version: removing.version, reason: 'Убрано сотрудником из реестра ЧС' },
        'POST',
        true,
      );
      if (result) {
        setRemoving(undefined);
        setNotice(`Запись «${removing.value}» убрана из чёрного списка.`);
        list.refresh();
        onChanged?.();
      }
    } catch {
      /* ErrorBox shows error */
    }
  }

  return (
    <div className="panel site-request-list">
      <div
        className="site-request-statuses"
        role="group"
        aria-label="Состояние правил чёрного списка"
      >
        <button
          type="button"
          aria-pressed={active}
          onClick={() => {
            setActive(true);
            setPage(1);
          }}
        >
          Действующие
          {Boolean(list.data?.counts.active) && <span>{list.data?.counts.active}</span>}
        </button>
        <button
          type="button"
          aria-pressed={!active}
          onClick={() => {
            setActive(false);
            setPage(1);
          }}
        >
          Убранные
          {Boolean(list.data?.counts.archived) && <span>{list.data?.counts.archived}</span>}
        </button>
      </div>

      <div className="request-toolbar">
        <div className="search-input">
          <Search size={17} />
          <input
            aria-label="Поиск в чёрном списке"
            placeholder="Почта, телефон, ФИО, компания, стоп-фраза…"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(1);
            }}
          />
        </div>
        <select
          aria-label="Тип правила чёрного списка"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
            setPage(1);
          }}
        >
          <option value="">Все типы правил</option>
          {KIND_OPTIONS.map(([val, label]) => (
            <option key={val} value={val}>
              {label}
            </option>
          ))}
        </select>
        {list.data?.can_write && (
          <Button
            onClick={() => {
              command.setError(undefined);
              setCreating(true);
            }}
          >
            <Plus size={15} /> Добавить в чёрный список
          </Button>
        )}
      </div>

      {notice && (
        <p className="info-note blacklist-notice" role="status">
          {notice}
        </p>
      )}
      <ErrorBox
        error={list.error || (!creating && !removing ? command.error : undefined)}
        retry={list.refresh}
      />

      {list.loading ? (
        <Loading />
      ) : (
        <>
          <DataTable<BlacklistEntryRow>
            cardsOnMobile
            rows={list.data?.items || []}
            empty={
              <Empty
                compact
                title={active ? 'Чёрный список пока пуст' : 'Убранных записей нет'}
                description="Добавляйте спам-контакты прямо из карточки заявки с сайта или кнопкой «Добавить в чёрный список»."
              />
            }
            columns={[
              {
                key: 'kind_label',
                label: 'Тип',
                render: (row) => <Badge value={row.kind_label} tone="gray" />,
              },
              {
                key: 'value',
                label: 'Значение',
                render: (row) => <strong>{row.value}</strong>,
              },
              { key: 'reason', label: 'Причина' },
              {
                key: 'hits_count',
                label: 'Срабатываний',
                render: (row) => (
                  <span className="stacked">
                    <strong>{row.hits_count}</strong>
                    {row.last_hit_at && <small>посл. {date(row.last_hit_at, true)}</small>}
                  </span>
                ),
              },
              {
                key: 'created_at',
                label: 'Добавлено',
                render: (row) => (
                  <span className="stacked">
                    <span>{date(row.created_at, true)}</span>
                    <small>
                      {[
                        row.author_name,
                        row.source_site_request_number &&
                          `заявка ${row.source_site_request_number}`,
                        row.source_counterparty_name,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </small>
                  </span>
                ),
              },
              ...(active && list.data?.can_write
                ? [
                    {
                      key: 'actions',
                      label: '',
                      sortable: false,
                      render: (row: BlacklistEntryRow) => (
                        <Button
                          variant="ghost"
                          onClick={() => {
                            command.setError(undefined);
                            setRemoving(row);
                          }}
                        >
                          <Trash2 size={14} /> Убрать
                        </Button>
                      ),
                    },
                  ]
                : []),
            ]}
          />
          <Pagination page={page} total={Number(list.data?.total || 0)} onChange={setPage} />
        </>
      )}

      {creating && (
        <Modal title="Новое правило чёрного списка" onClose={() => setCreating(false)}>
          <form onSubmit={(e) => void addEntry(e)}>
            <div className="form-body">
              <ErrorBox error={command.error} />
              <label className="field">
                Тип блокировки
                <select value={newKind} onChange={(e) => setNewKind(e.target.value)}>
                  {KIND_OPTIONS.map(([val, label]) => (
                    <option key={val} value={val}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                Значение
                <input
                  required
                  value={newValue}
                  placeholder={
                    newKind === 'email'
                      ? 'spam@mail.ru или @spam-domain.ru'
                      : newKind === 'phone'
                        ? '+7 902 750-46-09'
                        : newKind === 'contact_name'
                          ? 'Иванова Анна Сергеевна'
                          : newKind === 'phrase'
                            ? 'напишите в ватсап'
                            : 'Введите значение'
                  }
                  onChange={(e) => setNewValue(e.target.value)}
                />
              </label>
              <div className="field">
                <span>Быстрая причина</span>
                <div className="blacklist-presets">
                  {REASON_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`chip-button ${newReason === preset ? 'active' : ''}`}
                      onClick={() => setNewReason(preset)}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>
              <label className="field">
                Причина
                <textarea
                  required
                  minLength={3}
                  rows={3}
                  value={newReason}
                  onChange={(e) => setNewReason(e.target.value)}
                />
              </label>
              <label className="blacklist-check">
                <input
                  type="checkbox"
                  checked={rejectOpen}
                  onChange={(e) => setRejectOpen(e.target.checked)}
                />
                <span>Сразу отклонить открытые заявки с сайта, попадающие под это правило</span>
              </label>
            </div>
            <div className="modal-footer">
              <Button type="button" variant="secondary" onClick={() => setCreating(false)}>
                Отмена
              </Button>
              <Button type="submit" variant="danger" busy={command.busy}>
                <Ban size={15} /> Добавить в чёрный список
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {removing && (
        <Modal title="Убрать из чёрного списка" onClose={() => setRemoving(undefined)}>
          <div className="form-body">
            <ErrorBox error={command.error} />
            <p>
              Отключить блокировку <strong>{removing.kind_label}</strong>:{' '}
              <strong>«{removing.value}»</strong>? Новые заявки с этими данными снова будут
              поступать в очередь.
            </p>
          </div>
          <div className="modal-footer">
            <Button type="button" variant="secondary" onClick={() => setRemoving(undefined)}>
              Отмена
            </Button>
            <Button type="button" busy={command.busy} onClick={() => void confirmRemove()}>
              Убрать из чёрного списка
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}
