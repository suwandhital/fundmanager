import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

/** Hardware-backed storage on device (Keystore / Keychain), AsyncStorage on web. */
const IS_WEB = Platform.OS === 'web';
const OPTS = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK };

export async function secureSet(key: string, val: string): Promise<void> {
  if (!IS_WEB) {
    try {
      await SecureStore.setItemAsync(key, val, OPTS);
      await AsyncStorage.removeItem(key).catch(() => {});
      return;
    } catch (e) {
      console.warn('SecureStore write failed, falling back:', e);
    }
  }
  await AsyncStorage.setItem(key, val).catch(() => {});
}

export async function secureGet(key: string): Promise<string | null> {
  if (IS_WEB) return AsyncStorage.getItem(key).catch(() => null);
  try {
    const v = await SecureStore.getItemAsync(key, OPTS);
    if (v !== null) return v;
  } catch {}
  // Migrate values written by older versions to AsyncStorage.
  const legacy = await AsyncStorage.getItem(key).catch(() => null);
  if (legacy) {
    try {
      await SecureStore.setItemAsync(key, legacy, OPTS);
      await AsyncStorage.removeItem(key).catch(() => {});
    } catch {}
  }
  return legacy;
}

export async function secureDelete(key: string): Promise<void> {
  if (!IS_WEB) {
    try { await SecureStore.deleteItemAsync(key, OPTS); } catch {}
  }
  await AsyncStorage.removeItem(key).catch(() => {});
}
