import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from 'lucide-react';
import { CasHint } from './QuoteChoices';
import { quotePreview } from '../../lib/api';
import { Button, ErrorBox, Loading } from '../ui';
import type { AssistantQuoteDocument, AssistantQuoteRow } from './quoteTypes';

export function QuotePreview({
  document,
  page,
  setPage,
}: {
  document: AssistantQuoteDocument;
  page: number;
  setPage: (page: number) => void;
}) {
  const [scale, setScale] = useState(100);
  const [preview, setPreview] = useState<{ url?: string; text?: string; pages: number }>();
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    const control = new AbortController();
    let url: string | undefined;
    quotePreview(document.file_id, page, control.signal)
      .then(async ({ blob, pages }) => {
        const text = blob.type.startsWith('text/') ? await blob.text() : undefined;
        if (control.signal.aborted) return;
        if (text === undefined) url = URL.createObjectURL(blob);
        setPreview({ url, text, pages });
      })
      .catch((reason) => {
        if (!control.signal.aborted) setError(reason);
      });
    return () => {
      control.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [document.file_id, page]);
  return (
    <aside className="source-preview" aria-label="Исходник предложения">
      <div className="inline-actions">
        {preview && preview.pages > 1 && (
          <>
            <Button
              variant="ghost"
              type="button"
              aria-label="Предыдущая страница"
              disabled={page === 1}
              onClick={() => setPage(page - 1)}
            >
              <ChevronLeft size={16} />
            </Button>
            {page} / {preview.pages}
            <Button
              variant="ghost"
              type="button"
              aria-label="Следующая страница"
              disabled={page >= preview.pages}
              onClick={() => setPage(page + 1)}
            >
              <ChevronRight size={16} />
            </Button>
          </>
        )}
        <Button
          type="button"
          variant="ghost"
          aria-label="Уменьшить исходник"
          disabled={scale <= 50}
          onClick={() => setScale(scale - 25)}
        >
          <ZoomOut size={16} />
        </Button>
        {scale}%
        <Button
          type="button"
          variant="ghost"
          aria-label="Увеличить исходник"
          disabled={scale >= 400}
          onClick={() => setScale(scale + 25)}
        >
          <ZoomIn size={16} />
        </Button>
      </div>
      <div className="source-scroll">
        {!preview && !error ? <Loading /> : null}
        <ErrorBox error={error} />
        {preview?.url ? (
          <img
            src={preview.url}
            style={{ width: scale + '%', maxWidth: 'none' }}
            alt={document.filename}
          />
        ) : (
          <pre style={{ fontSize: scale + '%' }}>{preview?.text}</pre>
        )}
      </div>
    </aside>
  );
}
export function temperature(item?: AssistantQuoteRow) {
  return (item?.storage_temperature || item?.catalog_temperature || '—')
    .replace(/комнатн[а-я]*\s*температур[а-я]*/i, 'комн.')
    .replace(/градус[а-я]*/i, '°');
}
export function priced(row: AssistantQuoteRow) {
  return row.unit_price != null && /^\d+(?:[.,]\d+)?$/.test(String(row.unit_price).trim());
}
const headers = [
  'Артикул',
  'Производитель',
  'Фасовка',
  'Кол-во',
  'Цена',
  'Вал.',
  'Срок',
  'Группа',
  't °C',
  'Опасность',
];
export function OfferRows({
  document,
  price,
}: {
  document: AssistantQuoteDocument;
  price: (item: AssistantQuoteRow) => string;
}) {
  const [page, setPage] = useState(1);
  function changePage(n: number) {
    setPage(n);
  }
  return (
    <div className="review-split">
      <QuotePreview
        key={document.file_id + page}
        document={document}
        page={page}
        setPage={changePage}
      />
      <div className="offer-grid">
        <div className="offer-line offer-header">
          {headers.map((k) => (
            <span key={k}>{k}</span>
          ))}
        </div>
        {document.items.map((item, i) => (
          <details
            key={i}
            className="offer-details"
            open={
              (priced(item) && item.price_basis !== 'package') ||
              Boolean(
                item.cas &&
                (!(item.product_group || item.catalog_group) ||
                  !(item.storage_temperature || item.catalog_temperature) ||
                  !(item.transport_hazard || item.catalog_hazard)),
              )
            }
          >
            <summary
              className="offer-line"
              onClick={() => {
                if (item.page && item.page !== page) changePage(item.page);
              }}
            >
              {[
                item.article || item.name,
                item.manufacturer,
                item.packaging,
                item.quantity,
                item.unit_price ?? 'Нет цены',
                item.currency,
                item.lead_time_min_days != null &&
                item.lead_time_max_days != null &&
                item.lead_time_min_days !== item.lead_time_max_days
                  ? `${item.lead_time_min_days}–${item.lead_time_max_days} дн.`
                  : item.delivery_days != null
                    ? item.delivery_days + ' дн.'
                    : item.lead_time,
                item.product_group || item.catalog_group,
                temperature(item),
                item.transport_hazard || item.catalog_hazard,
              ].map((field, j) => (
                <span
                  key={j}
                  data-label={headers[j]}
                  title={String(field ?? '')}
                  className={j === 4 && !priced(item) ? 'field-error' : ''}
                >
                  {field || (field === 0 ? '0' : '—')}
                </span>
              ))}
            </summary>
            <div>
              {[item.name, item.cas, item.packaging, item.page ? 'стр. ' + item.page : null]
                .filter(Boolean)
                .join(' · ')}
              {item.sheet && (
                <span>
                  {' '}
                  · Лист {item.sheet}
                  {item.row ? `, строка ${item.row}` : ''}
                </span>
              )}
              <br />
              <span>{price(item)}</span>
              {item.lead_time && <span> · Срок по КП {item.lead_time}</span>}
              {item.manufacturer_source === 'supplier' && (
                <span> · Собственный бренд поставщика</span>
              )}
              {item.manufacturer_source === 'catalog' && <span> · Производитель из каталога</span>}
              {item.cas_raw && item.cas_raw !== item.cas && (
                <span> · CAS в исходнике: {item.cas_raw}</span>
              )}
              {item.name_ru && <span> · Перевод: {item.name_ru}</span>}
              {item.purity && <span> · Чистота / концентрация: {item.purity}</span>}
              {item.supplier_article && <span> · Артикул поставщика: {item.supplier_article}</span>}
              {item.line_total && (
                <span>
                  {' '}
                  · Сумма по КП: {item.line_total} {item.currency || ''}
                </span>
              )}
              {item.notes && <span> · {item.notes}</span>}
              {!!item.warnings?.length && (
                <ul className="assistant-quote-warnings">
                  {item.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              )}
              <CasHint
                cas={item.cas || ''}
                details={{
                  storage_temperature: item.storage_temperature || item.catalog_temperature || '',
                  transport_hazard: item.transport_hazard || item.catalog_hazard || '',
                  product_group: item.product_group || item.catalog_group || '',
                }}
              />
              {!priced(item) && ' · Цену можно внести вручную'}
              {item.price_basis !== 'package' && priced(item) && ' · Сверьте цену за фасовку'}
            </div>
          </details>
        ))}
        {!document.items.length && <p>В этом КП нет позиций.</p>}
      </div>
    </div>
  );
}
