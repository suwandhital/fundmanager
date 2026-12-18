import React, { createContext, useContext, useState, useEffect, useLayoutEffect, useCallback, useRef, ReactNode } from 'react';
import { AppState } from 'react-native';
import * as Crypto from 'expo-crypto';
import * as LocalAuthentication from 'expo-local-authentication';
import { User } from '../types';
import { hashPassword, legacyDjb2Hash } from '../utils/crypto';
import { secureGet, secureSet, secureDelete } from '../utils/secureStorage';
import { KEY_SESSION, apiFetch, getSessionToken, hasCloudSession, isRealToken, setSessionToken, setUnauthorizedHandler } from '../utils/api';
import { moveUserData } from '../utils/storage';
import { clearOfflineFailures, offlineWaitSeconds, recordOfflineFailure } from '../utils/loginThrottle';
import { useToast } from './ToastContext';

// Re-exported for existing imports.
export { apiFetchWithTimeout, getApiBase } from '../utils/api';

// ─── Storage Keys ─────────────────────────────────────────────────────────────
const KEY_USERS = 'fm.users.local.v7';
const KEY_BIO_ENABLED = 'fm.bio.enabled.v7';
const KEY_BIO_USER = 'fm.bio.user.v1';
const KEY_BIO_SECRET = 'fm.bio.secret.v1';
const LEGACY_USERS_KEY = 'fm.users.local.v6';
const LEGACY_SESSION_KEY = 'fm.session.active.v6';

export const MIN_PASSWORD_LENGTH = 8;
/** With biometrics enabled, the app locks after this long in the background (and on every cold start). */
const LOCK_AFTER_MS = 2 * 60 * 1000;

type AuthResult = { success: boolean; error?: string };
type Session = { user: User; token: string | null };

// ─── Helpers ──────────────────────────────────────────────────────────────────
async function loadLocalUsers(): Promise<Record<string, any>> {
  let raw = await secureGet(KEY_USERS);
  if (!raw) {
    raw = await secureGet(LEGACY_USERS_KEY);
    if (raw) { await secureSet(KEY_USERS, raw); await secureDelete(LEGACY_USERS_KEY); }
  }
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

async function cacheLocalUser(user: User, passwordHash: string, synced: boolean, previousEmail?: string) {
  const users = await loadLocalUsers();
  if (previousEmail && previousEmail !== user.email) delete users[previousEmail];
  users[user.email] = { ...user, passwordHash, synced };
  await secureSet(KEY_USERS, JSON.stringify(users));
}

async function saveSession(session: Session) {
  setSessionToken(session.token);
  await secureSet(KEY_SESSION, JSON.stringify({ user: session.user, token: session.token }));
}

async function readSession(): Promise<Session | null> {
  let raw = await secureGet(KEY_SESSION);
  if (!raw) {
    raw = await secureGet(LEGACY_SESSION_KEY);
    if (raw) { await secureSet(KEY_SESSION, raw); await secureDelete(LEGACY_SESSION_KEY); }
  }
  if (!raw) return null;
  try {
    const s = JSON.parse(raw);
    return s?.user ? { user: s.user, token: isRealToken(s.token) ? s.token : null } : null;
  } catch { return null; }
}

// Uses the system CSPRNG directly: a login secret must never come from a weaker fallback.
const newBioSecret = () => `${Crypto.randomUUID()}${Crypto.randomUUID()}${Crypto.randomUUID()}`.replace(/-/g, '');

async function registerBiometric(user: User, token: string | null): Promise<void> {
  let secret = await secureGet(KEY_BIO_SECRET);
  if (!secret || secret.length < 32) { secret = newBioSecret(); await secureSet(KEY_BIO_SECRET, secret); }
  await secureSet(KEY_BIO_USER, JSON.stringify({ user, token, bioSecret: secret }));
  if (token) apiFetch('/api/auth/biometric/register', { body: { biometricSecret: secret }, timeoutMs: 8000 }).catch(() => {});
}

// ─── Types ────────────────────────────────────────────────────────────────────
interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  isCloudAccount: boolean;
  isBiometricAvailable: boolean;
  isBiometricEnabled: boolean;
  shouldPromptBio: boolean;
  isLocked: boolean;
  unlock: () => Promise<AuthResult>;
  dismissBioPrompt: () => void;
  login: (email: string, password: string) => Promise<AuthResult>;
  register: (name: string, email: string, password: string) => Promise<AuthResult>;
  loginWithBiometric: () => Promise<AuthResult>;
  enableBiometric: () => Promise<AuthResult>;
  disableBiometric: () => Promise<void>;
  updateProfile: (name: string, newPass?: string, newEmail?: string, currentPassword?: string) => Promise<AuthResult>;
  logout: () => Promise<void>;
  requestPasswordReset: (email: string) => Promise<AuthResult>;
  resetPassword: (email: string, code: string, password: string) => Promise<AuthResult>;
  sendEmailCode: () => Promise<AuthResult>;
  verifyEmail: (code: string) => Promise<AuthResult>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// ─── Provider ─────────────────────────────────────────────────────────────────
export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { toast } = useToast();
  const [user, setUser] = useState<User | null>(null);
  const [isCloudAccount, setIsCloudAccount] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isBiometricAvailable, setIsBiometricAvailable] = useState(false);
  const [isBiometricEnabled, setIsBiometricEnabled] = useState(false);
  const [hasPromptedBio, setHasPromptedBio] = useState(false);
  const [isLocked, setIsLocked] = useState(false);
  const toastRef = useRef(toast);
  useLayoutEffect(() => { toastRef.current = toast; });

  const startSession = useCallback(async (session: Session) => {
    await saveSession(session);
    setIsLocked(false);
    setUser(session.user);
    setIsCloudAccount(!!session.token);
    setHasPromptedBio(false);
    if ((await secureGet(KEY_BIO_ENABLED)) === 'true') await registerBiometric(session.user, session.token);
  }, []);

  const endSession = useCallback(async () => {
    setSessionToken(null);
    await secureDelete(KEY_SESSION);
    setUser(null);
    setIsLocked(false);
    setIsCloudAccount(false);
  }, []);

  const logout = useCallback(async () => {
    // Best effort: also end the session on the server so a copied token stops working.
    if (await hasCloudSession()) apiFetch('/api/auth/logout', { method: 'POST', timeoutMs: 8000 }).catch(() => {});
    await endSession();
  }, [endSession]);

  const unlock = useCallback(async (): Promise<AuthResult> => {
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage: "Unlock Suwan's FundManager", cancelLabel: 'Cancel', disableDeviceFallback: false,
    }).catch(() => ({ success: false }));
    if (!result.success) return { success: false, error: 'Not unlocked. Try again or sign in with your password.' };
    setIsLocked(false);
    return { success: true };
  }, []);

  // Lock when returning after a while. Only real backgrounding counts: the
  // biometric prompt itself makes the app briefly "inactive".
  useEffect(() => {
    if (!user || !isBiometricEnabled) return;
    let leftAt: number | null = null;
    const sub = AppState.addEventListener('change', state => {
      if (state === 'background') leftAt = Date.now();
      else if (state === 'active' && leftAt !== null) {
        const away = Date.now() - leftAt;
        leftAt = null;
        if (away < 0 || away > LOCK_AFTER_MS) setIsLocked(true);
      }
    });
    return () => sub.remove();
  }, [user, isBiometricEnabled]);

  // ── Init: restore session, then refresh the token in the background ─────────
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [hasHW, enrolled] = await Promise.all([
          LocalAuthentication.hasHardwareAsync().catch(() => false),
          LocalAuthentication.isEnrolledAsync().catch(() => false),
        ]);
        if (!alive) return;
        setIsBiometricAvailable(hasHW && enrolled);
        const bioEnabled = (await secureGet(KEY_BIO_ENABLED)) === 'true';
        setIsBiometricEnabled(bioEnabled);

        const session = await readSession();
        setSessionToken(session?.token ?? null);
        if (session && alive) {
          setIsLocked(bioEnabled);
          setUser(session.user);
          setIsCloudAccount(!!session.token);
        }
        if (session?.token) {
          // Rolling session; a 401 here triggers the unauthorized handler (logout).
          apiFetch<{ user: User; token: string }>('/api/auth/refresh', { method: 'POST', timeoutMs: 10000 }).then(async ({ data }) => {
            // Ignore a late reply if this session was signed out or replaced meanwhile; applying it
            // would sign the user back in and skip the lock screen.
            if (!alive || !data?.token || (await getSessionToken()) !== session.token) return;
            await saveSession({ user: data.user, token: data.token });
            setUser(data.user);
          });
        }
      } catch (err) {
        console.error('Auth initialization error:', err);
      } finally {
        if (alive) setIsLoading(false);
      }
    })();
    return () => { alive = false; };
  }, []);

  // Server rejected our token (expired, password changed elsewhere, secret rotated).
  useEffect(() => {
    setUnauthorizedHandler(() => {
      endSession().then(() => toastRef.current('Session expired — please sign in again'));
    });
    return () => setUnauthorizedHandler(null);
  }, [endSession]);

  // ── Register (requires network so the account can sync) ─────────────────────
  const register = useCallback(async (name: string, email: string, password: string): Promise<AuthResult> => {
    const n = name.trim();
    const e = email.trim().toLowerCase();
    if (!n || !e || !password) return { success: false, error: 'All fields required' };
    if (password.length < MIN_PASSWORD_LENGTH) return { success: false, error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` };

    const { data, error, network } = await apiFetch<{ user: User; token: string }>('/api/auth/register', {
      body: { name: n, email: e, password }, timeoutMs: 15000, auth: false,
    });
    if (!data?.user) {
      return { success: false, error: network ? 'You need an internet connection to create an account.' : error || 'Registration failed' };
    }
    await cacheLocalUser(data.user, await hashPassword(e, password), true);
    await startSession({ user: data.user, token: data.token });
    return { success: true };
  }, [startSession]);

  // ── Login (online first; cached credentials when offline) ───────────────────
  const login = useCallback(async (email: string, password: string): Promise<AuthResult> => {
    const e = email.trim().toLowerCase();
    if (!e || !password) return { success: false, error: 'Fill in both fields' };
    const pHash = await hashPassword(e, password);
    const localUsers = await loadLocalUsers();
    const cached = localUsers[e];
    const cachedHashMatches = !!cached && (cached.passwordHash === pHash || cached.passwordHash === legacyDjb2Hash(e, password));

    const { data, error, network, code } = await apiFetch<{ user: User; token: string }>('/api/auth/login', {
      body: { email: e, password }, timeoutMs: 12000, auth: false,
    });

    if (data?.user) {
      if (cached && cached.id !== data.user.id) await moveUserData(cached.id, data.user.id);
      await cacheLocalUser(data.user, pHash, true);
      await clearOfflineFailures();
      await startSession({ user: data.user, token: data.token });
      return { success: true };
    }

    if (network) {
      if (!cached) return { success: false, error: 'Server unreachable and this account is not saved on this device.' };
      const wait = await offlineWaitSeconds();
      if (wait > 0) return { success: false, error: `Too many attempts. Try again in ${wait < 60 ? `${wait} seconds` : `${Math.ceil(wait / 60)} minutes`}.` };
      if (!cachedHashMatches) {
        await recordOfflineFailure();
        return { success: false, error: 'Incorrect password' };
      }
      await clearOfflineFailures();
      if (cached.passwordHash !== pHash) await cacheLocalUser(cached, pHash, !!cached.synced);
      const offlineUser: User = { id: cached.id, email: cached.email, name: cached.name, createdAt: cached.createdAt };
      // Keep any existing cloud token so sync resumes once back online.
      const existing = await readSession();
      await startSession({ user: offlineUser, token: existing?.user.id === offlineUser.id ? existing.token : null });
      return { success: true };
    }

    // Account created offline by an older app version: upgrade it to a cloud account.
    if (code === 'INVALID_CREDENTIALS' && cached && !cached.synced && cachedHashMatches) {
      if (password.length < MIN_PASSWORD_LENGTH) {
        return { success: false, error: `To enable cloud sync, register again with a password of at least ${MIN_PASSWORD_LENGTH} characters.` };
      }
      const reg = await apiFetch<{ user: User; token: string }>('/api/auth/register', {
        body: { name: cached.name, email: e, password }, timeoutMs: 15000, auth: false,
      });
      if (reg.data?.user) {
        await moveUserData(cached.id, reg.data.user.id);
        await cacheLocalUser(reg.data.user, pHash, true);
        await startSession({ user: reg.data.user, token: reg.data.token });
        return { success: true };
      }
      return { success: false, error: reg.error || 'Could not upgrade this offline account' };
    }

    return { success: false, error: error || 'Login failed' };
  }, [startSession]);

  // ── Emailed codes ───────────────────────────────────────────────────────────
  const requestPasswordReset = useCallback(async (email: string): Promise<AuthResult> => {
    const { data, error, network } = await apiFetch('/api/auth/password/forgot', { body: { email: email.trim().toLowerCase() }, timeoutMs: 15000, auth: false });
    if (data) return { success: true };
    return { success: false, error: network ? 'You need an internet connection to reset your password.' : error };
  }, []);

  const resetPassword = useCallback(async (email: string, code: string, password: string): Promise<AuthResult> => {
    const e = email.trim().toLowerCase();
    if (password.length < MIN_PASSWORD_LENGTH) return { success: false, error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` };
    const { data, error, network } = await apiFetch<{ user: User; token: string }>('/api/auth/password/reset', {
      body: { email: e, code: code.trim(), password }, timeoutMs: 15000, auth: false,
    });
    if (!data?.user) return { success: false, error: network ? 'You need an internet connection to reset your password.' : error };
    await cacheLocalUser(data.user, await hashPassword(e, password), true);
    await clearOfflineFailures();
    await startSession({ user: data.user, token: data.token });
    return { success: true };
  }, [startSession]);

  const applyUser = useCallback(async (next: User) => {
    const session = await readSession();
    if (session?.user.id !== next.id) return;
    await saveSession({ user: next, token: session.token });
    setUser(next);
  }, []);

  const sendEmailCode = useCallback(async (): Promise<AuthResult> => {
    const { data, error } = await apiFetch<{ user?: User }>('/api/auth/email/code', { method: 'POST', timeoutMs: 25000 });
    if (data?.user) await applyUser(data.user); // verified on another device in the meantime
    return data ? { success: true } : { success: false, error };
  }, [applyUser]);

  const verifyEmail = useCallback(async (code: string): Promise<AuthResult> => {
    const { data, error } = await apiFetch<{ user: User }>('/api/auth/email/verify', { body: { code: code.trim() }, timeoutMs: 15000 });
    if (!data?.user) return { success: false, error };
    await applyUser(data.user);
    return { success: true };
  }, [applyUser]);

  // ── Biometrics ──────────────────────────────────────────────────────────────
  const loginWithBiometric = useCallback(async (): Promise<AuthResult> => {
    if (!isBiometricAvailable) return { success: false, error: 'Biometrics not available on this device' };
    if (!isBiometricEnabled) return { success: false, error: 'Biometric login not set up' };

    const result = await LocalAuthentication.authenticateAsync({
      promptMessage: "Unlock Suwan's FundManager", fallbackLabel: 'Use password instead', cancelLabel: 'Cancel', disableDeviceFallback: false,
    });
    if (!result.success) return { success: false, error: 'Biometric verification cancelled' };

    const raw = await secureGet(KEY_BIO_USER);
    if (!raw) return { success: false, error: 'No biometric account found — please login with password' };

    let bioUser: User;
    let token: string | null = null;
    let secret = '';
    try {
      const parsed = JSON.parse(raw);
      bioUser = parsed.user || parsed;
      token = isRealToken(parsed.token) ? parsed.token : null;
      secret = parsed.bioSecret || (await secureGet(KEY_BIO_SECRET)) || '';
    } catch {
      return { success: false, error: 'Corrupt biometric record — please login with password' };
    }

    if (secret && bioUser.email) {
      const { data, network } = await apiFetch<{ user: User; token: string }>('/api/auth/biometric/login', {
        body: { email: bioUser.email, biometricSecret: secret }, timeoutMs: 8000, auth: false,
      });
      if (data?.token) {
        bioUser = data.user;
        token = data.token;
        await secureSet(KEY_BIO_USER, JSON.stringify({ user: bioUser, token, bioSecret: secret }));
      } else if (!network && token) {
        // Server explicitly rejected the device credential (e.g. password changed): require password.
        return { success: false, error: 'Please sign in with your password to re-enable biometric login.' };
      }
    }

    await saveSession({ user: bioUser, token });
    setIsLocked(false);
    setUser(bioUser);
    setIsCloudAccount(!!token);
    return { success: true };
  }, [isBiometricAvailable, isBiometricEnabled]);

  const enableBiometric = useCallback(async (): Promise<AuthResult> => {
    if (!isBiometricAvailable) return { success: false, error: 'Biometrics not available on this device' };
    if (!user) return { success: false, error: 'No active session' };
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage: 'Confirm fingerprint or face to enable biometric login', cancelLabel: 'Cancel', disableDeviceFallback: false,
    });
    if (!result.success) return { success: false, error: 'Biometric confirmation cancelled' };

    const session = await readSession();
    await registerBiometric(user, session?.token ?? null);
    await secureSet(KEY_BIO_ENABLED, 'true');
    setIsBiometricEnabled(true);
    setHasPromptedBio(true);
    return { success: true };
  }, [isBiometricAvailable, user]);

  const disableBiometric = useCallback(async () => {
    await secureDelete(KEY_BIO_USER);
    await secureDelete(KEY_BIO_SECRET);
    await secureSet(KEY_BIO_ENABLED, 'false');
    setIsBiometricEnabled(false);
  }, []);

  const dismissBioPrompt = useCallback(() => setHasPromptedBio(true), []);

  // ── Profile (server-confirmed for cloud accounts) ───────────────────────────
  const updateProfile = useCallback(async (name: string, newPass?: string, newEmail?: string, currentPassword?: string): Promise<AuthResult> => {
    if (!user) return { success: false, error: 'Not authenticated' };
    const cleanName = name.trim();
    const cleanEmail = (newEmail || user.email).trim().toLowerCase();
    const changingEmail = cleanEmail !== user.email;
    const changingPass = !!newPass;
    if (!cleanName) return { success: false, error: 'Name cannot be empty' };
    if (changingPass && newPass!.length < MIN_PASSWORD_LENGTH) return { success: false, error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` };
    if ((changingEmail || changingPass) && !currentPassword) return { success: false, error: 'Enter your current password to change email or password' };

    const localUsers = await loadLocalUsers();
    const cachedHash: string = localUsers[user.email]?.passwordHash || '';
    const session = await readSession();
    let finalUser: User = { ...user, name: cleanName, email: cleanEmail };
    let token = session?.token ?? null;

    if (token) {
      const { data, error, network } = await apiFetch<{ user: User; token: string }>('/api/auth/profile', {
        method: 'PUT',
        body: { name: cleanName, newEmail: changingEmail ? cleanEmail : undefined, password: newPass || undefined, currentPassword: currentPassword || undefined },
        timeoutMs: 15000,
      });
      if (data?.user) {
        finalUser = data.user;
        token = data.token;
      } else if (network && !changingEmail && !changingPass) {
        // Name-only change while offline: keep it locally.
      } else {
        return { success: false, error: network ? 'You need an internet connection to change email or password.' : error || 'Failed to update profile' };
      }
    } else if (changingEmail || changingPass) {
      const ok = cachedHash === (await hashPassword(user.email, currentPassword!)) || cachedHash === legacyDjb2Hash(user.email, currentPassword!);
      if (!ok) return { success: false, error: 'Current password is incorrect' };
    }

    let newHash = cachedHash;
    if (changingPass) newHash = await hashPassword(finalUser.email, newPass!);
    else if (changingEmail && currentPassword) newHash = await hashPassword(finalUser.email, currentPassword);
    await cacheLocalUser(finalUser, newHash, !!token, user.email);
    await saveSession({ user: finalUser, token });
    if (isBiometricEnabled) await registerBiometric(finalUser, token);
    setUser(finalUser);
    return { success: true };
  }, [user, isBiometricEnabled]);

  const shouldPromptBio = !!user && isBiometricAvailable && !isBiometricEnabled && !hasPromptedBio;

  return (
    <AuthContext.Provider value={{
      user, isLoading, isCloudAccount, isBiometricAvailable, isBiometricEnabled, shouldPromptBio, dismissBioPrompt, isLocked, unlock,
      login, register, loginWithBiometric, enableBiometric, disableBiometric, updateProfile, logout,
      requestPasswordReset, resetPassword, sendEmailCode, verifyEmail,
    }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
};
