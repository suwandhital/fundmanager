import AsyncStorage from '@react-native-async-storage/async-storage';
import { migrateTx, migrateLoan } from './sampleData';

/** Local-first storage for transactions & loans, keyed by user id (email key read only for legacy data). */

type Kind = 'tx' | 'loans';

const MIGRATE: Record<Kind, (raw: any) => any> = { tx: migrateTx, loans: migrateLoan };
const KEY = (kind: Kind, id: string) => `fm.${kind}.${id}`;

export async function loadCollection(
  kind: Kind,
  userId: string,
  email: string | undefined,
  legacyKey: string | undefined,
  isDemo: boolean,
  seedFn?: () => any[],
): Promise<any[]> {
  let raw = await AsyncStorage.getItem(KEY(kind, userId)).catch(() => null);
  const legacySource = !raw && email ? KEY(kind, email) : !raw && legacyKey ? legacyKey : null;
  if (legacySource) {
    raw = await AsyncStorage.getItem(legacySource).catch(() => null);
    if (raw) {
      await AsyncStorage.setItem(KEY(kind, userId), raw).catch(() => {});
      await AsyncStorage.removeItem(legacySource).catch(() => {});
    }
  }

  let list: any[] = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed.map(MIGRATE[kind]);
    } catch { list = []; }
  }

  if (list.length === 0 && isDemo && seedFn) {
    list = seedFn();
    await AsyncStorage.setItem(KEY(kind, userId), JSON.stringify(list)).catch(() => {});
  }
  return list;
}

export async function saveCollection(kind: Kind, userId: string, _email: string | undefined, list: any[]): Promise<void> {
  if (!userId) return;
  await AsyncStorage.setItem(KEY(kind, userId), JSON.stringify(list));
}

/** Copy a user's local data to a new user id (offline account upgraded to a cloud account). */
export async function moveUserData(fromId: string, toId: string): Promise<void> {
  if (!fromId || !toId || fromId === toId) return;
  for (const kind of ['tx', 'loans'] as Kind[]) {
    const raw = await AsyncStorage.getItem(KEY(kind, fromId)).catch(() => null);
    if (!raw) continue;
    const existing = await AsyncStorage.getItem(KEY(kind, toId)).catch(() => null);
    let merged: any[] = [];
    try {
      const a = existing ? JSON.parse(existing) : [];
      const b = JSON.parse(raw).map((x: any) => ({ ...x, synced: false }));
      const map = new Map<string, any>();
      [...a, ...b].forEach((x: any) => map.set(x.id, x));
      merged = Array.from(map.values());
    } catch { continue; }
    await AsyncStorage.setItem(KEY(kind, toId), JSON.stringify(merged)).catch(() => {});
    await AsyncStorage.removeItem(KEY(kind, fromId)).catch(() => {});
  }
}
