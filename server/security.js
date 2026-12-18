/**
 * Abuse protection primitives: client identification, bounded rate limiting,
 * scanner blocking and password-hash concurrency control. No dependencies.
 *
 * State is in memory, which is correct for a single App Service instance. If
 * the app is ever scaled out, limits apply per instance.
 */
const net = require('net');

// ─── Client identity ─────────────────────────────────────────────────────────
/** Azure App Service appends the real client last in X-Forwarded-For; earlier entries are attacker-controlled. */
function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length) {
    const last = xff.split(',').pop().trim();
    if (net.isIP(last)) return last;
    // Azure sends "ip:port" or "[ipv6]:port".
    const m = last.match(/^\[([0-9a-fA-F:.]+)\](?::\d+)?$/) || last.match(/^([0-9.]+):\d+$/);
    if (m && net.isIP(m[1])) return m[1];
  }
  return req.socket.remoteAddress || 'unknown';
}

/** One IPv6 customer controls a whole /64, so limiting single addresses is useless there. */
function networkOf(ip) {
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return mapped[1];
  if (!net.isIPv6(ip)) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups =
    tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

const clientNet = req => networkOf(clientIp(req));

// ─── Bounded fixed-window counter ────────────────────────────────────────────
/** Never holds more than `maxKeys` entries, so spraying random keys cannot exhaust memory. */
class Counter {
  constructor({ windowMs, max, maxKeys = 20000 }) {
    Object.assign(this, { windowMs, max, maxKeys });
    this.hits = new Map();
  }

  _live(key) {
    const r = this.hits.get(key);
    if (r && Date.now() >= r.resetTime) {
      this.hits.delete(key);
      return undefined;
    }
    return r;
  }

  /** Counts one hit; returns true while the key is within its limit. */
  hit(key) {
    let r = this._live(key);
    if (!r) {
      // Windows are equal length, so insertion order is expiry order: the first key is the oldest.
      if (this.hits.size >= this.maxKeys) this.hits.delete(this.hits.keys().next().value);
      r = { count: 0, resetTime: Date.now() + this.windowMs };
      this.hits.set(key, r);
    }
    r.count += 1;
    return r.count <= this.max;
  }

  exceeded(key) {
    const r = this._live(key);
    return !!r && r.count >= this.max;
  }

  /** Takes back one hit (e.g. an attempt that turned out to be legitimate). */
  refund(key) {
    const r = this._live(key);
    if (r && r.count > 0) r.count -= 1;
  }

  retryAfter(key) {
    const r = this._live(key);
    return r ? Math.max(1, Math.ceil((r.resetTime - Date.now()) / 1000)) : 1;
  }
}

function tooMany(res, counter, key, message) {
  res.setHeader('Retry-After', counter.retryAfter(key));
  return res.status(429).json({ error: message || 'Too many requests. Please try again later.', code: 'RATE_LIMITED' });
}

function rateLimit({ windowMs, max, message, maxKeys, key = clientNet }) {
  const counter = new Counter({ windowMs, max, maxKeys });
  return (req, res, next) => {
    const k = key(req);
    return counter.hit(k) ? next() : tooMany(res, counter, k, message);
  };
}

// ─── Vulnerability scanners ──────────────────────────────────────────────────
// Paths that never exist here and that only automated scanners request.
const PROBE_RE =
  /(^|\/)\.(env|git|svn|aws|ssh|vscode|htaccess|htpasswd|DS_Store)|\.(php\d?|aspx?|jsp|cgi|sql|bak)$|\/(wp-(admin|login|content|includes|json)|phpmyadmin|cgi-bin|actuator|vendor\/phpunit|xmlrpc|solr|boaform|server-status)(\/|$|\.)/i;

function scannerGuard({ max = 10, windowMs = 15 * 60 * 1000 } = {}) {
  const probes = new Counter({ windowMs, max });
  return (req, res, next) => {
    const k = clientNet(req);
    if (probes.exceeded(k)) return tooMany(res, probes, k);
    let path = req.path;
    try { path = decodeURIComponent(path); } catch { return res.status(400).json({ error: 'Bad request' }); }
    if (!PROBE_RE.test(path)) return next();
    probes.hit(k);
    if (probes.exceeded(k)) console.warn(`[Security] Scanner blocked: ${k}`);
    return res.status(404).json({ error: 'Not found' });
  };
}

// ─── Password hashing gate ───────────────────────────────────────────────────
/** bcrypt is deliberately slow; unbounded parallel logins would starve every other request. */
class Gate {
  constructor({ concurrency, maxQueue }) {
    Object.assign(this, { concurrency, maxQueue, active: 0 });
    this.queue = [];
  }

  async run(fn) {
    if (this.active >= this.concurrency) {
      if (this.queue.length >= this.maxQueue) {
        throw Object.assign(new Error('Server is busy. Please try again shortly.'), { status: 503 });
      }
      await new Promise(resolve => this.queue.push(resolve)); // the finishing task hands over its slot
    } else {
      this.active += 1;
    }
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}

module.exports = { clientIp, networkOf, clientNet, Counter, Gate, rateLimit, scannerGuard, tooMany };
