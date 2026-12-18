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
const { clientNet, Counter, Gate, rateLimit, scannerGuard, tooMany } = require('./security');
const { createRealtime } = require('./realtime');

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
    build: null, // opaque id the deploy check waits for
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
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  // The site uses no JavaScript, so none may run, whatever gets injected.
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; upgrade-insecure-requests"
  );
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store'); // routes that are cacheable override this
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  }
  next();
});

// ─── 3. Cheap rejection first: scanners and floods never reach parsing or the DB ──
app.use(scannerGuard());
app.use(rateLimit({ windowMs: 60 * 1000, max: 600 }));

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
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Client-Id'],
    maxAge: 86400,
  })
);

// Don't compress OTA assets (bundles are fetched once and cached; hbc is already compact).
app.use(compression({ filter: (req, res) => !req.path.startsWith('/api/assets') && compression.filter(req, res) }));

// Bodies are parsed per route: anonymous callers get a tiny limit, and large
// sync/export bodies are only read after the caller has authenticated.
const smallJson = express.json({ limit: '10kb' });
const largeJson = express.json({ limit: '1mb' });

function sanitizeNoSql(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 10) return;
  for (const key of Object.keys(obj)) {
    if (key.startsWith('$') || key.includes('.') || key === '__proto__' || key === 'constructor') delete obj[key];
    else if (typeof obj[key] === 'object') sanitizeNoSql(obj[key], depth + 1);
  }
}
function cleanBody(req, res, next) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) req.body = {};
  sanitizeNoSql(req.body);
  next();
}
const smallBody = [smallJson, cleanBody];
const largeBody = [largeJson, cleanBody];

// ─── 5. Rate limits ──────────────────────────────────────────────────────────
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const byUser = req => req.user.id;

const authLimiter = rateLimit({ windowMs: 15 * MIN, max: 20, message: 'Too many attempts. Please try again in 15 minutes.' });
const registerLimiter = rateLimit({ windowMs: HOUR, max: 10, message: 'Too many new accounts from this network. Please try again later.' });
const apiLimiter = rateLimit({ windowMs: MIN, max: 300, message: 'API rate limit exceeded. Please slow down.' });
const userLimiter = rateLimit({ windowMs: MIN, max: 120, key: byUser, message: 'API rate limit exceeded. Please slow down.' });
const assetLimiter = rateLimit({ windowMs: MIN, max: 300 });
const otaLimiter = rateLimit({ windowMs: MIN, max: 120 });
const emailLimiter = rateLimit({ windowMs: HOUR, max: 5, key: byUser, message: 'You can email at most 5 statements per hour.' });
const codeLimiter = rateLimit({ windowMs: HOUR, max: 5, key: byUser, message: 'Too many codes requested. Please try again later.' });
const emailNetLimiter = rateLimit({ windowMs: HOUR, max: 15, message: 'Too many statements requested. Please try again later.' });

// Per recipient and overall: throwaway accounts must not turn the export into a spam cannon.
const mailPerRecipient = new Counter({ windowMs: HOUR, max: 5 });
// Security codes have their own budgets, so statement emails can never block a password reset.
const codesPerRecipient = new Counter({ windowMs: HOUR, max: 5 });
const codesPerDay = new Counter({ windowMs: 24 * HOUR, max: Number(process.env.MAX_CODES_PER_DAY) || 300 });
const mailPerDay = new Counter({ windowMs: 24 * HOUR, max: Number(process.env.MAX_EMAILS_PER_DAY) || 200 });

// Failed passwords per account, whatever IP they come from (botnets, credential stuffing).
// Networks that signed in to the account before use a separate budget, so an
// attacker hammering an account cannot lock its owner out.
const loginFailures = new Counter({ windowMs: 15 * MIN, max: 10 });
const passwordChecks = new Counter({ windowMs: 15 * MIN, max: 10 });

const hashing = new Gate({ concurrency: 4, maxQueue: 40 });
const hashPassword = (value, rounds) => hashing.run(() => bcrypt.hash(value, rounds));
const verifyHash = (value, hash) => hashing.run(() => bcrypt.compare(value, hash));

// ─── 6. Validation helpers ───────────────────────────────────────────────────
function cleanStr(val, maxLen = 200) {
  if (typeof val !== 'string') return '';
  return val.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, maxLen);
}
const isValidEmail = e => typeof e === 'string' && e.length <= 120 && /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(e);
function isYmd(d) {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; // rejects 2026-02-31
}
const money = n => Math.round(Number(n) * 100) / 100;
const isMoney = n => Number.isFinite(Number(n)) && Number(n) > 0 && Number(n) < 1e12;
const ts = (n, fallback) => (Number.isFinite(Number(n)) && Number(n) > 0 ? Math.floor(Number(n)) : fallback);
const escapeHtml = s =>
  String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const MIN_PASSWORD = 8;
const MAX_PASSWORD = 128;
/** Returns an error message, or null if the password is acceptable. */
function passwordProblem(password, email) {
  if (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) {
    return `Password must be ${MIN_PASSWORD}–${MAX_PASSWORD} characters`;
  }
  const p = password.toLowerCase();
  if (COMMON_PASSWORDS.has(p) || new Set(p).size < 4 || p === email || p === email.split('@')[0]) {
    return 'That password is too easy to guess. Please choose a different one.';
  }
  return null;
}
// The most-tried passwords of 8+ characters in credential attacks.
const COMMON_PASSWORDS = new Set(
  ('password password1 password12 password123 password1234 password! password@123 passw0rd p@ssword p@ssw0rd p@ssw0rd123 ' +
    '12345678 123456789 1234567890 12345678910 123123123 87654321 987654321 0987654321 11223344 1q2w3e4r 1q2w3e4r5t 1qaz2wsx ' +
    'qwertyui qwertyuiop qwerty12 qwerty123 qwerty1234 asdfghjkl abcd1234 abc12345 abcd12345 a1b2c3d4 iloveyou iloveyou1 sunshine ' +
    'princess football baseball superman trustno1 letmein1 letmein123 welcome1 welcome123 admin123 admin1234 admin@123 changeme ' +
    'changeme123 test1234 test12345 nepal123 nepal1234 nepal@123 kathmandu kathmandu123 fundmanager fundmanager123').split(' ')
);
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10);

// ─── 7. Models ───────────────────────────────────────────────────────────────
mongoose.set('autoIndex', false); // indexes are built explicitly after the startup migration

const userSchema = new mongoose.Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, required: true, trim: true },
  passwordHash: { type: String, required: true },
  biometricSecret: { type: String, default: '' },
  tokenVersion: { type: Number, default: 0 },
  emailVerified: { type: Boolean, default: false },
  // One-time codes: { hash, expiresAt, attempts }. Only a keyed hash is stored.
  verifyCode: { type: Object, select: false },
  resetCode: { type: Object, select: false },
  trustedNets: { type: [String], default: [], select: false }, // keyed hashes of networks with a past successful login
  createdAt: { type: Date, default: Date.now },
});
const User = mongoose.model('User', userSchema);

// Sessions ended by logout. MongoDB removes each entry once its tokens would have expired anyway.
const revokedSessionSchema = new mongoose.Schema({ _id: String, expiresAt: { type: Date, required: true } });
revokedSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
const RevokedSession = mongoose.model('RevokedSession', revokedSessionSchema);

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
  await RevokedSession.syncIndexes();
}

// ─── 9. Auth ─────────────────────────────────────────────────────────────────
// `sid` identifies one signed-in device and survives refreshes, so logout ends exactly that session.
const makeToken = (user, sid = crypto.randomUUID()) =>
  jwt.sign({ id: user._id.toString(), tv: user.tokenVersion || 0, sid }, JWT_SECRET, { algorithm: 'HS256', expiresIn: TOKEN_TTL });

const publicUser = u => ({
  id: u._id.toString(),
  email: u.email,
  name: u.name,
  emailVerified: !!u.emailVerified,
  createdAt: u.createdAt ? new Date(u.createdAt).getTime() : Date.now(),
});

/** Returns the session for a token, or null if it is not valid. Throws only on database failure. */
async function resolveSession(token) {
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return null;
  }
  const [user, revoked] = await Promise.all([
    User.findById(payload.id, { email: 1, name: 1, tokenVersion: 1, emailVerified: 1, createdAt: 1 }).lean(),
    payload.sid ? RevokedSession.exists({ _id: payload.sid }) : null,
  ]);
  if (!user || revoked || (payload.tv || 0) !== (user.tokenVersion || 0)) return null;
  return {
    id: user._id.toString(), email: user.email, name: user.name, doc: user,
    sid: payload.sid, exp: payload.exp, ttl: payload.exp - payload.iat,
  };
}

async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return res.status(401).json({ error: 'Authentication required.' });
  try {
    req.user = await resolveSession(token);
  } catch (err) {
    // A database problem is not a bad session: a 401 here would sign every device out during an outage.
    console.error('[Auth] Session check error:', err.message);
    return res.status(503).json({ error: 'Service temporarily unavailable. Please try again.' });
  }
  if (!req.user) return res.status(401).json({ error: 'Session expired. Please log in again.' });
  req.clientId = cleanStr(req.get('x-client-id'), 64);
  next();
}

const live = createRealtime({ resolveSession, isOriginAllowed: origin => allowedOrigins.has(origin) });

const netTag = req => crypto.createHmac('sha256', JWT_SECRET).update(`net:${clientNet(req)}`).digest('base64url').slice(0, 22);
async function trustNetwork(user, tag) {
  if (user.trustedNets?.includes(tag)) return;
  await User.updateOne({ _id: user._id }, { $push: { trustedNets: { $each: [tag], $slice: -10 } } });
}

function failWith(res, err, label, message) {
  if (err.status === 503) {
    res.setHeader('Retry-After', 5);
    return res.status(503).json({ error: err.message });
  }
  console.error(`[Auth] ${label} error:`, err.message);
  return res.status(500).json({ error: message });
}

// ─── 10. Public routes & landing page ────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'public'), { maxAge: IS_PROD ? '1h' : 0, index: 'index.html' }));

app.get(['/download/apk', '/download/FundManager.apk'], (req, res) => res.redirect(302, RELEASE.apkUrl));

// Public endpoints say only what the app and the deploy check need: no versions of
// internals, commits, timestamps or infrastructure details.
app.get('/api/health', (req, res) => {
  const ok = mongoose.connection.readyState === 1;
  res.status(ok ? 200 : 503).json({ ok });
});

app.get('/api/version', (req, res) => {
  res.setHeader('cache-control', 'public, max-age=60');
  res.json({ appVersion: RELEASE.appVersion, runtimeVersion: RELEASE.runtimeVersion, apkUrl: RELEASE.apkUrl, build: RELEASE.build });
});

// ─── 11. Account routes ──────────────────────────────────────────────────────
app.post('/api/auth/register', authLimiter, registerLimiter, smallBody, async (req, res) => {
  try {
    const name = cleanStr(req.body.name, 60);
    const email = cleanStr(req.body.email, 120).toLowerCase();
    const password = typeof req.body.password === 'string' ? req.body.password : '';

    if (!name || !email || !password) return res.status(400).json({ error: 'Name, email, and password are required' });
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Invalid email address' });
    const weak = passwordProblem(password, email);
    if (weak) return res.status(400).json({ error: weak });
    if (await User.exists({ email })) return res.status(409).json({ error: 'An account with this email already exists' });

    const user = await User.create({ name, email, passwordHash: await hashPassword(password, 12), trustedNets: [netTag(req)] });
    console.log(`[Auth] Registered user ${user._id}`);
    sendCode(user, 'verify');
    res.status(201).json({ user: publicUser(user), token: makeToken(user) });
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ error: 'An account with this email already exists' });
    failWith(res, err, 'Register', 'Registration failed. Please try again.');
  }
});

app.post('/api/auth/login', authLimiter, smallBody, async (req, res) => {
  try {
    const email = cleanStr(req.body.email, 120).toLowerCase();
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });

    const user = await User.findOne({ email }).select('+trustedNets');
    const tag = netTag(req);
    const budget = user?.trustedNets?.includes(tag) ? `${email}|${tag}` : email;
    // Counted before the slow comparison so parallel guesses cannot slip past the limit.
    if (!loginFailures.hit(budget)) {
      return tooMany(res, loginFailures, budget, 'Too many failed attempts for this account. Please try again in 15 minutes.');
    }
    const valid = password.length <= MAX_PASSWORD && (await verifyHash(password, user ? user.passwordHash : DUMMY_HASH));
    if (!user || !valid) {
      if (loginFailures.exceeded(budget)) console.warn(`[Security] Password guessing throttled for ${user ? `user ${user._id}` : 'an unknown account'}`);
      return res.status(401).json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' });
    }
    loginFailures.refund(budget);
    await trustNetwork(user, tag);

    res.json({ user: publicUser(user), token: makeToken(user) });
  } catch (err) {
    failWith(res, err, 'Login', 'Login failed. Please try again.');
  }
});

// Rolling session: exchange a still-valid token for a fresh one.
app.post('/api/auth/refresh', apiLimiter, requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user.doc), token: makeToken(req.user.doc, req.user.sid) });
});

// Ends this device's session on the server, so a copied token stops working too.
app.post('/api/auth/logout', apiLimiter, requireAuth, async (req, res) => {
  try {
    if (req.user.sid) {
      const expiresAt = new Date(Date.now() + req.user.ttl * 1000);
      await RevokedSession.updateOne({ _id: req.user.sid }, { $set: { expiresAt } }, { upsert: true });
      live.endSessions(req.user.id, { sid: req.user.sid });
    }
    res.json({ success: true });
  } catch (err) {
    failWith(res, err, 'Logout', 'Logout failed');
  }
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
    if (changingEmail || changingPassword) {
      if (!passwordChecks.hit(req.user.id)) {
        return tooMany(res, passwordChecks, req.user.id, 'Too many attempts. Please try again in 15 minutes.');
      }
      if (currentPassword.length <= MAX_PASSWORD && (await verifyHash(currentPassword, user.passwordHash))) {
        passwordChecks.refund(req.user.id);
      } else return res.status(403).json({ error: 'Current password is incorrect', code: 'BAD_CURRENT_PASSWORD' });
    }

    if (name) user.name = name;
    if (changingEmail) {
      if (!isValidEmail(newEmail)) return res.status(400).json({ error: 'Invalid new email address' });
      if (await User.exists({ email: newEmail, _id: { $ne: user._id } })) {
        return res.status(409).json({ error: 'Email already in use by another account' });
      }
      user.email = newEmail;
      user.emailVerified = false;
      user.verifyCode = undefined;
      user.resetCode = undefined;
    }
    if (changingPassword) {
      const weak = passwordProblem(newPassword, user.email);
      if (weak) return res.status(400).json({ error: weak });
      user.passwordHash = await hashPassword(newPassword, 12);
    }
    if (changingEmail || changingPassword) {
      user.tokenVersion = (user.tokenVersion || 0) + 1; // signs out every other device
      user.biometricSecret = '';
    }

    await user.save();
    if (changingEmail) sendCode(user, 'verify');
    if (changingEmail || changingPassword) live.endSessions(req.user.id, { keepSid: req.user.sid });
    res.json({ success: true, user: publicUser(user), token: makeToken(user, req.user.sid) });
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ error: 'Email already in use by another account' });
    failWith(res, err, 'Profile update', 'Failed to update profile');
  }
};
app.put('/api/auth/profile', apiLimiter, requireAuth, smallBody, handleProfileUpdate);
app.post('/api/auth/profile', apiLimiter, requireAuth, smallBody, handleProfileUpdate);

// ── One-time email codes (verify address, reset password) ──
const CODE_TTL_MS = 15 * MIN;
const CODE_ATTEMPTS = 5;
const CODE_FIELD = { verify: 'verifyCode', reset: 'resetCode' };
const hashCode = (userId, purpose, code) => crypto.createHmac('sha256', JWT_SECRET).update(`code:${purpose}:${userId}:${code}`).digest('hex');

/** Emails a fresh code. Resolves to false (never throws) if it could not be sent. */
async function sendCode(user, purpose) {
  try {
    if (!emailConfigured() || !codesPerRecipient.hit(user.email) || !codesPerDay.hit('all')) return false;
    const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
    const hash = hashCode(user._id, purpose, code);
    await User.updateOne({ _id: user._id }, { $set: { [CODE_FIELD[purpose]]: { hash, expiresAt: new Date(Date.now() + CODE_TTL_MS), attempts: 0 } } });
    const what = purpose === 'reset' ? 'reset your password' : 'verify your email address';
    const { transporter, from } = await getEmailTransporter();
    await transporter.sendMail({
      from,
      to: user.email,
      subject: purpose === 'reset' ? 'Reset your FundManager password' : 'Verify your FundManager email',
      text: `Your code to ${what} is ${code}\n\nEnter it in the FundManager app within 15 minutes. Never share this code with anyone.\nIf you did not request it, you can ignore this email.`,
    });
    return true;
  } catch (err) {
    console.error(`[Email] Could not send ${purpose} code:`, err.message);
    return false;
  }
}

/** Uses up one attempt and returns the user if the code is right. Codes work once. */
async function redeemCode(filter, purpose, code) {
  const f = CODE_FIELD[purpose];
  // The attempt is counted in the same atomic step that reads the code, so parallel guesses cannot exceed the limit.
  const user = await User.findOneAndUpdate(
    { ...filter, [`${f}.expiresAt`]: { $gt: new Date() }, [`${f}.attempts`]: { $lt: CODE_ATTEMPTS } },
    { $inc: { [`${f}.attempts`]: 1 } }
  ).select(`+${f}`);
  if (!user) return null;
  const expected = Buffer.from(user[f].hash, 'hex');
  if (!crypto.timingSafeEqual(expected, Buffer.from(hashCode(user._id, purpose, code), 'hex'))) return null;
  const used = await User.updateOne({ _id: user._id, [`${f}.hash`]: user[f].hash }, { $unset: { [f]: 1 } });
  return used.modifiedCount === 1 ? user : null;
}
const BAD_CODE = { error: 'That code is wrong or has expired. Request a new one if needed.', code: 'BAD_CODE' };
const NO_EMAIL = { error: 'Email is not available right now. Please try again later.', code: 'EMAIL_UNAVAILABLE' };

app.post('/api/auth/email/code', apiLimiter, requireAuth, codeLimiter, async (req, res) => {
  if (req.user.doc.emailVerified) return res.json({ success: true, user: publicUser(req.user.doc) });
  if (!(await sendCode(req.user.doc, 'verify'))) return res.status(503).json(NO_EMAIL);
  res.json({ success: true });
});

app.post('/api/auth/email/verify', authLimiter, requireAuth, smallBody, async (req, res) => {
  try {
    const user = await redeemCode({ _id: req.user.id, email: req.user.email }, 'verify', cleanStr(req.body.code, 10));
    if (!user) return res.status(400).json(BAD_CODE);
    user.emailVerified = true;
    await User.updateOne({ _id: user._id, email: user.email }, { $set: { emailVerified: true } });
    res.json({ success: true, user: publicUser(user) });
  } catch (err) {
    failWith(res, err, 'Email verify', 'Could not verify the email');
  }
});

app.post('/api/auth/password/forgot', authLimiter, smallBody, (req, res) => {
  const email = cleanStr(req.body.email, 120).toLowerCase();
  if (!isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid email address' });
  if (!emailConfigured()) return res.status(503).json(NO_EMAIL);
  // Answer first and identically either way, so neither the reply nor its timing reveals who has an account.
  res.json({ success: true });
  User.findOne({ email }, { email: 1 }).lean()
    .then(user => user && sendCode(user, 'reset'))
    .catch(err => console.error('[Auth] Forgot password error:', err.message));
});

app.post('/api/auth/password/reset', authLimiter, smallBody, async (req, res) => {
  try {
    const email = cleanStr(req.body.email, 120).toLowerCase();
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const weak = passwordProblem(password, email);
    if (weak) return res.status(400).json({ error: weak });
    const found = await redeemCode({ email }, 'reset', cleanStr(req.body.code, 10));
    if (!found) return res.status(400).json(BAD_CODE);

    // The code proves who owns the address, so every earlier session and device credential ends here.
    const user = await User.findOneAndUpdate(
      { _id: found._id, email },
      { $set: { passwordHash: await hashPassword(password, 12), emailVerified: true, biometricSecret: '', trustedNets: [netTag(req)] }, $inc: { tokenVersion: 1 } },
      { returnDocument: 'after' }
    );
    if (!user) return res.status(400).json(BAD_CODE);
    live.endSessions(user._id.toString());
    console.log(`[Auth] Password reset for user ${user._id}`);
    res.json({ user: publicUser(user), token: makeToken(user) });
  } catch (err) {
    failWith(res, err, 'Password reset', 'Could not reset the password');
  }
});

app.post('/api/auth/biometric/register', apiLimiter, requireAuth, userLimiter, smallBody, async (req, res) => {
  try {
    const secret = cleanStr(req.body.biometricSecret, 256);
    if (secret.length < 32) return res.status(400).json({ error: 'Valid biometric secret required' });
    await User.updateOne({ _id: req.user.id }, { $set: { biometricSecret: await hashPassword(secret, 10) } });
    res.json({ success: true });
  } catch (err) {
    failWith(res, err, 'Biometric register', 'Failed to register biometric');
  }
});

app.post('/api/auth/biometric/login', authLimiter, smallBody, async (req, res) => {
  try {
    const email = cleanStr(req.body.email, 120).toLowerCase();
    const secret = cleanStr(req.body.biometricSecret, 256);
    if (!email || !secret) return res.status(400).json({ error: 'Email and biometric secret required' });

    const user = await User.findOne({ email });
    const valid = await verifyHash(secret, user?.biometricSecret || DUMMY_HASH);
    if (!user || !user.biometricSecret || !valid) {
      return res.status(401).json({ error: 'Biometric login is not valid for this account. Please sign in with your password.' });
    }
    res.json({ user: publicUser(user), token: makeToken(user) });
  } catch (err) {
    failWith(res, err, 'Biometric login', 'Biometric login failed');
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
  kind: 'tx',
  quota: 20000,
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
  kind: 'loans',
  quota: 2000,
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

/** How many more records this user may create; stops one account from filling the database. */
async function remainingQuota(spec, userId) {
  return Math.max(0, spec.quota - (await spec.Model.countDocuments({ userId })));
}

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

      const newIds = ids.filter(id => !existing.has(id));
      if (newIds.length && newIds.length > (await remainingQuota(spec, userId))) {
        return res.status(413).json({ error: `Storage limit reached (${spec.quota} ${spec.listKey} per account)`, code: 'QUOTA_EXCEEDED' });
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

      if (ops.length) {
        await spec.Model.bulkWrite(ops, { ordered: false });
        live.changed(userId, spec.kind, req.clientId);
      }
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
      const key = { userId: req.user.id, [spec.idField]: id };
      const mayCreate = (await spec.Model.exists(key)) || (await remainingQuota(spec, req.user.id)) > 0;
      await spec.Model.updateOne(
        key,
        { $set: { userId: req.user.id, [spec.idField]: id, deleted: true, updatedAt: now, syncedAt: now } },
        { upsert: !!mayCreate }
      );
      live.changed(req.user.id, spec.kind, req.clientId);
      res.json({ success: true });
    } catch (err) {
      console.error(`[Sync] Delete ${spec.listKey} error:`, err.message);
      res.status(500).json({ error: 'Failed to delete' });
    }
  };
}

app.get('/api/transactions', apiLimiter, requireAuth, userLimiter, listHandler(TX_SPEC));
app.post('/api/sync', apiLimiter, requireAuth, userLimiter, largeBody, syncHandler(TX_SPEC));
app.delete('/api/transactions/:txId', apiLimiter, requireAuth, userLimiter, deleteHandler(TX_SPEC, 'txId'));

app.get('/api/loans', apiLimiter, requireAuth, userLimiter, listHandler(LOAN_SPEC));
app.post('/api/loans/sync', apiLimiter, requireAuth, userLimiter, largeBody, syncHandler(LOAN_SPEC));
app.delete('/api/loans/:loanId', apiLimiter, requireAuth, userLimiter, deleteHandler(LOAN_SPEC, 'loanId'));

// ─── 13. Email statement export (authenticated, rate-limited, escaped) ───────
const smtpReady = !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
const emailConfigured = () => smtpReady || !IS_PROD;
if (!emailConfigured()) console.warn('[Email] SMTP is not configured: statements, email verification and password reset are unavailable.');

let mailer = null;
async function getEmailTransporter() {
  if (mailer) return mailer;
  if (smtpReady) {
    const port = Number(process.env.SMTP_PORT) || 587;
    mailer = {
      transporter: nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port,
        secure: process.env.SMTP_SECURE === 'true' || port === 465,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
        connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
      }),
      from: process.env.SMTP_FROM || `FundManager <${process.env.SMTP_USER}>`,
      isTest: false,
    };
    return mailer;
  }
  if (IS_PROD) throw Object.assign(new Error('Email delivery is not configured on the server.'), { expose: true });
  const acct = await nodemailer.createTestAccount();
  mailer = {
    transporter: nodemailer.createTransport({ host: 'smtp.ethereal.email', port: 587, auth: { user: acct.user, pass: acct.pass } }),
    from: '"FundManager" <no-reply@fundmanager.local>',
    isTest: true,
  };
  return mailer;
}

app.post('/api/export/email', apiLimiter, requireAuth, emailNetLimiter, emailLimiter, largeBody, async (req, res) => {
  try {
    const target = cleanStr(req.body.targetEmail || req.user.email, 120).toLowerCase();
    if (!isValidEmail(target)) return res.status(400).json({ error: 'A valid email address is required.' });
    if (!emailConfigured()) return res.status(503).json(NO_EMAIL);
    // Only people who proved they own an address may send mail in our name.
    if (!req.user.doc.emailVerified) {
      return res.status(403).json({ error: 'Verify your email first: open Profile and tap "Send code".', code: 'EMAIL_UNVERIFIED' });
    }
    if (!mailPerRecipient.hit(target)) {
      return tooMany(res, mailPerRecipient, target, 'This address has received too many statements. Please try again later.');
    }
    if (!mailPerDay.hit('all')) return tooMany(res, mailPerDay, 'all', 'The daily email limit has been reached. Please try again tomorrow.');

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
      // The message body must never carry sender-chosen text: it goes out under our name to any address.
      type: ['income', 'expense'].includes(f.type) ? f.type : 'all',
      search: cleanStr(f.search || '', 60), // only printed inside the PDF
      range: /^(From |Up to )?\d{4}-\d{2}-\d{2}( to \d{4}-\d{2}-\d{2})?$/.test(f.range) ? f.range : 'All Recorded Dates',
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
      text: `Hello,\n\nYour FundManager statement is attached.\n\n- Transactions: ${n}\n- Type filter: ${filter.type}\n- Date range: ${filter.range}\n\nRequested by ${req.user.email}.`,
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
app.get('/api/assets', assetLimiter, ota.assetHandler);

// ─── 15. 404 & error handling ────────────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: 'Endpoint not found' }));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON body' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
  if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: 'Bad request' });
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
live.attach(server);

// Slow-request (Slowloris) protection: idle or dripping connections are dropped.
server.headersTimeout = 15 * 1000;
server.requestTimeout = 60 * 1000;
server.maxRequestsPerSocket = 1000;

function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  live.close();
  server.close(() => mongoose.connection.close(false).finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
