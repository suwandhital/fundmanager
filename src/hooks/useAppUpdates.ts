import { useEffect, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import * as Updates from 'expo-updates';
import { apiFetch } from '../utils/api';
import { isTrustedUrl } from '../utils/safeLink';

/**
 * Keeps the app current with zero user effort:
 *  - JS/asset changes arrive as signed over-the-air updates. They download in
 *    the background and are applied right after launch (before the user has
 *    done anything) or the next time the app returns from the background, so an
 *    in-progress form is never wiped.
 *  - Native changes need a new APK; we compare our runtime with the latest
 *    published one and expose a download link for the banner.
 */
const LAUNCH_APPLY_WINDOW_MS = 8000;
const RECHECK_INTERVAL_MS = 30 * 60 * 1000;

export interface NativeUpdateInfo {
  apkUrl: string;
  appVersion?: string;
}

export function useAppUpdates() {
  const [nativeUpdate, setNativeUpdate] = useState<NativeUpdateInfo | null>(null);
  const pendingRef = useRef(false);
  const busyRef = useRef(false);
  const lastCheckRef = useRef(0);

  useEffect(() => {
    if (!Updates.isEnabled) return;
    const launchedAt = Date.now();
    let alive = true;

    const check = async () => {
      if (busyRef.current || pendingRef.current) return;
      busyRef.current = true;
      lastCheckRef.current = Date.now();
      try {
        const res = await Updates.checkForUpdateAsync();
        if (!res.isAvailable || !alive) return;
        const fetched = await Updates.fetchUpdateAsync();
        if (!fetched.isNew || !alive) return;
        if (Date.now() - launchedAt < LAUNCH_APPLY_WINDOW_MS) await Updates.reloadAsync();
        else pendingRef.current = true;
      } catch (err: any) {
        console.warn('[Updates] check failed:', err?.message);
      } finally {
        busyRef.current = false;
      }
    };

    const timer = setTimeout(check, 500);
    let lastState: string = AppState.currentState ?? 'active';
    const sub = AppState.addEventListener('change', next => {
      const returning = lastState.match(/inactive|background/) && next === 'active';
      lastState = next;
      if (!returning) return;
      if (pendingRef.current) {
        Updates.reloadAsync().catch(() => {});
      } else if (Date.now() - lastCheckRef.current > RECHECK_INTERVAL_MS) {
        check();
      }
    });

    return () => {
      alive = false;
      clearTimeout(timer);
      sub.remove();
    };
  }, []);

  // Native (APK) update check.
  useEffect(() => {
    if (Platform.OS !== 'android' || !Updates.runtimeVersion) return;
    let alive = true;
    apiFetch<{ runtimeVersion?: string | null; apkUrl?: string; appVersion?: string }>('/api/version', { auth: false, timeoutMs: 10000 })
      .then(({ data }) => {
        if (!alive || !data?.runtimeVersion || !isTrustedUrl(data.apkUrl)) return;
        if (data.runtimeVersion !== Updates.runtimeVersion) setNativeUpdate({ apkUrl: data.apkUrl, appVersion: data.appVersion });
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  return { nativeUpdate, dismissNativeUpdate: () => setNativeUpdate(null) };
}
