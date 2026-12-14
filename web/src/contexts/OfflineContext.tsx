import { createContext, useContext, useEffect, useRef, useState, ReactNode, useCallback } from 'react';
import {
  subscribe,
  getPendingCount,
  getIsOnline,
  getLastError,
  getSyncedCount,
  drain,
  retryAll,
} from '../utils/offlineQueue';
import { outboxAll, OutboxEntry } from '../utils/idb';

interface OfflineContextValue {
  isOnline: boolean;
  pendingCount: number;
  lastError: string | null;
  /**
   * Goes up after each sync run that landed at least one queued save.
   * Subscribe to this in data-loading effects so offline writes become
   * visible the moment the queue catches up.
   */
  syncedCount: number;
  /** Force an immediate sync attempt (resets backoff). */
  retry: () => Promise<void>;
  /** Trigger a drain at next available opportunity. */
  sync: () => Promise<void>;
  /** Full snapshot of the pending mutations (for a detailed view). */
  pending: OutboxEntry[];
  refreshPending: () => Promise<void>;
}

const OfflineContext = createContext<OfflineContextValue | undefined>(undefined);

export function useOffline() {
  const ctx = useContext(OfflineContext);
  if (!ctx) throw new Error('useOffline must be used within OfflineProvider');
  return ctx;
}

interface OfflineProviderProps {
  children: ReactNode;
}

export function OfflineProvider({ children }: OfflineProviderProps) {
  const [isOnline, setIsOnline] = useState<boolean>(getIsOnline());
  const [pendingCount, setPendingCount] = useState<number>(getPendingCount());
  const [lastError, setLastError] = useState<string | null>(getLastError());
  const [syncedCount, setSyncedCount] = useState<number>(getSyncedCount());
  const [pending, setPending] = useState<OutboxEntry[]>([]);

  // Every queue change calls this (once per save while a backlog sends), and
  // reading the outbox loads every queued body, photos included. So reads
  // never overlap, and calls made during one get a single read half a second
  // after it: at most two reads a second however fast saves go out.
  const reading = useRef<Promise<void> | null>(null);
  const readAgain = useRef(false);
  const refreshPending = useCallback((): Promise<void> => {
    if (reading.current) {
      readAgain.current = true;
      return reading.current;
    }
    reading.current = (async () => {
      for (;;) {
        readAgain.current = false;
        try {
          setPending(await outboxAll());
        } catch (err) {
          console.warn('Failed to load outbox snapshot', err);
        }
        if (!readAgain.current) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    })().finally(() => {
      reading.current = null;
    });
    return reading.current;
  }, []);

  useEffect(() => {
    const unsub = subscribe(() => {
      setIsOnline(getIsOnline());
      setPendingCount(getPendingCount());
      setLastError(getLastError());
      setSyncedCount(getSyncedCount());
      refreshPending().catch(() => {});
    });
    refreshPending().catch(() => {});
    return unsub;
  }, [refreshPending]);

  const value: OfflineContextValue = {
    isOnline,
    pendingCount,
    lastError,
    syncedCount,
    retry: retryAll,
    sync: drain,
    pending,
    refreshPending,
  };

  return <OfflineContext.Provider value={value}>{children}</OfflineContext.Provider>;
}
