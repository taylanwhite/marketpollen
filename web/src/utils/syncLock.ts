import { genId, syncLease } from './idb';

// A page can die during a request. Web Locks release automatically, and the
// fallback lease lasts longer than the maximum token + request + probe time.
export async function withSyncLock(
  send: (renew?: () => Promise<boolean>) => Promise<void>,
): Promise<boolean> {
  if (navigator.locks) {
    return navigator.locks.request('marketpollen-outbox', { ifAvailable: true }, async (lock) => {
      if (!lock) return false;
      await send();
      return true;
    });
  }
  const owner = genId();
  if (!(await syncLease(owner, 'take'))) return false;
  try {
    await send(() => syncLease(owner, 'renew'));
    return true;
  } finally {
    await syncLease(owner, 'release');
  }
}
