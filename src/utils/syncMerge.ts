/**
 * Two-way merge: remote wins unless local is unsynced or newer.
 * Shared by TransactionContext and LoanContext.
 */

export type SyncItem = { id: string; synced?: boolean; updatedAt?: number; time?: number; createdAt?: number };

export function mergeRemoteAndLocal<T extends SyncItem>(
  local: T[],
  remote: T[],
  timeKey: 'updatedAt' | 'time' | 'createdAt' = 'updatedAt',
): T[] {
  const map = new Map<string, T>();
  for (const r of remote) map.set(r.id, r);
  for (const l of local) {
    const rem = map.get(l.id);
    if (!l.synced || !rem) {
      map.set(l.id, l);
    } else if ((l[timeKey] || 0) > (rem[timeKey] || 0)) {
      map.set(l.id, l);
    }
  }
  return Array.from(map.values());
}

export function sortByTime<T extends SyncItem>(list: T[], key: 'updatedAt' | 'time' | 'createdAt' = 'updatedAt'): T[] {
  return [...list].sort((a, b) => (b[key] || 0) - (a[key] || 0));
}

// Final release
