export function scopedPreferenceKey(accountId: string, key: string) {
  return `crm:preferences:${encodeURIComponent(accountId)}:${key}`;
}

export function clearLegacyPreferences() {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (
        key?.startsWith('filters:') ||
        key?.startsWith('report:') ||
        key === 'tasks:view' ||
        key === 'supplier-orders:statuses'
      ) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Settings last until the page closes when storage is unavailable.
  }
}
