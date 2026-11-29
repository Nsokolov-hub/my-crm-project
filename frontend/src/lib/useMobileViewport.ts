import { useSyncExternalStore } from 'react';

const media = '(width < 768px)';

function subscribe(listener: () => void) {
  const query = window.matchMedia?.(media);
  query?.addEventListener?.('change', listener);
  return () => query?.removeEventListener?.('change', listener);
}

function isMobile() {
  return window.matchMedia?.(media).matches ?? false;
}

export function useMobileViewport() {
  return useSyncExternalStore(subscribe, isMobile);
}
