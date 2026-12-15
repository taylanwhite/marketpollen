import { identifyLegacySaves } from './outboxPolicy';
/**
 * Thin IndexedDB wrapper. No external dependencies.
 *
 * Three stores:
 *  - "outbox": pending writes (POST/PATCH/DELETE) waiting to sync
 *  - "cache":  cached GET responses for offline reads
 *  - "drafts": forms being filled in, so a page reload doesn't lose them
 *
 * Outbox entries and drafts survive sign-out and are scoped by account.
 */

const DB_NAME = 'marketpollen';
const DB_VERSION = 2;
const OUTBOX_STORE = 'outbox';
const CACHE_STORE = 'cache';
const DRAFTS_STORE = 'drafts';

export interface OutboxEntry {
  id: string;
  method: 'POST' | 'PATCH' | 'DELETE';
  url: string;
  body?: unknown;
  createdAt: number;
  attempts: number;
  /** When the last failed try was, for the wait before the next one. */
  lastAttemptAt?: number;
  /**
   * Set when this save is put aside after failing, so the saves behind it can
   * go on. It is still tried again now and then. Without it, the save is
   * still in line and nothing behind it is sent first.
   */
  lastError?: string;
  // Optional grouping key so the UI can describe what's pending
  label?: string;
  /** Only this account may submit the change. */
  userId?: string;
  order?: number;
  manualRetry?: boolean;
}

export interface CacheEntry {
  url: string;
  data: unknown;
  fetchedAt: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
        db.createObjectStore(OUTBOX_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(CACHE_STORE)) {
        db.createObjectStore(CACHE_STORE, { keyPath: 'url' });
      }
      if (!db.objectStoreNames.contains(DRAFTS_STORE)) {
        db.createObjectStore(DRAFTS_STORE);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // Let a newer version of the app (another tab) upgrade the database.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null; // let the next call try again
      reject(req.error);
    };
  });
  return dbPromise;
}

function tx(store: string, mode: IDBTransactionMode): Promise<IDBObjectStore> {
  return openDb().then((db) => db.transaction(store, mode).objectStore(store));
}

function reqAsync<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// ---------------- Outbox ----------------

// Request success can precede transaction failure (for example disk full).
function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('Could not save on this device'));
  });
}

// Serialize allocation and insertion in the same IndexedDB transaction. Even
// two tabs saving in the same millisecond get a deterministic order.
export async function outboxAddBatch(entries: OutboxEntry[], draftKey?: string): Promise<void> {
  const db = await openDb();
  const transaction = db.transaction([OUTBOX_STORE, DRAFTS_STORE], 'readwrite');
  const meta = transaction.objectStore(DRAFTS_STORE);
  const rows = transaction.objectStore(OUTBOX_STORE);
  const seq = meta.get('outbox-sequence');
  seq.onsuccess = () => {
    let order = Number(seq.result ?? 0);
    for (const entry of entries) rows.add({ ...entry, order: ++order });
    meta.put(order, 'outbox-sequence');
    if (draftKey) meta.delete(draftKey);
  };
  await committed(transaction);
}

function compareEntries(a: OutboxEntry, b: OutboxEntry) {
  if (a.order || b.order) return (a.order ?? 0) - (b.order ?? 0);
  return a.createdAt - b.createdAt;
}

export async function outboxAll(): Promise<OutboxEntry[]> {
  const store = await tx(OUTBOX_STORE, 'readonly');
  return (await reqAsync(store.getAll()) as OutboxEntry[]).sort(compareEntries);
}

// Persist all inferred owners before sending any parent, while its linked
// requests are still available. Unknown rows remain intact for review.
export async function migrateOutboxOwners(): Promise<void> {
  const store = await tx(OUTBOX_STORE, 'readwrite');
  const req = store.getAll();
  req.onsuccess = () => {
    for (const entry of identifyLegacySaves(req.result)) store.put(entry);
  };
  await committed(store.transaction);
}

export async function outboxDelete(id: string): Promise<void> {
  const store = await tx(OUTBOX_STORE, 'readwrite');
  store.delete(id);
  await committed(store.transaction);
}

export async function outboxUpdate(entry: OutboxEntry): Promise<void> {
  const store = await tx(OUTBOX_STORE, 'readwrite');
  const req = store.openCursor(entry.id);
  req.onsuccess = () => req.result?.update(entry);
  await committed(store.transaction);
}

export async function outboxCount(): Promise<number> {
  const store = await tx(OUTBOX_STORE, 'readonly');
  return reqAsync(store.count());
}

// ---------------- Cache ----------------

export async function cachePut(url: string, data: unknown): Promise<void> {
  const store = await tx(CACHE_STORE, 'readwrite');
  await reqAsync(
    store.put({ url, data, fetchedAt: Date.now() } as CacheEntry)
  );
}

export async function cacheGet<T>(url: string): Promise<T | null> {
  const store = await tx(CACHE_STORE, 'readonly');
  const entry = (await reqAsync(store.get(url))) as CacheEntry | undefined;
  return entry ? (entry.data as T) : null;
}

export async function cacheDelete(url: string): Promise<void> {
  const store = await tx(CACHE_STORE, 'readwrite');
  await reqAsync(store.delete(url));
}

export async function cacheClear(): Promise<void> {
  const store = await tx(CACHE_STORE, 'readwrite');
  await reqAsync(store.clear());
}

// ---------------- Drafts ----------------

export async function draftGet<T>(key: string): Promise<T | null> {
  const store = await tx(DRAFTS_STORE, 'readonly');
  const value = await reqAsync(store.get(key));
  return (value as T | undefined) ?? null;
}

export async function draftPut(key: string, value: unknown): Promise<void> {
  const store = await tx(DRAFTS_STORE, 'readwrite');
  await reqAsync(store.put(value, key));
}

export async function draftDelete(key: string): Promise<void> {
  const store = await tx(DRAFTS_STORE, 'readwrite');
  await reqAsync(store.delete(key));
}

/**
 * Generate a sortable UUID. Falls back to crypto.randomUUID() when available.
 */
export function genId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// Fallback for browsers without Web Locks. Check and acquire inside one
// read/write transaction. An expired lease from a crashed tab is reclaimable.
export async function syncLease(owner: string, action: 'take' | 'renew' | 'release'): Promise<boolean> {
  const store = await tx(DRAFTS_STORE, 'readwrite');
  const key = 'outbox-lease';
  const request = store.get(key);
  let granted = false;
  request.onsuccess = () => {
    const held = request.result;
    if (action === 'take' ? held?.until > Date.now() : held?.owner !== owner) return;
    if (action === 'release') store.delete(key);
    else store.put({ owner, until: Date.now() + 90_000 }, key);
    granted = true;
  };
  await committed(store.transaction);
  return granted;
}
