import { Download, FileBadge } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../app/Auth';
import { download } from '../lib/api';
import { useApi, usePolling } from '../lib/hooks';
import type { Entity, Page } from '../lib/types';
import { Badge, Button, ErrorBox, Loading, Modal } from './ui';
import '../styles/certificates.scss';

export type CertificateRow = Entity & {
  article: string;
  name: string;
  size: number;
  status: 'quarantined' | 'clean' | 'infected' | 'scan_failed';
};

const statusLabel = {
  quarantined: 'На проверке',
  clean: 'Проверен',
  infected: 'Заблокирован',
  scan_failed: 'Ошибка проверки',
} as const;

export function CertificateStatus({ status }: { status: CertificateRow['status'] }) {
  return (
    <Badge
      value={statusLabel[status]}
      tone={status === 'clean' ? 'green' : status === 'quarantined' ? 'amber' : 'red'}
    />
  );
}

function useRequestCertificates(requestId: string | null, refreshKey?: number) {
  const result = useApi<Page<CertificateRow>>(
    requestId ? '/requests/' + encodeURIComponent(requestId) + '/certificates' : null,
  );
  const previous = useRef(refreshKey);
  const items = result.data?.items || [];
  const { refresh } = result;
  useEffect(() => {
    if (refreshKey !== previous.current && requestId) refresh();
    previous.current = refreshKey;
  }, [refreshKey, refresh, requestId]);
  usePolling(refresh, items.some((item) => item.status === 'quarantined') ? 5000 : null);
  return { ...result, items };
}

export function RequestCertificatesButton({
  requestId,
  refreshKey,
}: {
  requestId: string;
  refreshKey: number;
}) {
  const auth = useAuth();
  const canDownload = auth.can('exports.download');
  const list = useRequestCertificates(canDownload ? requestId : null, refreshKey);
  const [open, setOpen] = useState(false);
  const [downloading, setDownloading] = useState<string>();
  const [error, setError] = useState<unknown>();
  const ready = list.items.some((item) => item.status === 'clean');
  const endpoint = '/requests/' + encodeURIComponent(requestId) + '/certificates';

  async function saveFile(target: string, name: string) {
    setError(undefined);
    setDownloading(target);
    try {
      await download(endpoint + '/' + target, name);
    } catch (issue) {
      setError(issue);
    } finally {
      setDownloading(undefined);
    }
  }

  return (
    <>
      {canDownload && list.items.length > 0 && (
        <Button type="button" variant="secondary" onClick={() => setOpen(true)}>
          <FileBadge size={16} /> Выгрузить сертификаты
        </Button>
      )}
      {open && canDownload && (
        <Modal title="Сертификаты по квотам заявки" onClose={() => setOpen(false)} wide>
          <div className="form-body">
            <ErrorBox error={error || list.error} />
            <Button
              type="button"
              disabled={!ready || Boolean(downloading)}
              busy={downloading === 'archive'}
              onClick={() => void saveFile('archive', 'Сертификаты.zip')}
            >
              <Download size={16} /> Скачать все проверенные ZIP
            </Button>
            <ul className="certificate-list">
              {list.items.map((row) => (
                <li key={row.id}>
                  <div className="certificate-label">
                    <strong>{row.name}</strong>
                    <small>{row.article}</small>
                  </div>
                  <CertificateStatus status={row.status} />
                  <Button
                    type="button"
                    variant="secondary"
                    aria-label={'Скачать ' + row.name}
                    disabled={row.status !== 'clean' || Boolean(downloading)}
                    busy={downloading === encodeURIComponent(row.id) + '/download'}
                    onClick={() =>
                      void saveFile(encodeURIComponent(row.id) + '/download', row.name)
                    }
                  >
                    <Download size={16} /> Скачать
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        </Modal>
      )}
    </>
  );
}

export function CertificateAttachments({
  requestId,
  selectedIds,
  onChange,
  disabled,
}: {
  requestId: string;
  selectedIds: string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
}) {
  const auth = useAuth();
  const [enabled, setEnabled] = useState(selectedIds.length > 0);
  const canDownload = auth.can('exports.download');
  const list = useRequestCertificates(enabled && canDownload ? requestId : null);
  const availableIds = list.items.filter((row) => row.status === 'clean').map((row) => row.id);
  const allSelected =
    availableIds.length > 0 && availableIds.every((id) => selectedIds.includes(id));

  return (
    <fieldset className="certificate-picker" disabled={disabled || !canDownload}>
      <legend>Сертификаты</legend>
      <label className="certificate-choice">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => {
            setEnabled(event.target.checked);
            if (!event.target.checked) onChange([]);
          }}
        />
        Приложить сертификаты
      </label>
      {enabled && (
        <>
          <ErrorBox error={list.error} />
          {list.loading && <Loading />}
          {!list.loading && !list.error && list.items.length === 0 && (
            <p className="muted">У артикулов из квот этой заявки пока нет сертификатов.</p>
          )}
          {list.items.length > 0 && (
            <>
              <Button
                variant="secondary"
                type="button"
                disabled={!availableIds.length || availableIds.length > 100}
                onClick={() => onChange(allSelected ? [] : availableIds)}
              >
                {allSelected ? 'Снять выбор' : 'Выбрать все проверенные'}
              </Button>
              <ul className="certificate-list">
                {list.items.map((row) => (
                  <li key={row.id}>
                    <label className="certificate-choice">
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(row.id)}
                        disabled={
                          row.status !== 'clean' ||
                          (!selectedIds.includes(row.id) && selectedIds.length >= 100)
                        }
                        onChange={(event) =>
                          onChange(
                            event.target.checked
                              ? [...selectedIds, row.id]
                              : selectedIds.filter((id) => id !== row.id),
                          )
                        }
                      />
                      <span className="certificate-label">
                        <strong>{row.name}</strong>
                        <small>{row.article}</small>
                      </span>
                    </label>
                    {row.status !== 'clean' && <CertificateStatus status={row.status} />}
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </fieldset>
  );
}
