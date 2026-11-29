import { useSyncExternalStore } from 'react';

type WorkKind = 'dirty' | 'pending' | 'unknown' | 'call';
type UnknownWork = { reconcile: () => Promise<void> };
type Work = { kind: WorkKind; recovery?: UnknownWork };

const entries = new Map<symbol, Work>();
const listeners = new Set<() => void>();
const empty = { dirty: 0, pending: 0, unknown: 0, call: 0 };
let snapshot = empty;

function publish() {
  const next = { ...empty };
  for (const { kind } of entries.values()) next[kind]++;
  const hadWork = snapshot.dirty || snapshot.pending || snapshot.unknown || snapshot.call;
  const hasWork = next.dirty || next.pending || next.unknown || next.call;
  if (!hadWork && hasWork) window.addEventListener('beforeunload', protectUnload);
  if (hadWork && !hasWork) window.removeEventListener('beforeunload', protectUnload);
  snapshot = next;
  listeners.forEach((listener) => listener());
}

export function setWork(id: symbol, kind?: WorkKind, recovery?: UnknownWork) {
  if (kind) entries.set(id, { kind, recovery });
  else if (!entries.delete(id)) return;
  publish();
}

export function clearWork() {
  entries.clear();
  publish();
}

export function getWork() {
  return snapshot;
}

export function useWork() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getWork,
    () => empty,
  );
}

export async function reconcileWork() {
  for (const { recovery } of entries.values()) {
    await recovery?.reconcile();
  }
}

export function confirmNavigation() {
  const { dirty, pending, unknown } = getWork();
  if (pending || unknown) return false;
  return (
    !dirty || window.confirm('Есть несохранённые изменения. Покинуть страницу без сохранения?')
  );
}

export function protectUnload(event: BeforeUnloadEvent) {
  const { dirty, pending, unknown, call } = getWork();
  if (!dirty && !pending && !unknown && !call) return;
  event.preventDefault();
  event.returnValue = '';
}
