import React, { createContext, useContext, useState, useEffect, useCallback, ReactNode } from 'react';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import * as LocalAuthentication from 'expo-local-authentication';
import { User } from '../types';
import { uid, hashPassword, legacyDjb2Hash } from '../utils/crypto';

// ─── Storage Keys ─────────────────────────────────────────────────────────────
const KEY_SESSION = 'fm.session.active.v7';
const KEY_USERS = 'fm.users.local.v7';
const KEY_BIO_ENABLED = 'fm.bio.enabled.v7';
const KEY_BIO_USER = 'fm.bio.user.v1';
const KEY_BIO_SECRET = 'fm.bio.secret.v1';
const LEGACY_USERS_KEY = 'fm.users.local.v6';
const LEGACY_SESSION_KEY = 'fm.session.active.v6';
const IS_WEB = (Platform.OS as string) === 'web';

// ─── Hardware-Backed Secure Storage ───────────────────────────────────────────
async function secureSet(key: string, val: string): Promise<void> {
  if (!IS_WEB) {
    try { await SecureStore.setItemAsync(key, val, { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK }); await AsyncStorage.removeItem(key).catch(() => {}); return; }
    catch (e) { console.warn('SecureStore write fallback:', e); }
  }
  await AsyncStorage.setItem(key, val).catch(() => {});
}

async function secureGet(key: string): Promise<string | null> {
  if (!IS_WEB) {
    try { const v = await SecureStore.getItemAsync(key, { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK }); if (v !== null) return v; } catch {}
    const legacy = await AsyncStorage.getItem(key).catch(() => null);
    if (legacy && !IS_WEB) {
      try { await SecureStore.setItemAsync(key, legacy, { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK }); await AsyncStorage.removeItem(key).catch(() => {}); } catch {}
    }
    return legacy;
  }
  return await AsyncStorage.getItem(key).catch(() => null);
}

async function secureDelete(key: string): Promise<void> {
  if (!IS_WEB) { try { await SecureStore.deleteItemAsync(key); } catch {} }
  await AsyncStorage.removeItem(key).catch(() => {});
}

// ─── API ──────────────────────────────────────────────────────────────────────
export const PRODUCTION_API_URL = process.env.EXPO_PUBLIC_API_URL?.replace(/\/$/, '') || 'https://fundmanager-api-aphxbabxdvd2g5a0.uaenorth-01.azurewebsites.net';

export function getApiBase(): string {
  if (process.env.EXPO_PUBLIC_API_URL && !process.env.EXPO_PUBLIC_API_URL.includes('192.168.') && !process.env.EXPO_PUBLIC_API_URL.includes('localhost') && !process.env.EXPO_PUBLIC_API_URL.includes('10.0.')) {
    return process.env.EXPO_PUBLIC_API_URL.replace(/\/$/, '');
  }
  if (IS_WEB && typeof window !== 'undefined' && window.location) {
    const h = window.location.hostname;
    if (h && h !== 'localhost' && h !== '127.0.0.1' && !h.startsWith('192.168.')) return window.location.origin;
  }
  return PRODUCTION_API_URL;
}

export async function apiFetchWithTimeout<T>(path: string, body?: object, timeoutMs: number = 8000, method: string = body ? 'POST' : 'GET'): Promise<{ data?: T; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const rawSession = await secureGet(KEY_SESSION);
    let token = '';
    if (rawSession) { try { token = JSON.parse(rawSession).token || ''; } catch {} }
    const base = getApiBase();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: controller.signal });
    clearTimeout(timer);
    const json = await res.json().catch(() => null);
    if (!res.ok) return { error: json?.error || `Server responded with status ${res.status}` };
    return { data: json as T };
  } catch (err: any) {
    clearTimeout(timer);
    const isAbort = err?.name === 'AbortError' || err?.message?.includes('aborted');
    return { error: isAbort ? 'Connection timed out — please try again' : 'Server unreachable (offline)' };
  }
}

// ─── Local users helper (with legacy migration) ───────────────────────────────
async function loadLocalUsers(): Promise<Record<string, any>> {
  let raw = await secureGet(KEY_USERS);
  if (!raw) { raw = await secureGet(LEGACY_USERS_KEY); if (raw) { await secureSet(KEY_USERS, raw); await secureDelete(LEGACY_USERS_KEY); } }
  return raw ? JSON.parse(raw) : {};
}

// ─── Bio secret sync helper ───────────────────────────────────────────────────
async function ensureBioSecretAndRegister(user: User, token: string, enabled: boolean): Promise<void> {
  if (!enabled || token === 'local_token') return;
  let bioSecret = await secureGet(KEY_BIO_SECRET);
  if (!bioSecret) { bioSecret = uid() + uid() + uid(); await secureSet(KEY_BIO_SECRET, bioSecret); }
  await secureSet(KEY_BIO_USER, JSON.stringify({ user, token, bioSecret }));
  apiFetchWithTimeout('/api/auth/biometric/register', { biometricSecret: bioSecret }, 4000).catch(() => {});
}

// ─── Types ────────────────────────────────────────────────────────────────────
interface AuthContextType {
  user: User | null; isLoading: boolean; isBiometricAvailable: boolean; isBiometricEnabled: boolean; shouldPromptBio: boolean;
  dismissBioPrompt: () => void;
  login: (email: string, password: string) => Promise<{ success: boolean; error?: string }>;
  register: (name: string, email: string, password: string) => Promise<{ success: boolean; error?: string }>;
  loginWithBiometric: () => Promise<{ success: boolean; error?: string }>;
  enableBiometric: () => Promise<{ success: boolean; error?: string }>;
  disableBiometric: () => Promise<void>;
  updateProfile: (name: string, newPass?: string, newEmail?: string) => Promise<{ success: boolean; error?: string }>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// ─── Provider ─────────────────────────────────────────────────────────────────
export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isBiometricAvailable, setIsBiometricAvailable] = useState(false);
  const [isBiometricEnabled, setIsBiometricEnabled] = useState(false);
  const [hasPromptedBioThisSession, setHasPromptedBioThisSession] = useState(false);

  // ── Init ────────────────────────────────────────────────────────────────────
  useEffect(() => {
    const init = async () => {
      try {
        const [hasHW, enrolled] = await Promise.all([LocalAuthentication.hasHardwareAsync(), LocalAuthentication.isEnrolledAsync()]);
        setIsBiometricAvailable(hasHW && enrolled);
        setIsBiometricEnabled((await secureGet(KEY_BIO_ENABLED)) === 'true');

        let rawSession = await secureGet(KEY_SESSION);
        if (!rawSession) { rawSession = await secureGet(LEGACY_SESSION_KEY); if (rawSession) { await secureSet(KEY_SESSION, rawSession); await secureDelete(LEGACY_SESSION_KEY); } }
        if (rawSession) { try { const s = JSON.parse(rawSession); if (s?.user) setUser(s.user); } catch {} }
      } catch (err) { console.error('Auth initialization error:', err); }
      finally { setIsLoading(false); }
    };
    init();
  }, []);

  // ── Register ────────────────────────────────────────────────────────────────
  const register = useCallback(async (name: string, email: string, password: string) => {
    try {
      const n = name.trim(), e = email.trim().toLowerCase();
      if (!n || !e || !password) return { success: false, error: 'All fields required' };
      if (password.length < 4) return { success: false, error: 'Password must be at least 4 characters' };
      const pHash = await hashPassword(e, password);

      let remoteUser: User | null = null; let remoteToken = 'local_token';
      try {
        const { data, error } = await apiFetchWithTimeout<{ user: User; token: string }>('/api/auth/register', { name: n, email: e, password }, 4000);
        if (data?.user) { remoteUser = data.user; remoteToken = data.token; }
        else if (error && error !== 'Offline' && !error.includes('aborted')) return { success: false, error };
      } catch {}

      const userObj: User = remoteUser || { id: uid(), email: e, name: n, createdAt: Date.now() };
      const localUsers = await loadLocalUsers();
      localUsers[e] = { ...userObj, passwordHash: pHash, synced: !!remoteUser };
      await secureSet(KEY_USERS, JSON.stringify(localUsers));
      await secureSet(KEY_SESSION, JSON.stringify({ user: userObj, token: remoteToken }));
      setUser(userObj);
      setHasPromptedBioThisSession(false);

      const bioFlag = await secureGet(KEY_BIO_ENABLED);
      if (bioFlag === 'true') await ensureBioSecretAndRegister(userObj, remoteToken, true);

      return { success: true };
    } catch (err: any) { return { success: false, error: err?.message || 'Registration failed' }; }
  }, []);

  // ── Login ───────────────────────────────────────────────────────────────────
  const login = useCallback(async (email: string, password: string) => {
    try {
      const e = email.trim().toLowerCase();
      if (!e || !password) return { success: false, error: 'Fill in both fields' };
      if (password.length < 4) return { success: false, error: 'Password must be at least 4 characters' };
      const pHash = await hashPassword(e, password);

      let remoteUser: User | null = null; let remoteToken = 'local_token'; let serverError = '';
      try {
        const { data, error } = await apiFetchWithTimeout<{ user: User; token: string }>('/api/auth/login', { email: e, password }, 5000);
        if (data?.user) { remoteUser = data.user; remoteToken = data.token; }
        else if (error) serverError = error;
      } catch {}

      if (serverError && serverError !== 'Offline' && !serverError.includes('aborted')) return { success: false, error: serverError };

      const localUsers = await loadLocalUsers();
      let userObj: User;
      if (remoteUser) {
        userObj = remoteUser;
        localUsers[e] = { ...userObj, passwordHash: pHash, synced: true };
        await secureSet(KEY_USERS, JSON.stringify(localUsers));
      } else if (localUsers[e]) {
        const storedHash = localUsers[e].passwordHash;
        let isValid = storedHash === pHash;
        if (!isValid && storedHash === legacyDjb2Hash(e, password)) { isValid = true; localUsers[e].passwordHash = pHash; await secureSet(KEY_USERS, JSON.stringify(localUsers)); }
        if (!isValid) return { success: false, error: 'Incorrect password' };
        userObj = { id: localUsers[e].id, email: localUsers[e].email, name: localUsers[e].name, createdAt: localUsers[e].createdAt };
      } else {
        return { success: false, error: serverError === 'Offline' ? 'Server unreachable and account not cached on this device.' : (serverError || 'Account not found. Please create an account first.') };
      }

      await secureSet(KEY_SESSION, JSON.stringify({ user: userObj, token: remoteToken }));
      setUser(userObj);
      setHasPromptedBioThisSession(false);

      const bioFlag = await secureGet(KEY_BIO_ENABLED);
      if (bioFlag === 'true') await ensureBioSecretAndRegister(userObj, remoteToken, true);

      return { success: true };
    } catch (err: any) { return { success: false, error: err?.message || 'Login failed' }; }
  }, []);

  // ── Login with Biometrics ───────────────────────────────────────────────────
  const loginWithBiometric = useCallback(async () => {
    if (!isBiometricAvailable) return { success: false, error: 'Biometrics not available on this device' };
    if (!isBiometricEnabled) return { success: false, error: 'Biometric login not set up' };

    const result = await LocalAuthentication.authenticateAsync({ promptMessage: "Unlock Suwan's FundManager", fallbackLabel: 'Use password instead', cancelLabel: 'Cancel', disableDeviceFallback: false });
    if (!result.success) return { success: false, error: 'Biometric verification cancelled' };

    const bioUserRaw = await secureGet(KEY_BIO_USER);
    if (!bioUserRaw) return { success: false, error: 'No biometric account found — please login with password' };

    let bioUser: User; let bioToken = 'local_token'; let bioSecret = '';
    try {
      const parsed = JSON.parse(bioUserRaw);
      if (parsed.user) { bioUser = parsed.user; bioToken = parsed.token || 'local_token'; bioSecret = parsed.bioSecret || ''; }
      else bioUser = parsed;
    } catch { return { success: false, error: 'Corrupt biometric record — please login with password' }; }

    if (!bioSecret) bioSecret = (await secureGet(KEY_BIO_SECRET)) || '';

    if (bioSecret && bioUser.email) {
      try {
        const { data } = await apiFetchWithTimeout<{ user: User; token: string }>('/api/auth/biometric/login', { email: bioUser.email, biometricSecret: bioSecret }, 4000);
        if (data?.token) { bioToken = data.token; if (data.user) bioUser = data.user; secureSet(KEY_BIO_USER, JSON.stringify({ user: bioUser, token: bioToken, bioSecret })).catch(() => {}); }
      } catch {}
    }

    await secureSet(KEY_SESSION, JSON.stringify({ user: bioUser, token: bioToken }));
    setUser(bioUser);
    return { success: true };
  }, [isBiometricAvailable, isBiometricEnabled]);

  // ── Enable Biometric ────────────────────────────────────────────────────────
  const enableBiometric = useCallback(async () => {
    if (!isBiometricAvailable) return { success: false, error: 'Biometrics not available on this device' };

    const result = await LocalAuthentication.authenticateAsync({ promptMessage: 'Confirm fingerprint or face to enable biometric login', cancelLabel: 'Cancel', disableDeviceFallback: false });
    if (!result.success) return { success: false, error: 'Biometric confirmation cancelled' };
    if (!user) return { success: false, error: 'No active session' };

    const rawSession = await secureGet(KEY_SESSION);
    let sessionToken = 'local_token';
    if (rawSession) { try { const p = JSON.parse(rawSession); if (p.token) sessionToken = p.token; } catch {} }

    let bioSecret = await secureGet(KEY_BIO_SECRET);
    if (!bioSecret) { bioSecret = uid() + uid() + uid(); await secureSet(KEY_BIO_SECRET, bioSecret); }

    if (sessionToken && sessionToken !== 'local_token') apiFetchWithTimeout('/api/auth/biometric/register', { biometricSecret: bioSecret }, 5000).catch(() => {});

    await secureSet(KEY_BIO_USER, JSON.stringify({ user, token: sessionToken, bioSecret }));
    await secureSet(KEY_BIO_ENABLED, 'true');
    setIsBiometricEnabled(true);
    setHasPromptedBioThisSession(true);
    return { success: true };
  }, [isBiometricAvailable, user]);

  // ── Disable Biometric ───────────────────────────────────────────────────────
  const disableBiometric = useCallback(async () => {
    await secureDelete(KEY_BIO_USER);
    await secureSet(KEY_BIO_ENABLED, 'false');
    setIsBiometricEnabled(false);
  }, []);

  const dismissBioPrompt = useCallback(() => setHasPromptedBioThisSession(true), []);

  // ── Update Profile ──────────────────────────────────────────────────────────
  const updateProfile = useCallback(async (name: string, newPass?: string, newEmail?: string) => {
    if (!user) return { success: false, error: 'Not authenticated' };
    const cleanName = name.trim();
    const cleanEmail = (newEmail || user.email).trim().toLowerCase();
    if (!cleanName) return { success: false, error: 'Name cannot be empty' };
    if (!cleanEmail) return { success: false, error: 'Email cannot be empty' };

    const updatedUser: User = { ...user, name: cleanName, email: cleanEmail };
    const localUsers = await loadLocalUsers();
    const existingHash = localUsers[user.email]?.passwordHash || '';
    const pHash = newPass ? await hashPassword(cleanEmail, newPass) : existingHash;

    delete localUsers[user.email];
    localUsers[cleanEmail] = { ...updatedUser, passwordHash: pHash };
    await secureSet(KEY_USERS, JSON.stringify(localUsers));

    const rawSession = await secureGet(KEY_SESSION);
    let activeToken = 'local_token';
    if (rawSession) { try { const p = JSON.parse(rawSession); if (p.token) activeToken = p.token; } catch {} }
    await secureSet(KEY_SESSION, JSON.stringify({ user: updatedUser, token: activeToken }));
    if (isBiometricEnabled) await secureSet(KEY_BIO_USER, JSON.stringify({ user: updatedUser, token: activeToken }));
    setUser(updatedUser);

    apiFetchWithTimeout<{ success: boolean; token?: string; user?: User }>('/api/auth/profile', { userId: user.id, name: cleanName, email: user.email, newEmail: cleanEmail !== user.email ? cleanEmail : undefined, password: newPass }, 5000)
      .then(async ({ data }) => { if (data?.token) { await secureSet(KEY_SESSION, JSON.stringify({ user: updatedUser, token: data.token })); if (isBiometricEnabled) await secureSet(KEY_BIO_USER, JSON.stringify({ user: updatedUser, token: data.token })); } })
      .catch(() => {});

    return { success: true };
  }, [user, isBiometricEnabled]);

  // ── Logout ──────────────────────────────────────────────────────────────────
  const logout = useCallback(async () => {
    await secureDelete(KEY_SESSION);
    setUser(null);
  }, []);

  const shouldPromptBio = !!user && isBiometricAvailable && !isBiometricEnabled && !hasPromptedBioThisSession;

  return (
    <AuthContext.Provider value={{ user, isLoading, isBiometricAvailable, isBiometricEnabled, shouldPromptBio, dismissBioPrompt, login, register, loginWithBiometric, enableBiometric, disableBiometric, updateProfile, logout }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
};

// Final release
