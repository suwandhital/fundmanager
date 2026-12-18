import { getApiBase, getSessionToken, CLIENT_ID } from './api';
import type { Kind } from './syncEngine';

/**
 * Live connection to the server. It only delivers "something changed" hints;
 * the data itself always comes through the normal sync, so a dropped message
 * or connection can never lose anything.
 */
const SILENCE_LIMIT_MS = 75_000; // the server beats every 30s
const MAX_BACKOFF_MS = 60_000;
const SESSION_ENDED = 4401;

interface Handlers {
  onChanged: (kind: Kind) => void;
  /** Connected (or reconnected): anything missed in between must be pulled. */
  onReady: () => void;
  onDown: () => void;
  onSessionEnded: () => void;
}

/** Opens the connection and keeps it open until the returned function is called. */
export function connectLive(handlers: Handlers): () => void {
  let stopped = false;
  let ws: WebSocket | null = null;
  let attempts = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;

  const open = async () => {
    const token = await getSessionToken();
    if (stopped || !token) return;

    const socket = new WebSocket(`${getApiBase().replace(/^http/, 'ws')}/api/live`);
    ws = socket;
    let finished = false;

    const finish = (code?: number) => {
      if (finished) return;
      finished = true;
      clearTimeout(silence);
      if (stopped) return;
      handlers.onDown();
      if (code === SESSION_ENDED) handlers.onSessionEnded();
      // Jitter keeps every device from reconnecting at once after a server restart.
      const delay = Math.min(1000 * 2 ** attempts, MAX_BACKOFF_MS);
      attempts += 1;
      retry = setTimeout(open, delay / 2 + Math.random() * (delay / 2));
    };
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(() => { socket.close(); finish(); }, SILENCE_LIMIT_MS);
    };

    socket.onopen = () => {
      heard();
      socket.send(JSON.stringify({ type: 'auth', token, clientId: CLIENT_ID }));
    };
    socket.onmessage = event => {
      heard();
      let msg: { type?: string; kind?: string };
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg.type === 'ready') { attempts = 0; handlers.onReady(); }
      else if (msg.type === 'changed' && (msg.kind === 'tx' || msg.kind === 'loans')) handlers.onChanged(msg.kind);
    };
    socket.onerror = () => {}; // always followed by onclose
    socket.onclose = event => finish(event.code);
  };

  open();
  return () => {
    stopped = true;
    clearTimeout(retry);
    clearTimeout(silence);
    ws?.close();
  };
}
