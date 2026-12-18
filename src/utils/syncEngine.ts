import AsyncStorage from '@react-native-async-storage/async-storage';
import { apiFetch } from './api';

/**
 * Incremental two-way sync for local-first collections.
 *
 *  pull: GET  <list>?since=<cursor>     -> { <key>: items, deleted: ids, serverTime }
 *  push: POST <sync> { <key>, deletedIds } -> { accepted: [{id, updatedAt}], deleted, newer }
 *
 * Only changed items travel over the network. Deletions are queued while
 * offline and become server-side tombstones so they reach every device.
 */
export type Kind = 'tx' | 'loans';
export type SyncItem = { id: string; synced?: boolean; updatedAt?: number };

const ENDPOINTS: Record<Kind, { list: string; push: string; key: string }> = {
  tx: { list: '/api/transactions', push: '/api/sync', key: 'transactions' },
  loans: { list: '/api/loans', push: '/api/loans/sync', key: 'loans' },
};
const BATCH = 400;

const cursorKey = (kind: Kind, userId: string) => `fm.sync.cursor.${kind}.${userId}`;
const deletesKey = (kind: Kind, userId: string) => `fm.sync.deletes.${kind}.${userId}`;

async function readDeletes(kind: Kind, userId: string): Promise<string[]> {
  try {
    const raw = await AsyncStorage.getItem(deletesKey(kind, userId));
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function queueDeletes(kind: Kind, userId: string, ids: string[]): Promise<void> {
  const current = await readDeletes(kind, userId);
  const next = Array.from(new Set([...current, ...ids]));
  await AsyncStorage.setItem(deletesKey(kind, userId), JSON.stringify(next)).catch(() => {});
}

async function dropDeletes(kind: Kind, userId: string, sent: string[]): Promise<void> {
  const sentSet = new Set(sent);
  const remaining = (await readDeletes(kind, userId)).filter(id => !sentSet.has(id));
  await AsyncStorage.setItem(deletesKey(kind, userId), JSON.stringify(remaining)).catch(() => {});
}

export async function resetSyncState(kind: Kind, userId: string): Promise<void> {
  await AsyncStorage.multiRemove([cursorKey(kind, userId), deletesKey(kind, userId)]).catch(() => {});
}

export interface SyncPatch<T> {
  upserts: T[];
  removeIds: Set<string>;
  /** id -> updatedAt the server accepted; only marks synced if the item wasn't edited since. */
  accepted: Map<string, number>;
  /** Local items the server doesn't know about (must be uploaded). */
  markDirty: Set<string>;
}

export interface SyncResult<T> {
  patch: SyncPatch<T>;
  pushed: number;
  pulled: number;
  error?: string;
}

const emptyPatch = <T,>(): SyncPatch<T> => ({ upserts: [], removeIds: new Set(), accepted: new Map(), markDirty: new Set() });

/** Applies a sync patch to the *current* list so edits made during a sync are never lost. */
export function applyPatch<T extends SyncItem>(list: T[], patch: SyncPatch<T>): T[] {
  // Most syncs bring nothing new; returning the same list lets callers skip saving and re-rendering.
  if (!patch.upserts.length && !patch.removeIds.size && !patch.accepted.size && !patch.markDirty.size) return list;
  const map = new Map<string, T>();
  for (const item of list) map.set(item.id, item);

  for (const remote of patch.upserts) {
    const local = map.get(remote.id);
    // Remote wins unless the local copy has unsynced, newer edits.
    if (local && !local.synced && (local.updatedAt || 0) >= (remote.updatedAt || 0)) continue;
    if (local?.synced && local.updatedAt === remote.updatedAt) continue; // already have this version
    map.set(remote.id, { ...remote, synced: true });
  }
  for (const id of patch.removeIds) map.delete(id);
  for (const id of patch.markDirty) {
    const item = map.get(id);
    if (item && item.synced) map.set(id, { ...item, synced: false });
  }
  for (const [id, version] of patch.accepted) {
    const item = map.get(id);
    if (item && (item.updatedAt || 0) === version) map.set(id, { ...item, synced: true });
  }
  const next = Array.from(map.values());
  return next.length === list.length && next.every((item, i) => item === list[i]) ? list : next;
}

export async function runSync<T extends SyncItem>(
  kind: Kind,
  userId: string,
  snapshot: T[],
  migrate: (raw: any) => T,
): Promise<SyncResult<T>> {
  const ep = ENDPOINTS[kind];
  const patch = emptyPatch<T>();
  let pushed = 0;
  let pulled = 0;

  // 1. Pull changes since the last cursor (full pull on first run).
  const cursor = Number(await AsyncStorage.getItem(cursorKey(kind, userId)).catch(() => null)) || 0;
  const pull = await apiFetch<Record<string, any>>(cursor ? `${ep.list}?since=${cursor}` : ep.list, { timeoutMs: 20000 });
  if (pull.error || !pull.data) return { patch, pushed, pulled, error: pull.error || 'Sync failed' };

  const remote: T[] = (Array.isArray(pull.data[ep.key]) ? pull.data[ep.key] : []).map(migrate);
  const remoteDeleted: string[] = Array.isArray(pull.data.deleted) ? pull.data.deleted : [];
  patch.upserts.push(...remote);
  remoteDeleted.forEach(id => patch.removeIds.add(id));
  pulled = remote.length + remoteDeleted.length;

  if (!cursor) {
    // First full pull: anything we hold as "synced" that the server lacks gets re-uploaded
    // rather than silently dropped.
    const serverIds = new Set([...remote.map(r => r.id), ...remoteDeleted]);
    for (const item of snapshot) if (item.synced && !serverIds.has(item.id)) patch.markDirty.add(item.id);
  }

  // 2. Push local changes (computed against the pulled state).
  const working = applyPatch(snapshot, patch);
  const dirty = working.filter(i => !i.synced);
  const deletes = await readDeletes(kind, userId);
  const rounds = Math.max(Math.ceil(dirty.length / BATCH), Math.ceil(deletes.length / BATCH));

  for (let r = 0; r < rounds; r++) {
    const items = dirty.slice(r * BATCH, (r + 1) * BATCH);
    const deletedIds = deletes.slice(r * BATCH, (r + 1) * BATCH);
    const res = await apiFetch<{ accepted: { id: string; updatedAt: number }[]; deleted: string[]; newer: any[] }>(ep.push, {
      body: { [ep.key]: items, deletedIds },
      timeoutMs: 20000,
    });
    if (res.error || !res.data) return { patch, pushed, pulled, error: res.error || 'Sync failed' };

    (res.data.accepted || []).forEach(a => patch.accepted.set(a.id, a.updatedAt));
    (res.data.deleted || []).forEach(id => patch.removeIds.add(id));
    patch.upserts.push(...(res.data.newer || []).map(migrate));
    if (deletedIds.length) await dropDeletes(kind, userId, deletedIds);
    pushed += items.length + deletedIds.length;
  }

  if (typeof pull.data.serverTime === 'number') {
    await AsyncStorage.setItem(cursorKey(kind, userId), String(pull.data.serverTime)).catch(() => {});
  }
  return { patch, pushed, pulled };
}
