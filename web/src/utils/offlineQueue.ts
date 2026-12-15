// Store writes before sending. Only delete after an API acknowledgement.
// Ordering is per resource so an unrelated failed visit cannot stop a route.
import { resource } from './outboxPolicy';
import { withSyncLock } from './syncLock';
import {
  migrateOutboxOwners,
  outboxAddBatch,
  outboxAll,
  outboxDelete,
  outboxUpdate,
  cachePut,
  cacheGet,
  genId,
  OutboxEntry,
} from './idb';

type Listener = () => void;

const listeners: Set<Listener> = new Set();
let pending: OutboxEntry[] = [];
function metadata(entry: OutboxEntry) {
  return { ...entry, body: undefined };
}
export function getPending() { return pending; }
// When the soonest saved-aside entry may be tried again (Infinity: none). The
// heartbeat only starts a drain when something is due, so a phone holding
// saves that can't land doesn't re-render every screen every 25 seconds.
let nextRetryAt = Infinity;
let drainRequested = false;
let forceRequested = false;
let lastError: string | null = null;
let isDraining = false;
let isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
// Goes up by one after each drain run that sent at least one entry to the
// server. UI layers subscribe to this so saves made offline become visible
// once the queue catches up.
let syncedCount = 0;

// Waits before trying an entry again ("Retry now" skips them). Still in line:
// 2s, then 5s. Put aside: 1 minute, doubling to at most 15, so a save the
// server keeps turning away (a store that's archived, say) isn't resent all
// day, and the heartbeat can't resend it every 25s.
const IN_LINE_RETRY_MS = [2_000, 5_000];
const PUT_ASIDE_FIRST_RETRY_MS = 60_000;
const PUT_ASIDE_MAX_RETRY_MS = 900_000;

// A request that times out or drops while our server answers the health check
// is tried this many times, then put aside so the saves behind it can go.

const STUCK_AFTER_ATTEMPTS = 3;

// Shown in the sync popup when our server answers but Clerk won't give a
// sign-in token, so nothing can be sent.
const SIGN_IN_PROBLEM =
  "Couldn't confirm your sign-in. Reload MarketPollen to send these; they stay saved on this phone.";

/** A reply from our server that wasn't a success. Never mistaken for no service. */
class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

// ─── Active reachability probing ───────────────────────────────────────────
//
// `navigator.onLine` and the OS-level online/offline events only know about
// hardware-level connectivity. They lie in three real-world scenarios that
// hit field marketers constantly:
//
//   1. Marginal cellular — the radio still has a "bar" but nothing routes,
//      so every fetch hangs/times out.
//   2. Captive-portal Wi-Fi — fetches "succeed" against the portal but
//      return HTML/401 instead of API JSON.
//   3. The API itself is down/being deployed — internet is fine but no
//      writes will ever land.
//
// We compensate by actively probing GET /api/health (no auth, no DB, no
// caching) on a few smart triggers and updating `isOnline` based on what
// actually round-trips. Listeners (the OfflineContext, all UI banners and
// gated buttons) react automatically because they already subscribe to this
// module's `notify()` channel.

const HEALTH_URL = '/api/health';
const PROBE_TIMEOUT_MS = 5_000;
// Heartbeat cadence while online and foregrounded. 25s is a balance between
// "marketer notices a dead zone within 30s of walking into it" and "doesn't
// burn battery / mobile data".
const PROBE_INTERVAL_ONLINE_MS = 25_000;
// Backoff while offline — we still poll occasionally so the app can flip
// itself back to online when service returns even if the OS misses the
// `online` event (a real failure mode on iOS Safari over flaky cellular).
const PROBE_BACKOFF_OFFLINE_MS = [10_000, 20_000, 60_000, 120_000];

let inFlightProbe: Promise<boolean> | null = null;
let probeIntervalId: ReturnType<typeof setInterval> | null = null;
let consecutiveOfflineProbes = 0;
let probeNextScheduledAt = 0;

/**
 * Round-trip the /api/health endpoint with a hard timeout. Returns whether
 * we were able to reach our own backend (the only definition of "online"
 * that matters for marketers in the field).
 *
 * Never throws. Bails out cleanly on AbortError, network error, non-2xx,
 * malformed JSON, etc — all of which we treat as "offline" because none of
 * them allow real work to happen.
 */
async function probeReachability(): Promise<boolean> {
  // Coalesce concurrent probes so a burst of failures (e.g. 3 AI calls
  // failing in the same second) doesn't fan out into 3 health fetches.
  if (inFlightProbe) return inFlightProbe;

  inFlightProbe = (async () => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetch(HEALTH_URL, {
        method: 'GET',
        // Belt-and-suspenders: the SW also bypasses cache for /api/health,
        // but tell the HTTP cache directly too in case the SW isn't active.
        cache: 'no-store',
        signal: controller.signal,
        // Don't send the auth header — keep this as cheap as possible and
        // independent of token state (handy during sign-in races).
        headers: { Accept: 'application/json' },
      });
      if (!res.ok || res.redirected) return false;
      const data = await res.json();
      return data?.ok === true && typeof data.ts === 'number';
    } catch {
      return false;
    } finally {
      clearTimeout(timeoutId);
      inFlightProbe = null;
    }
  })();

  return inFlightProbe;
}

/**
 * Run a probe and update `isOnline` based on the result. Notifies all
 * subscribers. Manages backoff scheduling so we poll less aggressively
 * while we're confirmed offline. If the state flips from offline → online
 * and we have queued mutations, kick a drain immediately.
 */
async function runProbeAndUpdate(): Promise<void> {
  const reachable = await probeReachability();
  if (reachable) {
    consecutiveOfflineProbes = 0;
    if (!isOnline) {
      isOnline = true;
      notify();
    }
    // Send anything waiting: on reconnect, but also when the app opens, comes
    // back to the front, or on the heartbeat. Before, saves left from an
    // earlier visit sat on the phone until the marketer saved something new.
    // Saves put aside are only tried once their wait is up.
    if (Date.now() >= nextRetryAt) drain().catch(() => {});
  } else {
    consecutiveOfflineProbes += 1;
    if (isOnline) {
      isOnline = false;
      notify();
    }
  }
}

/**
 * Public API: trigger an immediate reachability probe. Components call this
 * after a failed AI call (or any unexplained network error) so the global
 * offline state catches up to reality within ~2s instead of waiting for
 * the next periodic heartbeat.
 *
 * Safe to call frequently — concurrent calls are coalesced.
 */
export function pingNow(): Promise<void> {
  return runProbeAndUpdate();
}

/**
 * Schedule the next interval-driven probe. Cadence depends on current state:
 *   - Online: steady heartbeat every PROBE_INTERVAL_ONLINE_MS
 *   - Offline: exponential-ish backoff so we don't hammer a dead network
 *     while still recovering quickly when service returns.
 */
function scheduleNextProbe(): void {
  if (probeIntervalId) {
    clearTimeout(probeIntervalId);
    probeIntervalId = null;
  }
  if (typeof document !== 'undefined' && document.hidden) {
    // Don't poll while the tab is in the background — battery killer with
    // no UI to update. We'll catch up on visibilitychange.
    return;
  }
  let delay: number;
  if (isOnline) {
    delay = PROBE_INTERVAL_ONLINE_MS;
  } else {
    const idx = Math.min(consecutiveOfflineProbes, PROBE_BACKOFF_OFFLINE_MS.length - 1);
    delay = PROBE_BACKOFF_OFFLINE_MS[idx];
  }
  probeNextScheduledAt = Date.now() + delay;
  probeIntervalId = setTimeout(async () => {
    await runProbeAndUpdate();
    scheduleNextProbe();
  }, delay);
}

// Token getter is injected from the API client to avoid an import cycle
let tokenGetter: (() => Promise<string | null>) | null = null;
export function setOfflineTokenGetter(getter: () => Promise<string | null>) {
  tokenGetter = getter;
}

let currentUser: string | null = null;
let canSync = false;
let migration: Promise<void> | undefined;
let generation = 0;
export function setOfflineUser(userId: string | null, accessConfirmed = false): void {
  if (userId === currentUser && canSync === accessConfirmed) return;
  canSync = accessConfirmed;
  currentUser = userId;
  generation++;
  lastError = null;
  setSignInProblem(false);
  notify();
  if (!userId) return;
  refreshCount().then(() => {
    if (canSync && isOnline && Date.now() >= nextRetryAt) void drain();
  }).catch(storageError);
}

// Our server answers but Clerk won't give a sign-in token (the session ended,
// or Clerk is stuck), so nothing can be sent until the person signs in again.
// Shown in red instead of "Syncing". Set after two failures in a row so one
// slow token on weak signal doesn't trigger it; cleared by a verified write.
let signInProblem = false;
let tokenFailuresWhileReachable = 0;
const SIGN_IN_PROBLEM_AFTER = 2;
function setSignInProblem(next: boolean): void {
  if (!next) tokenFailuresWhileReachable = 0;
  if (signInProblem === next) return;
  signInProblem = next;
  notify();
}
export function getSignInProblem(): boolean {
  return signInProblem;
}

// Clerk session tokens only last about a minute. Once the cached one has
// expired, getting a new one needs the network, so with no service Clerk
// throws (ClerkOfflineError) or keeps retrying. Before this was handled, every
// save made more than a minute into a dead zone failed before it could be
// queued.
const TOKEN_TIMEOUT_MS = 4_000;

export interface TokenResult {
  token: string | null;
  /** True when Clerk threw or took too long: treat like no service. */
  failed: boolean;
}

/** Get the sign-in token without ever throwing or hanging. */
export async function getTokenSafe(): Promise<TokenResult> {
  if (!tokenGetter) return { token: null, failed: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const token = await Promise.race([
      tokenGetter(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('token timeout')), TOKEN_TIMEOUT_MS);
      }),
    ]);

    return { token, failed: false };
  } catch {
    return { token: null, failed: true };
  } finally {
    clearTimeout(timer);
  }
}

// How long a request may take before we give up on it. A phone with one bar
// often never answers at all, which used to leave Save spinning forever.
// A save the marketer is waiting on gets a short limit and is then queued;
// the queue itself, which nobody is watching, waits longer so a slow upload
// (like a business card photo) can still get through.
const SAVE_TIMEOUT_MS = 8_000;
const READ_TIMEOUT_MS = 10_000;
const DRAIN_TIMEOUT_MS = 60_000;

const TIMED_OUT_MESSAGE = 'Network request timed out';

/**
 * fetch() with a time limit that covers reading the reply too, so a reply that
 * stops halfway can't leave a save (or the whole queue) waiting forever. A
 * timeout throws a TypeError, like a dropped connection.
 */
async function fetchWithTimeout<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  read: (res: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    return await read(res);
  } catch (err) {
    if (controller.signal.aborted) throw new TypeError(TIMED_OUT_MESSAGE);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// A captive portal can return a successful HTML page. JSON alone is not
// sufficient either: these endpoints acknowledge the exact saved object.
async function readReceipt(res: Response, entry: OutboxEntry) {
  if (!res.redirected && res.status === 204 && entry.method === 'DELETE') return undefined;
  if (res.status === 401) throw new HttpError(401, SIGN_IN_PROBLEM);
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const reason = data?.error || data?.message || res.statusText || 'Request failed';
    throw new HttpError(res.status, String(reason) + ' (' + res.status + ')');
  }
  const { id, body } = resource(entry);
  if (res.redirected || ![200, 201].includes(res.status) || !id || data?.id !== id ||
      (body.visitChange && data.savedVisitId !== body.visitChange.visit?.id)) {
    throw new TypeError('Server did not confirm this save');
  }
  return data;
}

function describeNoReply(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (message === TIMED_OUT_MESSAGE) return 'Took over a minute to send';
  return `Didn't go through (${message || 'connection dropped'})`;
}

// One pending drain timer. When asked twice, the sooner time wins.
let drainTimer: ReturnType<typeof setTimeout> | null = null;
let drainTimerDueAt = 0;
function drainSoon(ms: number): void {
  const dueAt = Date.now() + ms;
  if (drainTimer && drainTimerDueAt <= dueAt) return;
  if (drainTimer) clearTimeout(drainTimer);
  drainTimerDueAt = dueAt;
  drainTimer = setTimeout(() => {
    drainTimer = null;
    drain().catch(() => {});
  }, ms);
}

/** The wait after this entry's last failed try. */
function retryWaitMs(entry: OutboxEntry): number {
  if (entry.lastError) {
    const doublings = Math.max(0, entry.attempts - 1);
    return Math.min(PUT_ASIDE_MAX_RETRY_MS, PUT_ASIDE_FIRST_RETRY_MS * 2 ** doublings);
  }
  return IN_LINE_RETRY_MS[Math.min(Math.max(entry.attempts, 1), IN_LINE_RETRY_MS.length) - 1];
}

/** How long until this entry may be tried again (0 = now). */
function retryWaitLeft(entry: OutboxEntry): number {
  // Entries put aside before lastAttemptAt was recorded are tried right away.
  if (entry.attempts === 0 || !entry.lastAttemptAt) return 0;
  return Math.max(0, entry.lastAttemptAt + retryWaitMs(entry) - Date.now());
}

function notify() {
  listeners.forEach((l) => l());
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPendingCount(): number {
  return pending.length;
}

export function getIsOnline(): boolean {
  return isOnline;
}

export function getLastError(): string | null {
  return lastError;
}

export function getSyncedCount(): number {
  return syncedCount;
}

function storageError(err: unknown) {
  console.error('Unable to access saved changes', err);
  lastError = 'Cannot read saved changes. Keep this device and contact support.';
  notify();
}

// Compute which requests can run without walking the same blocked children
// on every heartbeat. A failed create also blocks its descendants.
function schedule(entries: OutboxEntry[]) {
  const blocked = new Set<string>();
  let due = Infinity;
  for (const entry of entries) {
    if (entry.userId && entry.userId !== currentUser) continue;
    const { key, requires } = resource(entry);
    if (!entry.userId || [...requires].some(k => blocked.has(k))) {
      blocked.add(key);
      continue;
    }
    const wait = entry.manualRetry ? Infinity : retryWaitLeft(entry);
    if (wait) blocked.add(key);
    due = Math.min(due, wait);
  }
  return { due };
}

let refreshVersion = 0;
async function refreshCount() {
  const version = ++refreshVersion;
  migration ??= migrateOutboxOwners().catch(err => { migration = undefined; throw err; });
  await migration;
  const entries = await outboxAll();
  if (version !== refreshVersion) return;
  const { due } = schedule(entries);
  nextRetryAt = Date.now() + due;
  if (entries.length !== pending.length || entries.some((e, i) => {
    const prev = pending[i];
    return e.id !== prev.id || e.attempts !== prev.attempts || e.userId !== prev.userId || e.lastError !== prev.lastError;
  })) {
    pending = entries.map(metadata);
    notify();
  }
}

const channel = typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('marketpollen-saves') : null;
if (channel) channel.onmessage = event => {
  if (event.data === 'sent') syncedCount++;
  refreshCount().then(notify).catch(storageError);
};

if (typeof window !== 'undefined') {
  // OS-level events are still useful as fast-paths: airplane-mode toggles
  // and Wi-Fi disconnects fire these reliably and immediately. We treat
  // them as hints — the real source of truth is `runProbeAndUpdate`.
  window.addEventListener('online', () => {
    // Don't trust the OS blindly — verify with a probe before flipping
    // the UI to "online" and triggering a drain. Captive portal Wi-Fi
    // fires this event long before any actual API can reach us.
    runProbeAndUpdate().catch(() => {});
  });
  window.addEventListener('offline', () => {
    isOnline = false;
    consecutiveOfflineProbes += 1;
    notify();
    // Reset the periodic schedule so we move to the offline backoff.
    scheduleNextProbe();
  });

  // Probe whenever the marketer brings the app back to foreground — they
  // constantly switch between Market Pollen and Maps/Messages, and this
  // catches the case where they drove out of a dead zone with the tab
  // hidden. Also resumes the heartbeat (which pauses while hidden).
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshCount().then(runProbeAndUpdate).catch(storageError);
      scheduleNextProbe();
    } else if (probeIntervalId) {
      clearTimeout(probeIntervalId);
      probeIntervalId = null;
    }
  });
}

function isNetworkError(err: unknown): boolean {
  if (!err) return false;
  // fetch() throws TypeError on network failure
  if (err instanceof TypeError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /network|fetch|failed to fetch|load failed|networkerror/i.test(msg);
}

export interface SendOptions {
  method: OutboxEntry['method'];
  url: string;
  body?: unknown;
  label?: string;
}

export async function enqueueOrSend<T = unknown>(opts: SendOptions): Promise<T | null> {
  return saveBatch([opts]) as Promise<T | null>;
}

/** Commit a complete visit locally before its first request leaves the device. */
export async function saveBatch(writes: SendOptions[], owner = currentUser, draftKey?: string): Promise<unknown | null> {
  if (!canSync || !owner || owner !== currentUser) throw new Error('Sign in with the original account to save.');
  const entries = writes.map(w => ({
    ...w, id: genId(), userId: owner, createdAt: Date.now(), attempts: 0,
  }));
  await outboxAddBatch(entries, draftKey);
  refreshVersion++;
  const known = new Set(pending.map(e => e.id));
  pending = [...pending, ...entries.filter(e => !known.has(e.id)).map(metadata)];
  nextRetryAt = 0;
  notify();
  channel?.postMessage('queued');
  if (!isOnline || signInProblem) return null;
  // Wait briefly for online confirmation. The queue owns the work even if
  // the page closes before the response, or a different tab is sending.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const results = new Map<string, unknown>();
    const done = await Promise.race([
      run(false, results).then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), SAVE_TIMEOUT_MS); }),
    ]);
    if (!done || !entries.every(e => results.has(e.id))) return null;
    return results.get(entries[0].id);
  } finally {
    clearTimeout(timer);
  }
}

export function drain(): Promise<void> {
  return run(false);
}

export function retryAll(): Promise<void> {
  return run(true);
}

async function run(force: boolean, results?: Map<string, unknown>): Promise<void> {
  if (!canSync || !currentUser || !tokenGetter || (!force && !isOnline)) return;
  if (isDraining) {
    drainRequested = true;
    forceRequested ||= force;
    return;
  }
  isDraining = true;
  const version = generation;
  let changed = false;
  let sent = 0;
  let attempted = false;
  let error: string | null = null;
  try {
    migration ??= migrateOutboxOwners().catch(err => { migration = undefined; throw err; });
    await migration;
    const acquired = await withSyncLock(async renew => {
      const entries = await outboxAll();
      // Keep failed parents and earlier edits in the dependency set even if
      // the user taps Retry. Re-evaluate after each actual failure.
      const blocked = new Set<string>();
      for (const entry of entries) {
        if (version !== generation) break;
        if (entry.userId && entry.userId !== currentUser) continue;
        const { key, requires } = resource(entry);
        if (!entry.userId || [...requires].some(k => blocked.has(k)) ||
            (!force && (entry.manualRetry || retryWaitLeft(entry) > 0))) {
          blocked.add(key);
          continue;
        }
        if (renew && !await renew()) break;
        attempted = true;
        const { token, failed } = await getTokenSafe();
        if (version !== generation) break;
        if (!token) {
          const reachable = await probeReachability();
          if (version !== generation) break;
          if (!reachable) {
            isOnline = false;
            notify();
            scheduleNextProbe();
          } else {
            if (!failed || ++tokenFailuresWhileReachable >= SIGN_IN_PROBLEM_AFTER) {
              setSignInProblem(true);
              error = SIGN_IN_PROBLEM;
            }
          }
          break;
        }
        let receipt: unknown;
        try {
          receipt = await fetchWithTimeout(entry.url, {
            method: entry.method,
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + token,
              'X-Outbox-Owner': entry.userId,
            },
            body: entry.body !== undefined ? JSON.stringify(entry.body) : undefined,
          }, DRAIN_TIMEOUT_MS, res => readReceipt(res, entry));
        } catch (err) {
          if (version !== generation || (renew && !await renew())) break;
          if (err instanceof HttpError && err.status === 401) {
            setSignInProblem(true);
            error = SIGN_IN_PROBLEM;
            break;
          }
          if (!(err instanceof HttpError) && !(await probeReachability())) {
            isOnline = false;
            consecutiveOfflineProbes++;
            notify();
            scheduleNextProbe();
            break;
          }
          const attempts = entry.attempts + 1;
          const reason = err instanceof HttpError ? err.message : describeNoReply(err);
          const parked = entry.lastError || err instanceof HttpError || attempts >= STUCK_AFTER_ATTEMPTS;
          const updated = {
            ...entry, attempts, lastAttemptAt: Date.now(),
            lastError: parked ? reason : undefined,
            // Validation, missing permission and conflict require intervention.
            manualRetry: err instanceof HttpError && err.status >= 400 && err.status < 500
              && ![408, 425, 429].includes(err.status),
          };
          await outboxUpdate(updated);
          changed = true;
          blocked.add(key);
          if (!parked) drainSoon(retryWaitMs(updated));
          else error = reason;
          if (err instanceof HttpError && err.status === 429) break;
          continue;
        }
        if (renew && !await renew()) break;
        await outboxDelete(entry.id);
        if (version === generation) setSignInProblem(false);
        results?.set(entry.id, receipt);
        sent++;
        changed = true;
        pending = pending.filter(e => e.id !== entry.id);
        notify();
      }
    });
    if (!acquired && force) {
      error = 'Another tab is syncing. Wait for it to finish and retry.';
      attempted = true;
    }
    if (version === generation && attempted && lastError !== error) {
      lastError = error;
      changed = true;
    }
    if (sent) syncedCount++;
    if (changed) channel?.postMessage(sent ? 'sent' : 'changed');
    await refreshCount();
    if (changed) notify();
  } catch (err) {
    storageError(err);
  } finally {
    isDraining = false;
    if (drainRequested) {
      drainRequested = false;
      const again = forceRequested;
      forceRequested = false;
      if (again) void retryAll();
      else if (!signInProblem && isOnline) drainSoon(0);
    }
  }
}

/**
 * Wrap a GET so the response is cached for offline use. If the network fails
 * and we have a cached value, return it; otherwise re-throw.
 */
export async function cachedGet<T>(url: string): Promise<T> {
  const owner = currentUser;
  const cacheKey = JSON.stringify([owner, url]);
  const fromNetwork = (async (): Promise<T> => {
    const { token, failed } = await getTokenSafe();
    // No token without service: fall back to the cached copy below.
    if (failed || !token) throw new TypeError('No service');
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (owner) headers['X-Outbox-Owner'] = owner;
    const { res, data } = await fetchWithTimeout(url, { method: 'GET', headers, cache: 'no-store' },
      30_000, async res => ({ res, data: res.status === 204 ? undefined : await res.json() }));
    if (res.status === 204) return undefined as T;
    if (currentUser !== owner) throw new Error('Account changed');
    if (!res.ok) throw new Error(data?.error || data?.message || res.statusText);
    if (url === '/api/me' && data?.user && data.user.uid !== owner) throw new Error('Account changed');
    // Best-effort cache; ignore IDB failures (e.g. private-mode Safari)
    if (owner && owner === currentUser) cachePut(cacheKey, data).catch(() => {});
    return data as T;
  })();

  // On one bar the request may never answer. After READ_TIMEOUT_MS, show the
  // cached copy if there is one. Give the network a bounded chance to finish.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slowFallback = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      cacheGet<T>(cacheKey)
        .then((cached) => {
          if (cached !== null) {
            pingNow().catch(() => {});
            resolve(cached);
          }
        })
        .catch(() => {});
    }, READ_TIMEOUT_MS);
  });
  fromNetwork.catch(() => {}); // the race below may not be the one to observe a failure

  try {
    const result = await Promise.race([fromNetwork, slowFallback]);
    if (owner !== currentUser) throw new Error('Account changed');
    return result;
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    pingNow().catch(() => {});
    const cached = await cacheGet<T>(cacheKey).catch(() => null);
    if (cached !== null && owner === currentUser) return cached;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Boot the reachability monitor. We do this in a microtask rather than
 * synchronously at module load so importers (the React tree) finish
 * mounting before we fire the first probe — the OfflineContext can then
 * receive the very first `notify()` instead of having to read a snapshot.
 */
if (typeof window !== 'undefined') {
  Promise.resolve().then(() => {
    // Prime the state once, then start the recurring schedule.
    runProbeAndUpdate().catch(() => {});
    scheduleNextProbe();
  });
}

/**
 * Diagnostic helper for any future "is the probe loop healthy?" UI. Not
 * used by the app today, but cheap to expose and useful in support cases.
 */
export function getProbeDiagnostics() {
  return {
    isOnline,
    consecutiveOfflineProbes,
    nextProbeInMs: probeNextScheduledAt > 0 ? Math.max(0, probeNextScheduledAt - Date.now()) : null,
  };
}
