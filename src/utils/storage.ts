import AsyncStorage from '@react-native-async-storage/async-storage';
import { migrateTx, migrateLoan } from './sampleData';

/** Unified local-first storage for transactions & loans (dual key: user.id + user.email, legacy migration, demo seeding) */

type Kind = 'tx' | 'loans';

const MIGRATE: Record<Kind, (raw: any) => any> = { tx: migrateTx, loans: migrateLoan };
const KEY = (kind: Kind, id: string) => `fm.${kind === 'tx' ? 'tx' : 'loans'}.${id}`;

export async function loadCollection(
  kind: Kind,
  userId: string,
  email: string | undefined,
  legacyKey: string | undefined,
  isDemo: boolean,
  seedFn?: () => any[],
): Promise<any[]> {
  let raw = await AsyncStorage.getItem(KEY(kind, userId)).catch(() => null);
  if (!raw && email) raw = await AsyncStorage.getItem(KEY(kind, email)).catch(() => null);
  if (!raw && legacyKey) {
    raw = await AsyncStorage.getItem(legacyKey).catch(() => null);
    if (raw) {
      await AsyncStorage.setItem(KEY(kind, userId), raw).catch(() => {});
      if (email) await AsyncStorage.setItem(KEY(kind, email), raw).catch(() => {});
      await AsyncStorage.removeItem(legacyKey).catch(() => {});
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
    const json = JSON.stringify(list);
    await AsyncStorage.setItem(KEY(kind, userId), json).catch(() => {});
    if (email) await AsyncStorage.setItem(KEY(kind, email), json).catch(() => {});
  }
  return list;
}

export async function saveCollection(kind: Kind, userId: string, email: string | undefined, list: any[]): Promise<void> {
  if (!userId) return;
  const json = JSON.stringify(list);
  await AsyncStorage.setItem(KEY(kind, userId), json);
  if (email) await AsyncStorage.setItem(KEY(kind, email), json).catch(() => {});
}

// Final release
