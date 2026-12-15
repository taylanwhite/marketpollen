import { cacheClear } from './idb';

// Drop API responses at sign-out. Keep pending writes and drafts, which
// are scoped to their owner, including when returning to the login screen.
export async function clearLocalUserData(): Promise<void> {
  const tasks: Promise<unknown>[] = [cacheClear().catch(() => undefined)];

  // Service-worker caches: drop any that hold API responses (anything
  // matching mp-api-*). Leave mp-shell-* alone so the next user still gets
  // a fast cold start.
  if (typeof caches !== 'undefined') {
    tasks.push(
      caches
        .keys()
        .then((keys) => Promise.all(keys.filter((k) => k.startsWith('mp-api-')).map((k) => caches.delete(k))))
        .catch(() => undefined)
    );
  }

  await Promise.all(tasks);
}
