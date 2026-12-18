const test = require('node:test');
const assert = require('node:assert/strict');
const { clientIp, networkOf, Counter, Gate } = require('../security');

const req = xff => ({ headers: { 'x-forwarded-for': xff }, socket: { remoteAddress: '10.0.0.1' } });

test('client IP is the entry Azure appended, not one the client forged', () => {
  assert.equal(clientIp(req('1.1.1.1, 203.0.113.9:5123')), '203.0.113.9');
  assert.equal(clientIp(req('[2001:db8::1]:443')), '2001:db8::1');
  assert.equal(clientIp(req('2001:db8::1')), '2001:db8::1');
  assert.equal(clientIp(req('<script>')), '10.0.0.1');
});

test('IPv6 addresses are grouped by /64', () => {
  assert.equal(networkOf('2001:db8:1:2::1'), networkOf('2001:db8:1:2:ffff:1:2:3'));
  assert.notEqual(networkOf('2001:db8:1:2::1'), networkOf('2001:db8:1:3::1'));
  assert.equal(networkOf('::ffff:203.0.113.9'), '203.0.113.9');
});

test('counter limits, refunds and stays bounded', () => {
  const c = new Counter({ windowMs: 60000, max: 2, maxKeys: 100 });
  assert.deepEqual([c.hit('a'), c.hit('a'), c.hit('a')], [true, true, false]);
  c.refund('a'); c.refund('a');
  assert.equal(c.hit('a'), true);
  for (let i = 0; i < 5000; i++) c.hit(`k${i}`);
  assert.equal(c.hits.size, 100);
});

test('gate caps concurrency, sheds overload and recovers after errors', async () => {
  const g = new Gate({ concurrency: 2, maxQueue: 2 });
  let active = 0, peak = 0;
  const job = async () => {
    peak = Math.max(peak, ++active);
    await new Promise(r => setImmediate(r));
    active--;
    throw new Error('job failed');
  };
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => g.run(job)));
  assert.equal(peak, 2);
  assert.equal(results.filter(r => r.reason.status === 503).length, 1);
  assert.equal(g.active, 0);
  assert.equal(await g.run(async () => 'ok'), 'ok');
});
