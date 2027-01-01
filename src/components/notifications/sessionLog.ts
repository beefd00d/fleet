import { useSyncExternalStore } from 'react';

export type ToastKind = 'success' | 'info' | 'warning' | 'error';

/** A short message that this page has shown. */
export interface SessionEntry {
  id: number;
  kind: ToastKind;
  text: string;
  /** The one that the text is about, for the links in it. */
  machineId: string | null;
  at: Date;
  isRead: boolean;
}

/** So that a page that stays open for weeks does not fill the memory of the browser. What is unread stays beyond it. */
const mostEntries = 100;
const needsAttention: readonly ToastKind[] = ['warning', 'error'];

/** Only in memory: a reload empties it. The newest first. */
let entries: readonly SessionEntry[] = [];
let lastId = 0;
const listeners = new Set<() => void>();

function replaceEntries(next: readonly SessionEntry[]) {
  entries = next;
  listeners.forEach((listener) => listener());
}

export function addToSession(kind: ToastKind, text: string, machineId: string | null) {
  lastId += 1;
  const entry = { id: lastId, kind, text, machineId, at: new Date(), isRead: !needsAttention.includes(kind) };
  replaceEntries([entry, ...entries].filter(({ isRead }, place) => place < mostEntries || !isRead));
}

/** One of them, or all. */
export const markSessionRead = (id?: number) =>
  replaceEntries(entries.map((entry) => (id === undefined || entry.id === id ? { ...entry, isRead: true } : entry)));

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const nothingOnTheServer: readonly SessionEntry[] = [];

export const useSessionLog = () =>
  useSyncExternalStore(
    subscribe,
    () => entries,
    () => nothingOnTheServer,
  );
