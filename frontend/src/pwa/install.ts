import { useSyncExternalStore } from 'react';

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
}

let promptEvent: InstallPromptEvent | undefined;
let installed = false;
let listening = false;
const listeners = new Set<() => void>();
const standaloneQuery = '(display-mode: standalone)';

function notify() {
  for (const listener of listeners) listener();
}

export function captureInstallPrompt() {
  if (listening) return;
  listening = true;
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    promptEvent = event as InstallPromptEvent;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    installed = true;
    promptEvent = undefined;
    notify();
  });
}

function subscribe(listener: () => void) {
  const standalone = window.matchMedia?.(standaloneQuery);
  listeners.add(listener);
  standalone?.addEventListener?.('change', listener);
  return () => {
    listeners.delete(listener);
    standalone?.removeEventListener?.('change', listener);
  };
}

function installMode() {
  if (installed || window.matchMedia?.(standaloneQuery).matches || isAppleStandalone())
    return 'installed';
  return promptEvent ? 'prompt' : 'manual';
}

export function useInstallMode() {
  return useSyncExternalStore(subscribe, installMode);
}

export async function requestInstall() {
  const deferred = promptEvent;
  if (!deferred) return;
  promptEvent = undefined;
  notify();
  await deferred.prompt();
}

export function usesAppleInstallMenu() {
  return (
    /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (/Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  );
}

export function isAppleStandalone() {
  return (
    ('standalone' in navigator && navigator.standalone === true) ||
    (usesAppleInstallMenu() && window.matchMedia?.(standaloneQuery).matches === true)
  );
}
