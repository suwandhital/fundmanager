import { Platform } from 'react-native';
import { secureGet } from './secureStorage';
import { uid } from './crypto';

/** Identifies this running app, so the server does not echo our own changes back to us. */
export const CLIENT_ID = uid();

export const KEY_SESSION = 'fm.session.active.v7';

const DEFAULT_API_URL = 'https://fundmanager-api-aphxbabxdvd2g5a0.uaenorth-01.azurewebsites.net';
/** Tokens older app versions stored for offline-only sessions. Never sent to the server. */
const PLACEHOLDER_TOKENS = new Set(['local_token', 'bio_offline_token']);
/** Endpoints where a 401 means "wrong credentials", not "session expired". */
const CREDENTIAL_ENDPOINTS = ['/api/auth/login', '/api/auth/register', '/api/auth/biometric/login', '/api/auth/logout', '/api/auth/password/reset'];

export function getApiBase(): string {
  const env = process.env.EXPO_PUBLIC_API_URL?.replace(/\/$/, '');
  if (env) return env;
  if (Platform.OS === 'web' && typeof window !== 'undefined' && window.location?.origin) {
    const h = window.location.hostname;
    if (h !== 'localhost' && h !== '127.0.0.1') return window.location.origin;
  }
  return DEFAULT_API_URL;
}

// ── Session token (cached in memory; SecureStore read only once) ─────────────
let cachedToken: string | null | undefined;
let unauthorizedHandler: (() => void) | null = null;

export const isRealToken = (t?: string | null): t is string => !!t && !PLACEHOLDER_TOKENS.has(t);

export function setSessionToken(token: string | null | undefined): void {
  cachedToken = isRealToken(token) ? token : null;
}

export async function getSessionToken(): Promise<string | null> {
  if (cachedToken === undefined) {
    const raw = await secureGet(KEY_SESSION);
    let t: string | null = null;
    if (raw) {
      try { t = JSON.parse(raw).token ?? null; } catch {}
    }
    setSessionToken(t);
  }
  return cachedToken ?? null;
}

/** True when the signed-in user has a server session (cloud sync possible). */
export async function hasCloudSession(): Promise<boolean> {
  return !!(await getSessionToken());
}

export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

// ── Fetch ────────────────────────────────────────────────────────────────────
export interface ApiResult<T> {
  data?: T;
  error?: string;
  status?: number;
  /** True when the request never reached the server (offline / timeout). */
  network?: boolean;
  code?: string;
}

export async function apiFetch<T>(
  path: string,
  opts: { method?: string; body?: object; timeoutMs?: number; auth?: boolean } = {},
): Promise<ApiResult<T>> {
  const { body, timeoutMs = 10000, auth = true } = opts;
  const method = opts.method || (body ? 'POST' : 'GET');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { Accept: 'application/json', 'X-Client-Id': CLIENT_ID };
    if (body) headers['Content-Type'] = 'application/json';
    const token = auth ? await getSessionToken() : null;
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`${getApiBase()}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      if (res.status === 401 && token && !CREDENTIAL_ENDPOINTS.includes(path)) unauthorizedHandler?.();
      return { error: json?.error || `Server responded with status ${res.status}`, status: res.status, code: json?.code };
    }
    return { data: json as T, status: res.status };
  } catch (err: any) {
    const aborted = err?.name === 'AbortError';
    return { error: aborted ? 'Connection timed out — please try again' : 'Server unreachable (offline)', network: true };
  } finally {
    clearTimeout(timer);
  }
}

/** Backwards-compatible signature used across the app. */
export function apiFetchWithTimeout<T>(
  path: string,
  body?: object,
  timeoutMs = 10000,
  method: string = body ? 'POST' : 'GET',
): Promise<ApiResult<T>> {
  return apiFetch<T>(path, { body, timeoutMs, method });
}
