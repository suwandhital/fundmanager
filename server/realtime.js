/**
 * Live sync over WebSocket (wss://<host>/api/live).
 *
 * The socket only carries "something changed" hints; the data itself still
 * travels through the authenticated, rate-limited HTTP sync. A lost message can
 * therefore never lose data, and a hijacked socket never exposes any.
 *
 *   client -> { type: 'auth', token, clientId }     must be the first message
 *   server -> { type: 'ready' } | { type: 'changed', kind: 'tx' | 'loans' } | { type: 'beat' }
 *
 * The token is sent as a message, not in the URL, so it never reaches access logs.
 */
const { WebSocketServer } = require('ws');
const { clientNet, Counter } = require('./security');

const PATH = '/api/live';
const AUTH_TIMEOUT_MS = 8000;
const BEAT_MS = 30000;
const MAX_PER_USER = 10;
const MAX_PER_NET = 60;
const MAX_TOTAL = 5000;
const BAD_SESSION = 4401;

function createRealtime({ resolveSession, isOriginAllowed }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false, clientTracking: true });
  const users = new Map(); // userId -> Set<socket>
  const perNet = new Map();
  const connects = new Counter({ windowMs: 60 * 1000, max: 60 });

  const send = (ws, msg) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); };

  function refuse(socket, status, text) {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  function sameHost(req, origin) {
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  }

  function onUpgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    if ((req.url || '').split('?')[0] !== PATH) return refuse(socket, 404, 'Not Found');
    const origin = req.headers.origin;
    if (origin && !isOriginAllowed(origin) && !sameHost(req, origin)) return refuse(socket, 403, 'Forbidden');
    const netKey = clientNet(req);
    if (!connects.hit(netKey) || (perNet.get(netKey) || 0) >= MAX_PER_NET) return refuse(socket, 429, 'Too Many Requests');
    if (wss.clients.size >= MAX_TOTAL) return refuse(socket, 503, 'Service Unavailable');
    wss.handleUpgrade(req, socket, head, ws => onConnect(ws, netKey));
  }

  function onConnect(ws, netKey) {
    perNet.set(netKey, (perNet.get(netKey) || 0) + 1);
    ws.alive = true;
    ws.session = null;
    const authTimer = setTimeout(() => ws.close(BAD_SESSION, 'auth timeout'), AUTH_TIMEOUT_MS);

    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(authTimer);
      const left = (perNet.get(netKey) || 1) - 1;
      if (left > 0) perNet.set(netKey, left); else perNet.delete(netKey);
      const set = ws.session && users.get(ws.session.id);
      if (set) { set.delete(ws); if (!set.size) users.delete(ws.session.id); }
    });

    // Exactly one message is ever expected from a client.
    ws.once('message', async raw => {
      ws.on('message', () => ws.close(1008, 'unexpected message'));
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return ws.close(1008, 'bad message'); }
      if (msg?.type !== 'auth' || typeof msg.token !== 'string') return ws.close(1008, 'auth expected');
      let session;
      try { session = await resolveSession(msg.token); } catch { return ws.close(1013, 'try again later'); }
      if (!session) return ws.close(BAD_SESSION, 'session expired');
      if (ws.readyState !== ws.OPEN) return;
      clearTimeout(authTimer);

      ws.session = session;
      ws.clientId = typeof msg.clientId === 'string' ? msg.clientId.slice(0, 64) : '';
      const set = users.get(session.id) || new Set();
      users.set(session.id, set);
      if (set.size >= MAX_PER_USER) { const oldest = set.values().next().value; set.delete(oldest); oldest.close(1008, 'too many connections'); }
      set.add(ws);
      send(ws, { type: 'ready' });
    });
  }

  const beat = setInterval(() => {
    const now = Date.now() / 1000;
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      if (ws.session && ws.session.exp < now) { ws.close(BAD_SESSION, 'session expired'); continue; }
      ws.alive = false;
      ws.ping();
      send(ws, { type: 'beat' }); // lets the app notice a dead connection; it cannot see protocol pings
    }
  }, BEAT_MS);
  beat.unref();

  return {
    attach: server => server.on('upgrade', onUpgrade),
    /** Tells the user's other devices to pull. `exceptClientId` is the device that made the change. */
    changed(userId, kind, exceptClientId) {
      for (const ws of users.get(userId) || []) if (!exceptClientId || ws.clientId !== exceptClientId) send(ws, { type: 'changed', kind });
    },
    /** Drops sockets whose session has ended. With `keepSid`, every session except that one. */
    endSessions(userId, { sid, keepSid } = {}) {
      for (const ws of [...(users.get(userId) || [])]) {
        if (sid ? ws.session.sid === sid : !keepSid || ws.session.sid !== keepSid) ws.close(BAD_SESSION, 'session ended');
      }
    },
    close() {
      clearInterval(beat);
      for (const ws of wss.clients) ws.close(1001, 'server restarting');
    },
  };
}

module.exports = { createRealtime };
