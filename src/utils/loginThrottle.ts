import { secureGet, secureSet, secureDelete } from './secureStorage';

/**
 * Slows down offline password guessing on a lost or stolen phone. Online
 * attempts are limited by the server; offline there is only this.
 */
const KEY = 'fm.offline.fails.v1';
const FREE_ATTEMPTS = 5;
const MAX_WAIT_MS = 60 * 60 * 1000;

type Fails = { count: number; until: number };

async function read(): Promise<Fails> {
  try {
    const f = JSON.parse((await secureGet(KEY)) || '');
    return { count: Number(f.count) || 0, until: Number(f.until) || 0 };
  } catch {
    return { count: 0, until: 0 };
  }
}

/** Seconds left before another offline attempt is allowed (0 = allowed now). */
export async function offlineWaitSeconds(): Promise<number> {
  const { until } = await read();
  // Capped so that moving the clock back cannot lock the owner out for longer than the maximum.
  return Math.ceil(Math.min(Math.max(0, until - Date.now()), MAX_WAIT_MS) / 1000);
}

export async function recordOfflineFailure(): Promise<void> {
  const count = (await read()).count + 1;
  const wait = count < FREE_ATTEMPTS ? 0 : Math.min(30_000 * 2 ** (count - FREE_ATTEMPTS), MAX_WAIT_MS);
  await secureSet(KEY, JSON.stringify({ count, until: Date.now() + wait }));
}

export const clearOfflineFailures = (): Promise<void> => secureDelete(KEY);
