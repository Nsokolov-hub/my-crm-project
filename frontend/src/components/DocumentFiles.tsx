import { Download, ExternalLink } from 'lucide-react';
import { useState } from 'react';
import { download } from '../lib/api';
import type { Entity } from '../lib/types';
import { Button, ErrorBox } from './ui';

export function DocumentFiles({ row }: { row: Entity }) {
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState<unknown>();
  const endpoint = `/documents/${encodeURIComponent(row.id)}/file`;

  async function save(format: string) {
    setPending(format);
    setError(undefined);
    try {
      await download(
        `${endpoint}?format=${format}`,
        `${String(row.file_name || row.number)}.${format}`,
      );
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(undefined);
    }
  }

  return (
    <div>
      <div className="inline-actions compact">
        <a
          className="button ghost"
          href={`/api/v1${endpoint}?format=pdf&inline=true`}
          target="_blank"
          rel="noopener noreferrer"
        >
          <ExternalLink size={14} aria-hidden="true" />
          Открыть PDF
        </a>
        {['pdf', 'xlsx'].map((format) => (
          <Button
            key={format}
            variant="ghost"
            busy={pending === format}
            disabled={Boolean(pending)}
            onClick={() => void save(format)}
          >
            <Download size={14} aria-hidden="true" />
            Скачать {format.toUpperCase()}
          </Button>
        ))}
      </div>
      <ErrorBox error={error} />
    </div>
  );
}
