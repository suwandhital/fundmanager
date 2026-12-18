import { useEffect, useLayoutEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { connectLive } from '../utils/realtime';

const POLL_LIVE_MS = 5 * 60 * 1000; // safety net while connected
const POLL_OFFLINE_MS = 60 * 1000;

/**
 * Keeps data current while the app is on screen: changes from other devices
 * arrive within moments over the live connection, with polling as a fallback
 * when it is down. Everything stops in the background to save battery.
 */
export function useLiveSync(enabled: boolean, sync: { tx: () => void; loans: () => void }) {
  const syncRef = useRef(sync);
  useLayoutEffect(() => { syncRef.current = sync; });

  useEffect(() => {
    if (!enabled) return;
    let disconnect: (() => void) | null = null;
    let poll: ReturnType<typeof setInterval> | undefined;

    const both = () => { syncRef.current.tx(); syncRef.current.loans(); };
    const pollEvery = (ms: number) => { clearInterval(poll); poll = setInterval(both, ms); };

    const start = () => {
      if (disconnect) return;
      both();
      pollEvery(POLL_OFFLINE_MS);
      disconnect = connectLive({
        onReady: () => { both(); pollEvery(POLL_LIVE_MS); },
        onDown: () => pollEvery(POLL_OFFLINE_MS),
        onChanged: kind => syncRef.current[kind](),
        onSessionEnded: both, // the server's 401 signs this device out
      });
    };
    const stop = () => {
      clearInterval(poll);
      disconnect?.();
      disconnect = null;
    };

    if (AppState.currentState !== 'background') start();
    const sub = AppState.addEventListener('change', state => {
      if (state === 'active') start();
      else if (state === 'background') stop();
    });
    return () => { sub.remove(); stop(); };
  }, [enabled]);
}
