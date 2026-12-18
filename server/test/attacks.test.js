// Runs the real server against a disposable database and attacks it.
//   docker run --rm -p 127.0.0.1:27017:27017 mongo:7
//   TEST_MONGO_URI=mongodb://127.0.0.1:27017 npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const WebSocket = require('ws');

const BASE_URI = process.env.TEST_MONGO_URI;
const SECRET = crypto.randomBytes(48).toString('hex');

test('attack suite', { skip: !BASE_URI && 'TEST_MONGO_URI is not set' }, async t => {
  // This suite writes junk and drops its database, so it must never reach a real cluster.
  assert.match(BASE_URI, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+$/, 'TEST_MONGO_URI must be a plain localhost URI');
  const uri = `${BASE_URI}/fm_attack_${crypto.randomBytes(4).toString('hex')}`;
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  const base = `http://127.0.0.1:${port}`;

  // Minimal SMTP server that records what would have been emailed.
  const mails = [];
  const smtp = net.createServer(sock => {
    let data = null;
    let buf = '';
    sock.on('error', () => {});
    sock.write('220 test\r\n');
    sock.on('data', chunk => {
      buf += chunk;
      for (let i; (i = buf.indexOf('\r\n')) >= 0; ) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (data !== null) {
          if (line === '.') { mails.push(data); data = null; sock.write('250 ok\r\n'); } else data += `${line}\n`;
        } else if (/^EHLO/i.test(line)) sock.write('250-test\r\n250 AUTH PLAIN\r\n');
        else if (/^AUTH/i.test(line)) sock.write('235 ok\r\n');
        else if (/^DATA/i.test(line)) { data = ''; sock.write('354 go\r\n'); }
        else if (/^QUIT/i.test(line)) sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
    });
  }).listen(0, '127.0.0.1');
  await once(smtp, 'listening');
  const codeFor = async (email, subject) => {
    for (let i = 0; i < 100; i++) {
      const mail = mails.findLast(m => m.includes(`To: ${email}`) && m.includes(subject));
      if (mail) { mails.splice(mails.indexOf(mail), 1); return mail.match(/ is (\d{6})/)[1]; }
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`no "${subject}" mail for ${email}\n${log}`);
  };

  const db = await mongoose.createConnection(uri).asPromise();
  const child = spawn(process.execPath, ['index.js'], {
    cwd: path.join(__dirname, '..'),
    env: { PATH: process.env.PATH, MONGO_URI: uri, JWT_SECRET: SECRET, PORT: String(port), NODE_ENV: 'production', PUBLIC_URL: base, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_USER: 'u', SMTP_PASS: 'p', SMTP_FROM: 'FundManager <no-reply@example.com>' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => (log += d));
  child.stderr.on('data', d => (log += d));
  t.after(async () => {
    const exited = child.exitCode === null ? once(child, 'exit') : null;
    child.kill();
    await exited;
    await db.dropDatabase();
    await db.close();
    smtp.close();
  });

  let n = 0;
  const freshIp = () => `198.18.${++n >> 8}.${n & 255}`;
  const call = async (url, { method, body, token, ip = freshIp(), headers = {}, raw } = {}) => {
    const res = await fetch(base + url, {
      method: method || (body || raw ? 'POST' : 'GET'),
      headers: { 'x-forwarded-for': ip, ...(body || raw ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
  const PASS = 'correct horse battery';
  const signup = async (name, ip) => {
    const r = await call('/api/auth/register', { body: { name, email: `${name}@example.com`, password: PASS }, ip });
    assert.equal(r.status, 201, r.text);
    return r.json;
  };
  const tx = (id, extra) => ({ id, type: 'income', amount: 5, date: '2026-01-01', updatedAt: 1, ...extra });

  for (let i = 0; ; i++) {
    const up = await call('/api/health').then(r => r.status === 200, () => false);
    if (up && log.includes('Connected')) break;
    assert.ok(i < 300 && child.exitCode === null, `server did not start:\n${log}`);
    await new Promise(r => setTimeout(r, 100));
  }
  // Let the startup index build finish before relying on unique indexes.
  for (let i = 0; i < 100; i++) {
    const idx = await db.collection('revokedsessions').indexes().catch(() => []);
    if (idx.length > 1) break;
    await new Promise(r => setTimeout(r, 100));
  }

  await t.test('normal use still works end to end', async () => {
    const { token } = await signup('normal');
    assert.equal((await call('/api/sync', { token, body: { transactions: [tx('a'), tx('b')] } })).json.count, 2);
    assert.equal((await call('/api/transactions', { token })).json.transactions.length, 2);
    assert.equal((await call('/api/transactions/a', { token, method: 'DELETE' })).status, 200);
    assert.deepEqual((await call('/api/transactions', { token })).json.deleted, ['a']);
    const loan = { id: 'l', person: 'P', principal: 10, startDate: '2026-01-01', updatedAt: 1 };
    assert.equal((await call('/api/loans/sync', { token, body: { loans: [loan] } })).json.count, 1);
    assert.equal((await call('/api/auth/login', { body: { email: 'normal@example.com', password: PASS } })).status, 200);
    const secret = 'x'.repeat(40);
    assert.equal((await call('/api/auth/biometric/register', { token, body: { biometricSecret: secret } })).status, 200);
    assert.equal((await call('/api/auth/biometric/login', { body: { email: 'normal@example.com', biometricSecret: secret } })).status, 200);
    const changed = await call('/api/auth/profile', { token, method: 'PUT', body: { name: 'N', password: 'another good phrase', currentPassword: PASS } });
    assert.equal(changed.status, 200, changed.text);
    assert.equal((await call('/api/transactions', { token })).status, 401, 'password change ends old sessions');
    assert.equal((await call('/api/transactions', { token: changed.json.token })).status, 200);
  });

  await t.test('forged and tampered tokens are rejected', async () => {
    const { user } = await signup('victim1');
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ id: user.id, tv: 0 })).toString('base64url')}.`;
    for (const token of [none, jwt.sign({ id: user.id, tv: 0 }, 'guess'), jwt.sign({ id: user.id, tv: 0 }, SECRET, { expiresIn: -1 }), jwt.sign({ id: user.id, tv: 9 }, SECRET)]) {
      assert.equal((await call('/api/transactions', { token })).status, 401);
    }
  });

  await t.test('logout ends that session, including refreshed copies, but not other devices', async () => {
    const { token } = await signup('leaver');
    const copy = (await call('/api/auth/refresh', { token, method: 'POST' })).json.token;
    const other = (await call('/api/auth/login', { body: { email: 'leaver@example.com', password: PASS } })).json.token;
    assert.equal((await call('/api/auth/logout', { token, method: 'POST' })).status, 200);
    assert.equal((await call('/api/transactions', { token })).status, 401);
    assert.equal((await call('/api/auth/refresh', { token: copy, method: 'POST' })).status, 401);
    assert.equal((await call('/api/transactions', { token: other })).status, 200);
  });

  await t.test('sessions issued before this version keep working and gain a revocable id', async () => {
    const { user } = await signup('oldapp');
    const legacy = jwt.sign({ id: user.id, tv: 0 }, SECRET, { expiresIn: '30d' });
    const r = await call('/api/auth/refresh', { token: legacy, method: 'POST' });
    assert.equal(r.status, 200);
    assert.ok(jwt.decode(r.json.token).sid);
  });

  await t.test('users cannot read, overwrite or delete each other\'s data', async () => {
    const a = await signup('alice');
    const b = await signup('mallory');
    await call('/api/sync', { token: a.token, body: { transactions: [tx('secret', { note: 'private' })] } });
    await call('/api/sync', { token: b.token, body: { transactions: [{ ...tx('secret', { note: 'pwned', updatedAt: 99 }), userId: a.user.id, userEmail: a.user.email }] } });
    await call('/api/transactions/secret', { token: b.token, method: 'DELETE' });
    const mine = (await call('/api/transactions', { token: a.token })).json.transactions;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].note, 'private');
  });

  await t.test('NoSQL injection and prototype pollution are inert', async () => {
    await signup('target');
    for (const body of [{ email: { $ne: null }, password: { $ne: null } }, { email: 'target@example.com', password: { $gt: '' } }, { email: ['target@example.com'], password: PASS }]) {
      assert.equal((await call('/api/auth/login', { body })).status, 400);
    }
    assert.equal((await call('/api/auth/login', { raw: '{"__proto__":{"email":"target@example.com"},"password":"x"}' })).status, 400);
    const { token } = await signup('injector');
    assert.equal((await call('/api/transactions?since[$gt]=0', { token })).json.transactions.length, 0);
  });

  await t.test('distributed password guessing is stopped without locking the owner out', async () => {
    const home = freshIp();
    await signup('brute', home);
    const guess = (password, ip) => call('/api/auth/login', { body: { email: 'brute@example.com', password }, ip });
    const codes = (await Promise.all(Array.from({ length: 30 }, (_, i) => guess(`wrong-${i}`)))).map(r => r.status);
    assert.equal(codes.filter(c => c === 401).length, 10);
    assert.equal(codes.filter(c => c === 429).length, 20);
    assert.equal((await guess(PASS)).status, 429, 'even the right password is refused from an unknown network');
    assert.equal((await guess(PASS, home)).status, 200, 'the owner can still sign in from a known network');
  });

  await t.test('unknown accounts throttle identically (no account enumeration)', async () => {
    const codes = [];
    for (let i = 0; i < 11; i++) codes.push((await call('/api/auth/login', { body: { email: 'ghost@example.com', password: 'whatever1' } })).status);
    assert.deepEqual([codes[0], codes[9], codes[10]], [401, 401, 429]);
  });

  await t.test('a stolen session cannot brute-force the password', async () => {
    const { token } = await signup('stolen');
    const codes = [];
    for (let i = 0; i < 12; i++) codes.push((await call('/api/auth/profile', { token, method: 'PUT', body: { password: 'new-password-1', currentPassword: `no${i}` } })).status);
    assert.deepEqual([codes[0], codes[9], codes[10]], [403, 403, 429]);
  });

  await t.test('mass sign-up from one network and guessable passwords are refused', async () => {
    const ip = freshIp();
    const codes = [];
    for (let i = 0; i < 11; i++) codes.push((await call('/api/auth/register', { ip, body: { name: 'x', email: 'bad', password: PASS } })).status);
    assert.equal(codes.at(-1), 429);
    for (const password of ['password123', 'aaaaaaaaaa', 'weakling@example.com', 'short']) {
      assert.equal((await call('/api/auth/register', { body: { name: 'x', email: 'weakling@example.com', password } })).status, 400);
    }
  });

  await t.test('forged X-Forwarded-For does not evade limits', async () => {
    const codes = [];
    for (let i = 0; i < 21; i++) codes.push((await call('/api/auth/login', { ip: `9.9.9.${i}, 203.0.113.77:4${i}`, body: { email: `s${i}@example.com` } })).status);
    assert.equal(codes.at(-1), 429);
  });

  await t.test('oversized, malformed and anonymous bodies are refused early', async () => {
    const big = JSON.stringify({ transactions: [], pad: 'x'.repeat(200 * 1024) });
    assert.equal((await call('/api/auth/login', { raw: big })).status, 413);
    assert.equal((await call('/api/sync', { raw: big })).status, 401);
    assert.equal((await call('/api/auth/login', { raw: '{"a":' })).status, 400);
    assert.equal((await call('/api/auth/login', { method: 'POST' })).status, 400);
    const { token } = await signup('bigbody');
    assert.equal((await call('/api/sync', { token, raw: big })).status, 200);
    assert.equal((await call('/api/sync', { token, raw: JSON.stringify({ pad: 'x'.repeat(1100 * 1024) }) })).status, 413);
  });

  await t.test('one account cannot fill the database', async () => {
    const { token, user } = await signup('hoarder');
    await db.collection('transactions').insertMany(Array.from({ length: 19999 }, (_, i) => ({ userId: user.id, txId: `f${i}`, syncedAt: 1, updatedAt: 1 })));
    assert.equal((await call('/api/sync', { token, body: { transactions: [tx('n1'), tx('n2')] } })).status, 413);
    assert.equal((await call('/api/sync', { token, body: { transactions: [tx('n1')] } })).status, 200);
    assert.equal((await call('/api/sync', { token, body: { transactions: [tx('f1', { updatedAt: 5 })] } })).status, 200, 'existing records stay editable');
    await call('/api/transactions/never-existed', { token, method: 'DELETE' });
    assert.equal(await db.collection('transactions').countDocuments({ userId: user.id }), 20000);
  });

  await t.test('email export cannot bombard one recipient from many accounts', async () => {
    const codes = [];
    for (let i = 0; i < 6; i++) {
      const { token, user } = await signup(`mailer${i}`);
      const send = () => call('/api/export/email', { token, body: { targetEmail: 'mark@example.com', filterSummary: { search: 'CLICK evil.example', range: 'evil.example' }, transactions: [tx('a')] } });
      if (i === 0) assert.equal((await send()).json.code, 'EMAIL_UNVERIFIED');
      await db.collection('users').updateOne({ _id: new mongoose.Types.ObjectId(user.id) }, { $set: { emailVerified: true } });
      codes.push((await send()).status);
    }
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 429]);
    assert.ok(mails.filter(m => m.includes('To: mark@example.com')).every(m => !m.includes('evil.example')), 'no sender-chosen text in the message');
  });

  await t.test('email verification needs the emailed code, once', async () => {
    const { token, user } = await signup('verify');
    assert.equal(user.emailVerified, false);
    const code = await codeFor('verify@example.com', 'Verify');
    const verify = c => call('/api/auth/email/verify', { token, body: { code: c } });
    assert.equal((await verify(code === '000000' ? '111111' : '000000')).status, 400);
    const ok = await verify(code);
    assert.equal(ok.json?.user?.emailVerified, true, ok.text);
    assert.equal((await verify(code)).status, 400, 'codes work once');
  });

  await t.test('password reset works, ends old sessions and reveals nothing', async () => {
    const { token } = await signup('forgetful');
    const forgot = email => call('/api/auth/password/forgot', { body: { email } });
    const [known, unknown] = [await forgot('forgetful@example.com'), await forgot('nobody@example.com')];
    assert.deepEqual([known.status, known.text], [unknown.status, unknown.text]);
    const code = await codeFor('forgetful@example.com', 'Reset');
    const r = await call('/api/auth/password/reset', { body: { email: 'forgetful@example.com', code, password: 'brand new phrase' } });
    assert.equal(r.status, 200, r.text);
    assert.equal((await call('/api/transactions', { token })).status, 401);
    assert.equal((await call('/api/transactions', { token: r.json.token })).status, 200);
    assert.equal((await call('/api/auth/login', { body: { email: 'forgetful@example.com', password: PASS } })).status, 401);
    assert.equal((await call('/api/auth/login', { body: { email: 'forgetful@example.com', password: 'brand new phrase' } })).status, 200);
  });

  await t.test('reset codes cannot be guessed, even in parallel', async () => {
    await signup('guessme');
    await call('/api/auth/password/forgot', { body: { email: 'guessme@example.com' } });
    const code = await codeFor('guessme@example.com', 'Reset');
    const wrong = Array.from({ length: 20 }, (_, i) => String(i).padStart(6, '0')).filter(c => c !== code);
    const reset = c => call('/api/auth/password/reset', { body: { email: 'guessme@example.com', code: c, password: 'attacker phrase' } });
    assert.ok((await Promise.all(wrong.map(reset))).every(r => r.status === 400));
    assert.equal((await reset(code)).status, 400, 'the code is dead after five wrong guesses');
  });

  const open = async (token, { ip = freshIp(), headers = {}, clientId = 'x' } = {}) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers: { 'x-forwarded-for': ip, ...headers } });
    ws.got = [];
    ws.on('message', m => ws.got.push(JSON.parse(m)));
    ws.closed = new Promise(resolve => ws.on('close', code => resolve(code)));
    ws.failed = new Promise(resolve => ws.on('error', e => resolve(e.message)));
    ws.next = async type => {
      for (let i = 0; i < 100; i++) {
        const at = ws.got.findIndex(m => m.type === type);
        if (at >= 0) return ws.got.splice(at, 1)[0];
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error(`no ${type} message`);
    };
    const opened = await Promise.race([once(ws, 'open').then(() => true, () => false), ws.failed.then(() => false)]);
    if (opened && token !== undefined) ws.send(JSON.stringify({ type: 'auth', token, clientId }));
    return ws;
  };

  await t.test('live sync reaches the user\'s other devices and nobody else', async () => {
    const a = await signup('liveuser');
    const b = await signup('snoop');
    const [phone, tablet, other] = await Promise.all([open(a.token, { clientId: 'phone' }), open(a.token, { clientId: 'tablet' }), open(b.token)]);
    await Promise.all([phone, tablet, other].map(w => w.next('ready')));
    await call('/api/sync', { token: a.token, headers: { 'x-client-id': 'phone' }, body: { transactions: [tx('live')] } });
    assert.deepEqual(await tablet.next('changed'), { type: 'changed', kind: 'tx' });
    await call('/api/loans/x', { token: a.token, headers: { 'x-client-id': 'phone' }, method: 'DELETE' });
    assert.equal((await tablet.next('changed')).kind, 'loans');
    assert.deepEqual([phone.got, other.got], [[], []], 'no echo to the sender, no leak to other users');
    await call('/api/auth/logout', { token: a.token, method: 'POST' });
    assert.equal(await tablet.closed, 4401, 'logout closes the live connection');
    other.close();
  });

  await t.test('live sync refuses bad sessions, foreign sites, junk and floods', async () => {
    assert.equal(await (await open('forged')).closed, 4401);
    const junk = await open();
    junk.send('not json');
    assert.equal(await junk.closed, 1008);
    const big = await open();
    big.send('x'.repeat(5000));
    assert.equal(await big.closed, 1009);
    assert.match(await (await open('x', { headers: { origin: 'https://evil.example' } })).failed, /403/);
    const ip = freshIp();
    const many = await Promise.all(Array.from({ length: 61 }, () => open(undefined, { ip })));
    assert.equal(many.filter(w => w.readyState === WebSocket.OPEN).length, 60);
    many.forEach(w => w.terminate());
    assert.equal((await call('/api/health')).status, 200);
  });

  await t.test('path traversal and scanners', async () => {
    for (const asset of ['../../../index.js', '..%2f..%2f..%2findex.js', '/etc/passwd', 'ota.json']) {
      assert.equal((await call(`/api/assets?runtimeVersion=1.0.0&asset=${asset}`)).status, 404);
    }
    assert.equal((await call('/%2e%2e%2findex.js')).text.includes('JWT_SECRET'), false);
    const ip = freshIp();
    for (let i = 0; i < 10; i++) assert.equal((await call(['/.env', '/wp-login.php', '/.git/config', '/%2eenv', '/phpmyadmin/'][i % 5], { ip })).status, 404);
    assert.equal((await call('/', { ip })).status, 429);
    assert.equal((await call('/')).status, 200, 'other visitors are unaffected');
  });

  await t.test('request floods are limited per network', async () => {
    const ip = freshIp();
    const codes = [];
    for (let i = 0; i < 13; i++) codes.push(...(await Promise.all(Array.from({ length: 50 }, () => call('/robots.txt', { ip })))).map(r => r.status));
    assert.equal(codes.filter(c => c === 429).length, 50);
  });

  await t.test('site blocks injected scripts and framing; API is uncacheable and closed to other origins', async () => {
    const home = await call('/');
    const csp = home.headers.get('content-security-policy');
    assert.ok(csp.includes("default-src 'none'") && !csp.includes('script-src') && !csp.includes('unsafe-inline') && csp.includes("frame-ancestors 'none'"));
    assert.ok(!/<style|style=|<script|\son\w+=/i.test(home.text), 'page has no inline code that the CSP would break');
    for (const [, url] of home.text.matchAll(/(?:src|href)="(\/[^"]*\.(?:css|js|png|ico))"/g)) assert.equal((await call(url)).status, 200, url);
    const api = await call('/api/health', { headers: { origin: 'https://evil.example' } });
    assert.equal(api.headers.get('access-control-allow-origin'), null);
    assert.equal(api.headers.get('cache-control'), 'no-store');
  });

  await t.test('public pages reveal nothing internal', async () => {
    const page = await call('/');
    assert.ok(!/azure|mongo|express|expo|hermes|react|github|api\/|<!--/i.test(page.text));
    assert.ok(page.text.includes('href="/download/apk"'));
    assert.deepEqual((await call('/api/health')).json, { ok: true });
    assert.deepEqual(Object.keys((await call('/api/version')).json), ['appVersion', 'runtimeVersion', 'apkUrl', 'build']);
    assert.equal(page.headers.get('x-powered-by'), null);
    const apk = await fetch(`${base}/download/apk`, { redirect: 'manual' });
    assert.equal(apk.status, 302);
    assert.match(apk.headers.get('location'), /^https:\/\/github\.com\/.+\/FundManager\.apk$/);
  });

  await t.test('a database outage does not sign devices out', async t => {
    const { token } = await signup('outage');
    try {
      await db.db.admin().command({ configureFailPoint: 'failCommand', mode: 'alwaysOn', data: { failCommands: ['find'], errorCode: 2 } });
    } catch {
      return t.skip('needs mongod --setParameter enableTestCommands=1');
    }
    try {
      assert.equal((await call('/api/transactions', { token })).status, 503);
    } finally {
      await db.db.admin().command({ configureFailPoint: 'failCommand', mode: 'off' });
    }
    assert.equal((await call('/api/transactions', { token })).status, 200);
  });

  assert.ok(!log.includes(SECRET) && !log.includes(PASS), 'logs contain no secrets');
});
