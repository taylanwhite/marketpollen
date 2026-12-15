import type { OutboxEntry } from './idb';

type Body = {
  id?: string;
  contactId?: string;
  businessId?: string;
  businessIds?: string[];
  createdBy?: string;
  reachouts?: { id?: string; createdBy?: string }[];
  visitChange?: { visit?: { id?: string } };
};

export function resource(entry: OutboxEntry) {
  const body = (entry.body ?? {}) as Body;
  const [, collection, pathId, child] =
    /^\/api\/([^/?]+)(?:\/([^/?]+))?(?:\/([^/?]+))?/.exec(entry.url) ?? [];
  const id = child ? body.id : (pathId ?? body.id);
  const contact = collection === 'contacts' ? (pathId ?? body.id) : body.contactId;
  const target = child ? child : collection;
  const key = id ? target + '/' + id : entry.url;
  const requires = new Set([key]);
  if (contact) requires.add('contacts/' + contact);
  for (const business of [body.businessId, ...(body.businessIds ?? [])]) {
    if (business) requires.add('businesses/' + business);
  }
  return { body, contact, key, requires, id };
}

// Old Log Visit saves were split into multiple requests. Only the newly
// appended visit and its calendar rows carry an author. Never infer ownership
// from an existing visit in an edit, a store, a timestamp or the current login.
export function identifyLegacySaves(entries: OutboxEntry[]): OutboxEntry[] {
  const owners = new Map<string, Set<string>>();
  const record = (key: string, user: string) => {
    const ids = owners.get(key) ?? new Set<string>();
    ids.add(user);
    owners.set(key, ids);
  };
  const owner = (key: string) => {
    const ids = owners.get(key);
    return ids?.size === 1 ? [...ids][0] : undefined;
  };
  const changes: OutboxEntry[] = [];
  for (const e of entries) {
    if (e.userId) continue;
    const { body, contact, key } = resource(e);
    const last = body.reachouts?.at(-1);
    const author =
      e.method === 'PATCH' && last?.id?.startsWith('reach-')
        ? last.createdBy
        : e.method === 'POST' && key.startsWith('calendar-events/')
          ? body.createdBy
          : undefined;
    if (!author) continue;
    changes.push({ ...e, userId: author });
    if (contact) record('contacts/' + contact, author);
  }
  for (const e of entries) {
    if (e.userId || e.method !== 'POST') continue;
    const { key, contact, requires } = resource(e);
    const userId = contact && owner('contacts/' + contact);
    if (!userId || !(key.startsWith('contacts/') || key.startsWith('files/'))) continue;
    changes.push({ ...e, userId });
    for (const ref of requires) if (ref.startsWith('businesses/')) record(ref, userId);
  }
  for (const e of entries) {
    const { key } = resource(e);
    const userId = owner(key);
    if (!e.userId && userId && e.method === 'POST' && key.startsWith('businesses/')) {
      changes.push({ ...e, userId });
    }
  }
  return changes;
}
