import { Download, Search, Upload } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useAuth } from '../app/Auth';
import { CertificateStatus, type CertificateRow } from '../components/CertificateAttachments';
import {
  Button,
  DataTable,
  Empty,
  ErrorBox,
  Loading,
  Modal,
  PageHeading,
  Pagination,
  Section,
} from '../components/ui';
import { download } from '../lib/api';
import { date } from '../lib/format';
import { useApi, useCommand, useDebounced, usePolling } from '../lib/hooks';
import type { Page } from '../lib/types';

const PAGE_SIZE = 25;
const BATCH_SIZE = 25 * 1024 * 1024;

function CertificateUpload({
  onClose,
  onUploaded,
}: {
  onClose: () => void;
  onUploaded: (result: { added: number; duplicates: number }) => void;
}) {
  const [files, setFiles] = useState<File[]>([]);
  const upload = useCommand();
  const form = useMemo(() => {
    const data = new FormData();
    files.forEach((file) => data.append('files', file));
    return data;
  }, [files]);
  const tooLarge =
    files.length > 100 || files.reduce((total, file) => total + file.size, 0) > BATCH_SIZE;

  async function save() {
    try {
      const result = await upload.run<{ added: number; duplicates: number }>(
        '/certificates/batch',
        form,
      );
      if (result) onUploaded(result);
    } catch {
      /* ErrorBox displays the failure. */
    }
  }

  return (
    <Modal
      title="Загрузить сертификаты PDF"
      onClose={() => !upload.busy && !upload.uncertain && onClose()}
    >
      <form
        className="form-body certificate-upload"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="field">
          PDF-файлы
          <input
            type="file"
            accept=".pdf,application/pdf"
            multiple
            disabled={upload.busy || upload.uncertain}
            onChange={(event) => setFiles(Array.from(event.target.files || []))}
          />
        </label>
        <p>
          Укажите артикул в имени каждого PDF. Например, «ABC-123.pdf» или «Сертификат_ABC-123.pdf».
        </p>
        <ErrorBox error={upload.error} />
        {tooLarge && (
          <p className="field-error">Выберите до 100 файлов общей ёмкостью до 25 МиБ.</p>
        )}
        {files.length > 0 && !tooLarge && <p>Выбрано файлов: {files.length}</p>}
        <div className="inline-actions">
          <Button type="submit" disabled={!files.length || tooLarge} busy={upload.busy}>
            <Upload size={16} /> {upload.uncertain ? 'Повторить загрузку' : 'Загрузить пакет'}
          </Button>
          {upload.uncertain && (
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                void upload.reconcile().then(onClose).catch(upload.setError);
              }}
            >
              Проверить результат
            </Button>
          )}
        </div>
      </form>
    </Modal>
  );
}

export function Certificates() {
  const auth = useAuth();
  const canRead = auth.can('catalog.read');
  const canDownload = auth.can('exports.download');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [uploading, setUploading] = useState(false);
  const [downloading, setDownloading] = useState<string>();
  const [downloadError, setDownloadError] = useState<unknown>();
  const [notice, setNotice] = useState('');
  const debounced = useDebounced(query);
  const list = useApi<Page<CertificateRow>>(
    canRead
      ? '/certificates?page_size=' +
          PAGE_SIZE +
          '&page=' +
          page +
          '&q=' +
          encodeURIComponent(debounced)
      : null,
  );
  const rows = list.data?.items || [];
  usePolling(list.refresh, rows.some((row) => row.status === 'quarantined') ? 5000 : null);

  async function save(row: CertificateRow) {
    setDownloadError(undefined);
    setDownloading(row.id);
    try {
      await download('/files/' + encodeURIComponent(row.id) + '/download', row.name);
    } catch (issue) {
      setDownloadError(issue);
    } finally {
      setDownloading(undefined);
    }
  }

  if (!canRead) return <p className="info-note">Нет доступа к реестру сертификатов.</p>;

  return (
    <>
      <PageHeading
        title="Сертификаты"
        actions={
          auth.can('files.upload') && (
            <Button type="button" onClick={() => setUploading(true)}>
              <Upload size={18} /> Загрузить новые сертификаты
            </Button>
          )
        }
      />
      {notice && (
        <p className="info-note" role="status">
          {notice}
        </p>
      )}
      <Section title="Реестр сертификатов">
        <div className="filter-bar">
          <label className="search-input">
            <Search size={16} />
            <input
              value={query}
              aria-label="Поиск сертификата по артикулу или имени файла"
              placeholder="Поиск по артикулу или имени файла"
              maxLength={250}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(1);
              }}
            />
          </label>
        </div>
        <ErrorBox error={list.error || downloadError} />
        {list.loading ? (
          <Loading />
        ) : rows.length ? (
          <DataTable
            rows={rows}
            columns={[
              { key: 'article', label: 'Артикул' },
              { key: 'name', label: 'PDF' },
              {
                key: 'status',
                label: 'Проверка',
                render: (row) => <CertificateStatus status={row.status} />,
              },
              { key: 'created_at', label: 'Загружен', render: (row) => date(row.created_at, true) },
              ...(canDownload
                ? [
                    {
                      key: 'download',
                      label: 'Файл',
                      sortable: false,
                      render: (row: CertificateRow) => (
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={row.status !== 'clean' || Boolean(downloading)}
                          busy={downloading === row.id}
                          aria-label={'Скачать ' + row.name}
                          onClick={() => void save(row)}
                        >
                          <Download size={16} /> Скачать
                        </Button>
                      ),
                    },
                  ]
                : []),
            ]}
          />
        ) : (
          !list.error && (
            <Empty
              title={debounced ? 'Сертификаты не найдены' : 'Сертификаты ещё не загружены'}
              description="Указывайте артикул в имени PDF, чтобы связать сертификат с квотами."
            />
          )
        )}
        {Boolean(list.data?.total) && (
          <Pagination
            page={page}
            total={list.data?.total ?? 0}
            pageSize={PAGE_SIZE}
            onChange={setPage}
          />
        )}
      </Section>
      {uploading && (
        <CertificateUpload
          onClose={() => setUploading(false)}
          onUploaded={({ added, duplicates }) => {
            setUploading(false);
            setNotice(
              'Добавлено: ' +
                added +
                '. ' +
                (duplicates ? 'Уже были в реестре: ' + duplicates + '. ' : '') +
                (added ? 'Новые файлы проверяются антивирусом.' : ''),
            );
            setPage(1);
            list.refresh();
          }}
        />
      )}
    </>
  );
}
