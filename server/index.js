require('dotenv').config();
const express = require('express');
const compression = require('compression');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { generateTransactionPDF } = require('./pdfGenerator');
const ota = require('./ota');

// ─── 1. Configuration ────────────────────────────────────────────────────────
const MONGO_URI = process.env.MONGO_URI;
const JWT_SECRET = process.env.JWT_SECRET;
const PORT = parseInt(process.env.PORT, 10) || 3001;
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const IS_PROD = process.env.NODE_ENV === 'production';
const TOKEN_TTL = process.env.JWT_TTL || '30d';

if (!MONGO_URI) {
  console.error('[FATAL] MONGO_URI is not set.');
  process.exit(1);
}
if (!JWT_SECRET) {
  console.error('[FATAL] JWT_SECRET is not set.');
  process.exit(1);
}
if (JWT_SECRET.length < 32) {
  console.warn('[SECURITY] JWT_SECRET is shorter than 32 characters. Rotate it to a long random value.');
}

// Release info written by CI (latest native build + APK download URL).
const RELEASE = (() => {
  const fallback = {
    appVersion: '1.0.0',
    runtimeVersion: null,
    apkUrl: 'https://github.com/suwandhital/fundmanager/releases/latest/download/FundManager.apk',
    releaseUrl: 'https://github.com/suwandhital/fundmanager/releases/latest',
    commit: null,
    builtAt: null,
  };
  try {
    return { ...fallback, ...JSON.parse(fs.readFileSync(path.join(__dirname, 'release.json'), 'utf8')) };
  } catch {
    return fallback;
  }
})();

const app = express();
app.disable('x-powered-by');
app.set('etag', false);

// ─── 2. Security headers ─────────────────────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  next();
});

// ─── 3. Client IP (Azure App Service puts the real client last in X-Forwarded-For) ──
function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length) {
    const last = xff.split(',').pop().trim();
    // Azure appends "ip:port"; strip the port (IPv4 or [IPv6]:port).
    const m = last.match(/^\[?([0-9a-fA-F:.]+?)\]?(?::\d+)?$/);
    if (m) return m[1];
  }
  return req.socket.remoteAddress || 'unknown';
}

// ─── 4. CORS, compression, body parsing ──────────────────────────────────────
// Native apps send no Origin header and are unaffected. Browsers are limited to our own site.
const allowedOrigins = new Set(
  [PUBLIC_URL, ...(process.env.CORS_ORIGINS || '').split(',')]
    .map(s => s.trim().replace(/\/$/, ''))
    .filter(Boolean)
);
if (!IS_PROD) ['http://localhost:8081', 'http://localhost:19006'].forEach(o => allowedOrigins.add(o));

app.use(
  cors({
    origin: (origin, cb) => cb(null, !origin || allowedOrigins.has(origin)),
    credentials: false,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 86400,
  })
);

// Don't compress OTA assets (bundles are fetched once and cached; hbc is already compact).
app.use(compression({ filter: (req, res) => !req.path.startsWith('/api/assets') && compression.filter(req, res) }));
app.use(express.json({ limit: '1mb' }));

function sanitizeNoSql(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 10) return;
  for (const key of Object.keys(obj)) {
    if (key.startsWith('$') || key.includes('.') || key === '__proto__' || key === 'constructor') delete obj[key];
    else if (typeof obj[key] === 'object') sanitizeNoSql(obj[key], depth + 1);
  }
}
app.use((req, res, next) => {
  if (req.body) sanitizeNoSql(req.body);
  next();
});

// ─── 5. Rate limiting (in-memory, fixed window) ──────────────────────────────
function createRateLimiter({ windowMs, max, message, key = clientIp }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, r] of hits) if (now > r.resetTime) hits.delete(k);
  }, 60000).unref();

  return (req, res, next) => {
    const k = key(req);
    const now = Date.now();
    let r = hits.get(k);
    if (!r || now > r.resetTime) {
      r = { count: 0, resetTime: now + windowMs };
      hits.set(k, r);
    }
    r.count += 1;
    if (r.count > max) {
      res.setHeader('Retry-After', Math.ceil((r.resetTime - now) / 1000));
      return res.status(429).json({ error: message || 'Too many requests. Please try again later.' });
    }
    next();
  };
}

const authLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 20, message: 'Too many attempts. Please try again in 15 minutes.' });
const apiLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 300, message: 'API rate limit exceeded. Please slow down.' });
const otaLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 120 });
const emailLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: 'You can email at most 5 statements per hour.',
  key: req => `u:${req.user?.id || clientIp(req)}`,
});

// ─── 6. Validation helpers ───────────────────────────────────────────────────
function cleanStr(val, maxLen = 200) {
  if (typeof val !== 'string') return '';
  return val.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, maxLen);
}
const isValidEmail = e => typeof e === 'string' && e.length <= 120 && /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(e);
const isYmd = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
const money = n => Math.round(Number(n) * 100) / 100;
const isMoney = n => Number.isFinite(Number(n)) && Number(n) > 0 && Number(n) < 1e12;
const ts = (n, fallback) => (Number.isFinite(Number(n)) && Number(n) > 0 ? Math.floor(Number(n)) : fallback);
const escapeHtml = s =>
  String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const MIN_PASSWORD = 8;
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10);

// ─── 7. Models ───────────────────────────────────────────────────────────────
mongoose.set('autoIndex', false); // indexes are built explicitly after the startup migration

const userSchema = new mongoose.Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, required: true, trim: true },
  passwordHash: { type: String, required: true },
  biometricSecret: { type: String, default: '' },
  tokenVersion: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
});
const User = mongoose.model('User', userSchema);

const transactionSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  userEmail: { type: String, default: '' }, // legacy only; never used for scoping
  txId: { type: String, required: true },
  type: { type: String, enum: ['income', 'expense'] },
  amount: Number,
  note: { type: String, default: '' },
  category: String,
  date: String,
  createdAt: Number,
  updatedAt: Number,
  time: Number,
  deleted: { type: Boolean, default: false },
  syncedAt: { type: Number, default: 0 }, // server clock, used for incremental pulls
});
transactionSchema.index({ userId: 1, txId: 1 }, { unique: true });
transactionSchema.index({ userId: 1, syncedAt: 1 });
const Tx = mongoose.model('Transaction', transactionSchema);

const loanPaymentSchema = new mongoose.Schema(
  {
    id: String, loanId: String, date: String, amount: Number,
    type: { type: String, enum: ['interest', 'principal', 'both'] },
    principalPaid: Number, interestPaid: Number, note: String, createdAt: Number,
  },
  { _id: false }
);
const loanSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  userEmail: { type: String, default: '' },
  loanId: { type: String, required: true },
  type: { type: String, enum: ['to_pay', 'to_receive'] },
  person: String,
  phone: { type: String, default: '' },
  principal: Number,
  startDate: String,
  dueDate: { type: String, default: '' },
  interestRate: { type: Number, default: 0 },
  interestType: { type: String, enum: ['none', 'monthly', 'yearly'] },
  note: { type: String, default: '' },
  payments: [loanPaymentSchema],
  status: { type: String, enum: ['active', 'settled'], default: 'active' },
  createdAt: Number,
  updatedAt: Number,
  deleted: { type: Boolean, default: false },
  syncedAt: { type: Number, default: 0 },
});
loanSchema.index({ userId: 1, loanId: 1 }, { unique: true });
loanSchema.index({ userId: 1, syncedAt: 1 });
const Loan = mongoose.model('Loan', loanSchema);

// ─── 8. One-time, idempotent data migration ──────────────────────────────────
// Older versions scoped data by userId OR email. We now scope strictly by the
// Mongo user id, so re-home legacy records and drop duplicates before the
// unique indexes are built.
async function migrate() {
  const OBJECT_ID = /^[a-f0-9]{24}$/;
  for (const [Model, idField] of [[Tx, 'txId'], [Loan, 'loanId']]) {
    const legacyEmails = await Model.distinct('userEmail', { userId: { $not: OBJECT_ID }, userEmail: { $ne: '' } });
    for (const email of legacyEmails) {
      const u = await User.findOne({ email }, { _id: 1 }).lean();
      if (u) await Model.updateMany({ userEmail: email, userId: { $not: OBJECT_ID } }, { $set: { userId: u._id.toString() } });
    }

    const dupes = await Model.aggregate([
      { $sort: { updatedAt: -1 } },
      { $group: { _id: { u: '$userId', i: `$${idField}` }, ids: { $push: '$_id' }, n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
    ]).allowDiskUse(true);
    const toDelete = dupes.flatMap(d => d.ids.slice(1));
    if (toDelete.length) await Model.deleteMany({ _id: { $in: toDelete } });

    await Model.updateMany({ syncedAt: { $exists: false } }, [{ $set: { syncedAt: { $ifNull: ['$updatedAt', 0] } } }], { updatePipeline: true });
    await Model.syncIndexes();
    if (toDelete.length) console.log(`[Migrate] ${Model.modelName}: removed ${toDelete.length} duplicates`);
  }
  await User.syncIndexes();
}

// ─── 9. Auth ─────────────────────────────────────────────────────────────────
const makeToken = user =>
  jwt.sign({ id: user._id.toString(), tv: user.tokenVersion || 0 }, JWT_SECRET, { algorithm: 'HS256', expiresIn: TOKEN_TTL });

const publicUser = u => ({
  id: u._id.toString(),
  email: u.email,
  name: u.name,
  createdAt: u.createdAt ? new Date(u.createdAt).getTime() : Date.now(),
});

async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return res.status(401).json({ error: 'Authentication required.' });
  try {
    const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    const user = await User.findById(payload.id, { email: 1, name: 1, tokenVersion: 1, createdAt: 1 }).lean();
    if (!user || (payload.tv || 0) !== (user.tokenVersion || 0)) {
      return res.status(401).json({ error: 'Session expired. Please log in again.' });
    }
    req.user = { id: user._id.toString(), email: user.email, name: user.name, doc: user };
    next();
  } catch {
    return res.status(401).json({ error: 'Session expired. Please log in again.' });
  }
}

// ─── 10. Public routes & landing page ────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'public'), { maxAge: IS_PROD ? '1h' : 0, index: 'index.html' }));

app.get(['/download/apk', '/download/FundManager.apk'], (req, res) => res.redirect(302, RELEASE.apkUrl));

app.get('/api/health', (req, res) => {
  const dbUp = mongoose.connection.readyState === 1;
  res.status(dbUp ? 200 : 503).json({ ok: dbUp, time: new Date().toISOString(), commit: RELEASE.commit });
});

app.get('/api/version', (req, res) => {
  res.setHeader('cache-control', 'public, max-age=60');
  res.json({
    name: "Suwan's FundManager",
    appVersion: RELEASE.appVersion,
    runtimeVersion: RELEASE.runtimeVersion,
    versionCode: RELEASE.versionCode || null,
    apkUrl: RELEASE.apkUrl,
    releaseUrl: RELEASE.releaseUrl,
    commit: RELEASE.commit,
    builtAt: RELEASE.builtAt,
    otaRuntimes: ota.availableRuntimes(),
  });
});

// ─── 11. Account routes ──────────────────────────────────────────────────────
app.post('/api/auth/register', authLimiter, async (req, res) => {
  try {
    const name = cleanStr(req.body.name, 60);
    const email = cleanStr(req.body.email, 120).toLowerCase();
    const password = typeof req.body.password === 'string' ? req.body.password : '';

    if (!name || !email || !password) return res.status(400).json({ error: 'Name, email, and password are required' });
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Invalid email address' });
    if (password.length < MIN_PASSWORD || password.length > 128) {
      return res.status(400).json({ error: `Password must be ${MIN_PASSWORD}–128 characters` });
    }
    if (await User.exists({ email })) return res.status(409).json({ error: 'An account with this email already exists' });

    const user = await User.create({ name, email, passwordHash: await bcrypt.hash(password, 12) });
    console.log(`[Auth] Registered user ${user._id}`);
    res.status(201).json({ user: publicUser(user), token: makeToken(user) });
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ error: 'An account with this email already exists' });
    console.error('[Auth] Register error:', err.message);
    res.status(500).json({ error: 'Registration failed. Please try again.' });
  }
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  try {
    const email = cleanStr(req.body.email, 120).toLowerCase();
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });

    const user = await User.findOne({ email });
    const valid = await bcrypt.compare(password, user ? user.passwordHash : DUMMY_HASH);
    if (!user || !valid) return res.status(401).json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' });

    res.json({ user: publicUser(user), token: makeToken(user) });
  } catch (err) {
    console.error('[Auth] Login error:', err.message);
    res.status(500).json({ error: 'Login failed. Please try again.' });
  }
});

// Rolling session: exchange a still-valid token for a fresh one.
app.post('/api/auth/refresh', apiLimiter, requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user.doc), token: makeToken(req.user.doc) });
});

const handleProfileUpdate = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const name = cleanStr(req.body.name, 60);
    const newEmail = cleanStr(req.body.newEmail, 120).toLowerCase();
    const newPassword = typeof req.body.password === 'string' ? req.body.password : '';
    const currentPassword = typeof req.body.currentPassword === 'string' ? req.body.currentPassword : '';
    const changingEmail = !!newEmail && newEmail !== user.email;
    const changingPassword = !!newPassword;

    // Sensitive changes require re-entering the current password (stolen-token protection).
    if ((changingEmail || changingPassword) && !(await bcrypt.compare(currentPassword, user.passwordHash))) {
      return res.status(403).json({ error: 'Current password is incorrect', code: 'BAD_CURRENT_PASSWORD' });
    }

    if (name) user.name = name;
    if (changingEmail) {
      if (!isValidEmail(newEmail)) return res.status(400).json({ error: 'Invalid new email address' });
      if (await User.exists({ email: newEmail, _id: { $ne: user._id } })) {
        return res.status(409).json({ error: 'Email already in use by another account' });
      }
      user.email = newEmail;
    }
    if (changingPassword) {
      if (newPassword.length < MIN_PASSWORD || newPassword.length > 128) {
        return res.status(400).json({ error: `Password must be ${MIN_PASSWORD}–128 characters` });
      }
      user.passwordHash = await bcrypt.hash(newPassword, 12);
    }
    if (changingEmail || changingPassword) {
      user.tokenVersion = (user.tokenVersion || 0) + 1; // signs out every other device
      user.biometricSecret = '';
    }

    await user.save();
    res.json({ success: true, user: publicUser(user), token: makeToken(user) });
  } catch (err) {
    console.error('[Auth] Profile update error:', err.message);
    res.status(500).json({ error: 'Failed to update profile' });
  }
};
app.put('/api/auth/profile', apiLimiter, requireAuth, handleProfileUpdate);
app.post('/api/auth/profile', apiLimiter, requireAuth, handleProfileUpdate);

app.post('/api/auth/biometric/register', apiLimiter, requireAuth, async (req, res) => {
  try {
    const secret = cleanStr(req.body.biometricSecret, 256);
    if (secret.length < 32) return res.status(400).json({ error: 'Valid biometric secret required' });
    await User.updateOne({ _id: req.user.id }, { $set: { biometricSecret: await bcrypt.hash(secret, 10) } });
    res.json({ success: true });
  } catch (err) {
    console.error('[Auth] Biometric register error:', err.message);
    res.status(500).json({ error: 'Failed to register biometric' });
  }
});

app.post('/api/auth/biometric/login', authLimiter, async (req, res) => {
  try {
    const email = cleanStr(req.body.email, 120).toLowerCase();
    const secret = cleanStr(req.body.biometricSecret, 256);
    if (!email || !secret) return res.status(400).json({ error: 'Email and biometric secret required' });

    const user = await User.findOne({ email });
    const valid = await bcrypt.compare(secret, user?.biometricSecret || DUMMY_HASH);
    if (!user || !user.biometricSecret || !valid) {
      return res.status(401).json({ error: 'Biometric login is not valid for this account. Please sign in with your password.' });
    }
    res.json({ user: publicUser(user), token: makeToken(user) });
  } catch (err) {
    console.error('[Auth] Biometric login error:', err.message);
    res.status(500).json({ error: 'Biometric login failed' });
  }
});

// ─── 12. Sync engine (transactions & loans share one implementation) ─────────
// Protocol:
//   GET  <list>?since=<serverMs>  -> { items, deleted: [ids], serverTime }
//   POST <sync> { items, deletedIds } -> { accepted: [{id, updatedAt}], deleted: [ids], newer: [items], serverTime }
// Conflict rule: last-writer-wins on the client's updatedAt; deletions are
// permanent tombstones so they propagate to every device.
const MAX_BATCH = 500;

const TX_SPEC = {
  Model: Tx,
  idField: 'txId',
  listKey: 'transactions',
  clean(t) {
    const id = cleanStr(t.id, 64);
    if (!id || !isMoney(t.amount) || !isYmd(t.date)) return null;
    const now = Date.now();
    const createdAt = ts(t.createdAt, now);
    return {
      txId: id,
      type: t.type === 'income' ? 'income' : 'expense',
      amount: money(t.amount),
      note: cleanStr(t.note || '', 120),
      category: cleanStr(t.category || 'Other', 40) || 'Other',
      date: t.date,
      createdAt,
      updatedAt: ts(t.updatedAt, now),
      time: ts(t.time, createdAt),
    };
  },
  toClient: d => ({
    id: d.txId, type: d.type, amount: d.amount, note: d.note || '', category: d.category, date: d.date,
    createdAt: d.createdAt, updatedAt: d.updatedAt, time: d.time, synced: true,
  }),
};

const LOAN_SPEC = {
  Model: Loan,
  idField: 'loanId',
  listKey: 'loans',
  clean(l) {
    const id = cleanStr(l.id, 64);
    const person = cleanStr(l.person, 60);
    if (!id || !person || !isMoney(l.principal) || !isYmd(l.startDate)) return null;
    const now = Date.now();
    const rate = Number(l.interestRate);
    const payments = (Array.isArray(l.payments) ? l.payments.slice(0, 1000) : [])
      .filter(p => p && typeof p === 'object' && isMoney(p.amount))
      .map(p => ({
        id: cleanStr(p.id, 64) || crypto.randomUUID(),
        loanId: id,
        date: isYmd(p.date) ? p.date : new Date().toISOString().slice(0, 10),
        amount: money(p.amount),
        type: ['interest', 'principal', 'both'].includes(p.type) ? p.type : 'principal',
        principalPaid: Math.max(0, money(p.principalPaid || 0) || 0),
        interestPaid: Math.max(0, money(p.interestPaid || 0) || 0),
        note: cleanStr(p.note || '', 120),
        createdAt: ts(p.createdAt, now),
      }));
    return {
      loanId: id,
      type: l.type === 'to_receive' ? 'to_receive' : 'to_pay',
      person,
      phone: cleanStr(l.phone || '', 30),
      principal: money(l.principal),
      startDate: l.startDate,
      dueDate: isYmd(l.dueDate) ? l.dueDate : '',
      interestRate: Number.isFinite(rate) && rate >= 0 && rate <= 1000 ? rate : 0,
      interestType: ['monthly', 'yearly'].includes(l.interestType) ? l.interestType : 'none',
      note: cleanStr(l.note || '', 200),
      payments,
      status: l.status === 'settled' ? 'settled' : 'active',
      createdAt: ts(l.createdAt, now),
      updatedAt: ts(l.updatedAt, now),
    };
  },
  toClient: d => ({
    id: d.loanId, type: d.type, person: d.person, phone: d.phone || '', principal: d.principal,
    startDate: d.startDate, dueDate: d.dueDate || '', interestRate: d.interestRate || 0,
    interestType: d.interestType || 'none', note: d.note || '',
    payments: (d.payments || []).map(p => ({ ...p, loanId: d.loanId })),
    status: d.status || 'active', createdAt: d.createdAt, updatedAt: d.updatedAt, synced: true,
  }),
};

function listHandler(spec) {
  return async (req, res) => {
    try {
      // Overlap the cursor slightly so writes racing with this read are never missed.
      const serverTime = Date.now() - 5000;
      const since = Number(req.query.since);
      const query = { userId: req.user.id };
      if (Number.isFinite(since) && since > 0) query.syncedAt = { $gt: since };

      const docs = await spec.Model.find(query, { _id: 0, userId: 0, userEmail: 0, __v: 0 }).limit(50000).lean();
      const items = [];
      const deleted = [];
      for (const d of docs) {
        if (d.deleted) deleted.push(d[spec.idField]);
        else items.push(spec.toClient(d));
      }
      res.json({ [spec.listKey]: items, deleted, serverTime });
    } catch (err) {
      console.error(`[Sync] List ${spec.listKey} error:`, err.message);
      res.status(500).json({ error: `Failed to fetch ${spec.listKey}` });
    }
  };
}

function syncHandler(spec) {
  return async (req, res) => {
    try {
      const incoming = Array.isArray(req.body[spec.listKey]) ? req.body[spec.listKey] : [];
      const deletedIds = (Array.isArray(req.body.deletedIds) ? req.body.deletedIds : [])
        .map(id => cleanStr(id, 64))
        .filter(Boolean);
      if (incoming.length > MAX_BATCH || deletedIds.length > MAX_BATCH) {
        return res.status(413).json({ error: `At most ${MAX_BATCH} items per sync batch` });
      }

      const userId = req.user.id;
      const now = Date.now();
      const cleaned = incoming.filter(x => x && typeof x === 'object').map(spec.clean).filter(Boolean);
      const ids = [...new Set([...cleaned.map(c => c[spec.idField]), ...deletedIds])];

      const existing = new Map();
      if (ids.length) {
        const docs = await spec.Model.find({ userId, [spec.idField]: { $in: ids } }, { _id: 0, userId: 0, userEmail: 0, __v: 0 }).lean();
        for (const d of docs) existing.set(d[spec.idField], d);
      }

      const ops = [];
      const accepted = [];
      const deleted = new Set();
      const newer = [];

      for (const id of deletedIds) {
        deleted.add(id);
        if (existing.get(id)?.deleted) continue;
        ops.push({
          updateOne: {
            filter: { userId, [spec.idField]: id },
            update: { $set: { userId, [spec.idField]: id, deleted: true, updatedAt: now, syncedAt: now } },
            upsert: true,
          },
        });
      }

      for (const item of cleaned) {
        const id = item[spec.idField];
        if (deleted.has(id)) continue;
        const prev = existing.get(id);
        if (prev?.deleted) { deleted.add(id); continue; }
        if (prev && (prev.updatedAt || 0) > item.updatedAt) { newer.push(spec.toClient(prev)); continue; }
        ops.push({
          updateOne: {
            filter: { userId, [spec.idField]: id },
            update: { $set: { ...item, userId, deleted: false, syncedAt: now } },
            upsert: true,
          },
        });
        accepted.push({ id, updatedAt: item.updatedAt });
      }

      if (ops.length) await spec.Model.bulkWrite(ops, { ordered: false });
      res.json({ success: true, accepted, deleted: [...deleted], newer, count: accepted.length, serverTime: now });
    } catch (err) {
      console.error(`[Sync] Push ${spec.listKey} error:`, err.message);
      res.status(500).json({ error: `Failed to synchronize ${spec.listKey}` });
    }
  };
}

function deleteHandler(spec, param) {
  return async (req, res) => {
    try {
      const id = cleanStr(req.params[param], 64);
      if (!id) return res.status(400).json({ error: 'Valid id required' });
      const now = Date.now();
      await spec.Model.updateOne(
        { userId: req.user.id, [spec.idField]: id },
        { $set: { userId: req.user.id, [spec.idField]: id, deleted: true, updatedAt: now, syncedAt: now } },
        { upsert: true }
      );
      res.json({ success: true });
    } catch (err) {
      console.error(`[Sync] Delete ${spec.listKey} error:`, err.message);
      res.status(500).json({ error: 'Failed to delete' });
    }
  };
}

app.get('/api/transactions', apiLimiter, requireAuth, listHandler(TX_SPEC));
app.post('/api/sync', apiLimiter, requireAuth, syncHandler(TX_SPEC));
app.delete('/api/transactions/:txId', apiLimiter, requireAuth, deleteHandler(TX_SPEC, 'txId'));

app.get('/api/loans', apiLimiter, requireAuth, listHandler(LOAN_SPEC));
app.post('/api/loans/sync', apiLimiter, requireAuth, syncHandler(LOAN_SPEC));
app.delete('/api/loans/:loanId', apiLimiter, requireAuth, deleteHandler(LOAN_SPEC, 'loanId'));

// ─── 13. Email statement export (authenticated, rate-limited, escaped) ───────
let testTransporter = null;
async function getEmailTransporter() {
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    const port = Number(process.env.SMTP_PORT) || 587;
    return {
      transporter: nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port,
        secure: process.env.SMTP_SECURE === 'true' || port === 465,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      }),
      from: process.env.SMTP_FROM || `FundManager <${process.env.SMTP_USER}>`,
      isTest: false,
    };
  }
  if (IS_PROD) throw Object.assign(new Error('Email delivery is not configured on the server.'), { expose: true });
  if (!testTransporter) {
    const acct = await nodemailer.createTestAccount();
    testTransporter = {
      transporter: nodemailer.createTransport({ host: 'smtp.ethereal.email', port: 587, auth: { user: acct.user, pass: acct.pass } }),
      from: '"FundManager" <no-reply@fundmanager.local>',
      isTest: true,
    };
  }
  return testTransporter;
}

app.post('/api/export/email', apiLimiter, requireAuth, emailLimiter, async (req, res) => {
  try {
    const target = cleanStr(req.body.targetEmail || req.user.email, 120).toLowerCase();
    if (!isValidEmail(target)) return res.status(400).json({ error: 'A valid email address is required.' });

    const list = (Array.isArray(req.body.transactions) ? req.body.transactions : [])
      .slice(0, 3000)
      .filter(t => t && typeof t === 'object')
      .map(t => ({
        date: isYmd(t.date) ? t.date : '',
        type: t.type === 'income' ? 'income' : 'expense',
        category: cleanStr(t.category, 40),
        note: cleanStr(t.note, 120),
        amount: Number.isFinite(Number(t.amount)) ? money(t.amount) : 0,
      }));
    const f = req.body.filterSummary && typeof req.body.filterSummary === 'object' ? req.body.filterSummary : {};
    const filter = {
      type: cleanStr(f.type || 'all', 20),
      search: cleanStr(f.search || '', 60),
      range: cleanStr(f.range || 'All Recorded Dates', 60),
    };

    const pdf = await generateTransactionPDF({ user: { name: req.user.name, email: target }, filterSummary: filter, transactions: list });
    const { transporter, from, isTest } = await getEmailTransporter();
    const n = list.length;
    const plural = n === 1 ? '' : 's';
    const filename = `FundManager_Statement_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.pdf`;
    const e = escapeHtml;

    const info = await transporter.sendMail({
      from,
      to: target,
      subject: `FundManager Statement (${n} transaction${plural})`,
      text: `Hello,\n\nYour FundManager statement is attached.\n\n- Transactions: ${n}\n- Type filter: ${filter.type}\n- Search: ${filter.search || 'None'}\n- Date range: ${filter.range}\n\nRequested by ${req.user.email}.`,
      html: `
        <div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:600px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;background:#fff">
          <div style="background:#0f172a;padding:18px 20px;margin:-24px -24px 20px -24px">
            <h2 style="color:#fff;margin:0;font-size:18px">FUNDMANAGER</h2>
            <p style="color:#94a3b8;margin:4px 0 0;font-size:11px">FINANCIAL STATEMENT EXPORT</p>
          </div>
          <p style="color:#334155;font-size:14px">Your requested transaction statement is attached as a PDF.</p>
          <div style="background:#f8fafc;border:1px solid #e2e8f0;padding:14px;margin:16px 0;font-size:13px;color:#0f172a">
            <p style="margin:3px 0"><strong>Records:</strong> ${n} transaction${plural}</p>
            <p style="margin:3px 0"><strong>Type filter:</strong> ${e(filter.type.toUpperCase())}</p>
            <p style="margin:3px 0"><strong>Search:</strong> ${filter.search ? `&quot;${e(filter.search)}&quot;` : 'None'}</p>
            <p style="margin:3px 0"><strong>Date range:</strong> ${e(filter.range)}</p>
          </div>
          <p style="color:#64748b;font-size:12px">Requested by ${e(req.user.email)} from the FundManager app.</p>
        </div>`,
      attachments: [{ filename, content: pdf, contentType: 'application/pdf' }],
    });

    const previewUrl = isTest ? nodemailer.getTestMessageUrl(info) || null : null;
    res.json({ success: true, message: `Statement PDF sent to ${target}`, previewUrl, recordCount: n });
  } catch (err) {
    console.error('[Email] Export error:', err.message);
    res.status(500).json({ error: err.expose ? err.message : 'Failed to generate or send the statement' });
  }
});

// ─── 14. Self-hosted OTA updates ─────────────────────────────────────────────
ota.loadReleases();
app.get('/api/manifest', otaLimiter, ota.manifestHandler);
app.get('/api/assets', ota.assetHandler);

// ─── 15. 404 & error handling ────────────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: 'Endpoint not found' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON body' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
  console.error('[Server Error]', err.stack || err.message);
  res.status(500).json({ error: 'An unexpected internal error occurred' });
});

// ─── 16. Start ───────────────────────────────────────────────────────────────
mongoose
  .connect(MONGO_URI, { maxPoolSize: 20, serverSelectionTimeoutMS: 15000 })
  .then(async () => {
    console.log('[DB] Connected to MongoDB');
    try {
      await migrate();
    } catch (err) {
      console.error('[Migrate] Failed (server continues):', err.message);
    }
  })
  .catch(err => {
    console.error('[DB] Connection error:', (err.message || '').replace(/\/\/[^@]*@/, '//***@'));
    process.exit(1);
  });

// Listen immediately so Azure's warm-up probe succeeds; DB-backed routes queue until connected.
const server = app.listen(PORT, '0.0.0.0', () => console.log(`FundManager API listening on :${PORT}`));

function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(() => mongoose.connection.close(false).finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
