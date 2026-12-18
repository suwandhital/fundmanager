import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { User } from '../types';
import { loadCollection, saveCollection } from '../utils/storage';
import { hasCloudSession } from '../utils/api';
import { Kind, SyncItem, applyPatch, queueDeletes, runSync } from '../utils/syncEngine';
import { DEMO_EMAIL } from '../utils/sampleData';

type SortKey = 'time' | 'createdAt' | 'updatedAt';

export type SyncOutcome =
  | { status: 'ok'; pushed: number; pulled: number }
  | { status: 'skipped'; reason: 'demo' | 'local' | 'busy' | 'signed-out' }
  | { status: 'error'; error: string };

interface Options<T> {
  kind: Kind;
  user: User | null;
  sortKey: SortKey;
  migrate: (raw: any) => T;
  seedDemo?: () => T[];
}

const EMPTY: never[] = [];

const sortList = <T extends SyncItem>(list: T[], key: SortKey) =>
  [...list].sort((a: any, b: any) => (b[key] || 0) - (a[key] || 0));

/**
 * Local-first collection: every change is written to device storage
 * immediately and pushed to the cloud shortly after (debounced).
 * All writes go through a ref so async syncs never overwrite newer edits.
 */
export function useSyncedCollection<T extends SyncItem>({ kind, user, sortKey, migrate, seedDemo }: Options<T>) {
  // The list is tagged with the user it belongs to, so switching accounts can never show stale data.
  const [state, setState] = useState<{ owner: string | null; items: T[] }>({ owner: null, items: EMPTY });
  const [isSyncing, setIsSyncing] = useState(false);

  const listRef = useRef<T[]>([]);
  const userRef = useRef<User | null>(user);
  const rerunRef = useRef(false);
  const syncingRef = useRef<Promise<SyncOutcome> | null>(null);
  const syncNowRef = useRef<(() => Promise<SyncOutcome>) | null>(null);
  const rerunTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const optsRef = useRef({ sortKey, migrate, seedDemo });
  useLayoutEffect(() => {
    optsRef.current = { sortKey, migrate, seedDemo };
    userRef.current = user;
  });

  const userId = user?.id;
  const isDemo = user?.email === DEMO_EMAIL;
  const items: T[] = userId && state.owner === userId ? state.items : EMPTY;
  const isLoading = !!userId && state.owner !== userId;

  const replaceList = useCallback((next: T[], persist = true) => {
    const sorted = sortList(next, optsRef.current.sortKey);
    listRef.current = sorted;
    const u = userRef.current;
    setState({ owner: u?.id ?? null, items: sorted });
    if (persist && u) saveCollection(kind, u.id, u.email, sorted).catch(err => console.warn(`Persist ${kind} failed:`, err));
  }, [kind]);

  const syncNow = useCallback(async (): Promise<SyncOutcome> => {
    const u = userRef.current;
    if (!u) return { status: 'skipped', reason: 'signed-out' };
    if (u.email === DEMO_EMAIL) return { status: 'skipped', reason: 'demo' };
    if (!(await hasCloudSession())) return { status: 'skipped', reason: 'local' };
    if (syncingRef.current) {
      // The running sync may already have read the list or the server; go once more afterwards.
      rerunRef.current = true;
      return syncingRef.current;
    }

    const run = (async (): Promise<SyncOutcome> => {
      const uploading = listRef.current.some(i => !i.synced);
      if (uploading) setIsSyncing(true);
      try {
        const result = await runSync<T>(kind, u.id, listRef.current, optsRef.current.migrate);
        // Ignore the result if the user switched accounts mid-sync.
        if (userRef.current?.id !== u.id) return { status: 'skipped', reason: 'signed-out' };
        const next = applyPatch(listRef.current, result.patch);
        if (next !== listRef.current) replaceList(next);
        return result.error ? { status: 'error', error: result.error } : { status: 'ok', pushed: result.pushed, pulled: result.pulled };
      } catch (err: any) {
        return { status: 'error', error: err?.message || 'Sync failed' };
      } finally {
        if (uploading) setIsSyncing(false);
        syncingRef.current = null;
        if (rerunRef.current) {
          rerunRef.current = false;
          rerunTimerRef.current = setTimeout(() => { syncNowRef.current?.().catch(() => {}); }, 300);
        }
      }
    })();
    syncingRef.current = run;
    return run;
  }, [kind, replaceList]);

  useLayoutEffect(() => { syncNowRef.current = syncNow; }, [syncNow]);

  const scheduleSync = useCallback((delayMs = 400) => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => { syncNow().catch(() => {}); }, delayMs);
  }, [syncNow]);

  /** Apply a local change (marks nothing by itself; callers set synced:false on edited items). */
  const commit = useCallback((updater: (prev: T[]) => T[]) => {
    replaceList(updater(listRef.current));
    scheduleSync();
  }, [replaceList, scheduleSync]);

  const removeItems = useCallback((ids: string[]) => {
    const u = userRef.current;
    const idSet = new Set(ids);
    replaceList(listRef.current.filter(i => !idSet.has(i.id)));
    if (u && u.email !== DEMO_EMAIL) {
      queueDeletes(kind, u.id, ids).then(() => scheduleSync(200)).catch(() => {});
    }
  }, [kind, replaceList, scheduleSync]);

  const getList = useCallback(() => listRef.current, []);

  // Load from device storage whenever the signed-in user changes.
  useEffect(() => {
    let alive = true;
    if (debounceRef.current) clearTimeout(debounceRef.current);

    userRef.current = user;
    listRef.current = [];
    if (!user) return;

    loadCollection(kind, user.id, user.email, undefined, isDemo, optsRef.current.seedDemo)
      .then(list => list.map(optsRef.current.migrate))
      .catch(err => { console.error(`Failed to load ${kind}:`, err); return [] as T[]; })
      .then(list => { if (alive) replaceList(list, false); });

    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, isDemo, kind]);

  useEffect(() => () => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (rerunTimerRef.current) clearTimeout(rerunTimerRef.current);
  }, []);

  return { items, isLoading, isSyncing, commit, removeItems, replaceList, syncNow, getList };
}
