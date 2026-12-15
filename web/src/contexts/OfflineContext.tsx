import { createContext, useContext, useEffect, useMemo, useState, ReactNode } from 'react';
import {
  subscribe,
  getPendingCount,
  getPending,
  getIsOnline,
  getLastError,
  getSyncedCount,
  getSignInProblem,
  drain,
  retryAll,
} from '../utils/offlineQueue';
import type { OutboxEntry } from '../utils/idb';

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
  /** Our server answers but the sign-in can't be confirmed: nothing can send until they sign in again. */
  signInProblem: boolean;
  /** Force an immediate sync attempt (resets backoff). */
  retry: () => Promise<void>;
  /** Trigger a drain at next available opportunity. */
  sync: () => Promise<void>;
  /** Labels and status only. Never load photos into React state. */
  pending: OutboxEntry[];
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
  const [signInProblem, setSignInProblem] = useState<boolean>(getSignInProblem());
  const [pending, setPending] = useState(getPending);

  useEffect(() => {
    const update = () => {
      setIsOnline(getIsOnline());
      setPendingCount(getPendingCount());
      setLastError(getLastError());
      setSyncedCount(getSyncedCount());
      setSignInProblem(getSignInProblem());
      setPending(getPending());
    };
    const unsub = subscribe(update);
    update();
    return unsub;
  }, []);

  const value: OfflineContextValue = useMemo(() => ({
    isOnline,
    pendingCount,
    lastError,
    syncedCount,
    signInProblem,
    retry: retryAll,
    sync: drain,
    pending,
  }), [isOnline, pendingCount, lastError, syncedCount, signInProblem, pending]);

  return <OfflineContext.Provider value={value}>{children}</OfflineContext.Provider>;
}
