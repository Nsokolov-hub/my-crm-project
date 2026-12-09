import { z } from 'zod';
import { phoneError } from './Form';

export function PhoneLinks({ value }: { value: unknown }) {
  if (typeof value !== 'string' || !value.trim()) return '—';
  return (
    <span className="contact-actions">
      {value
        .replace(/[,;]\s*((?:доб\.?|вн\.?|ext\.?|x|#)\s*\d{1,6})/gi, ' $1')
        .split(/[,;]/)
        .map((part) => part.trim())
        .filter(Boolean)
        .map((number, index) => {
          if (phoneError(number)) return <span key={`${number}-${index}`}>{number}</span>;
          const extension = number.match(/\s*(?:доб\.?|вн\.?|ext\.?|x|#)\s*(\d{1,6})\s*$/i);
          const base = extension ? number.slice(0, extension.index) : number;
          const digits = `${base.startsWith('+') ? '+' : ''}${base.replace(/\D/g, '')}`;
          const href = `tel:${digits}${extension ? `;ext=${extension[1]}` : ''}`;
          return (
            <a className="text-link" key={`${number}-${index}`} href={href}>
              {number}
            </a>
          );
        })}
    </span>
  );
}

export function EmailLink({ value }: { value: unknown }) {
  const address = typeof value === 'string' ? value.trim() : '';
  if (!z.email().safeParse(address).success) return address || '—';
  return (
    <a className="text-link" href={`mailto:${encodeURIComponent(address).replace('%40', '@')}`}>
      {address}
    </a>
  );
}
