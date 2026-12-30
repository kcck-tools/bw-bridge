// Gate for the cross-page pending store (v1.5.3 / P3: one slot per
// registrable domain; v1.5.8: WebVPN gateways get exact slots). Pure logic, no
// server involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPendingStore } from '../pending.mjs';

function store(opts = {}) {
  return createPendingStore(opts);
}

function cand(url, password = 'pw-1') {
  return { url, username: 'u1', password, name: 'N', itemId: 'i-1' };
}

test('two sites can hold candidates at the same time (the v1.5.2 bug)', () => {
  const s = store();
  assert.deepEqual(s.stash(cand('https://a.test/login', 'pw-a')), { ok: true });
  assert.deepEqual(s.stash(cand('https://b.test/login', 'pw-b')), { ok: true });
  assert.equal(s.size(), 2);
  assert.equal(s.peek('https://a.test/done').pending.password, 'pw-a');
  assert.equal(s.peek('https://b.test/done').pending.password, 'pw-b');
});

test('take consumes only its own slot', () => {
  const s = store();
  s.stash(cand('https://a.test/login', 'pw-a'));
  s.stash(cand('https://b.test/login', 'pw-b'));
  assert.equal(s.take('https://a.test/home').pending.password, 'pw-a');
  assert.equal(s.peek('https://a.test/home').pending, null, 'taken twice');
  assert.equal(s.peek('https://b.test/home').pending.password, 'pw-b', 'other slot kept');
});

test('peek does not consume', () => {
  const s = store();
  s.stash(cand('https://a.test/login'));
  assert.ok(s.peek('https://a.test/home').pending);
  assert.ok(s.peek('https://a.test/home').pending);
  assert.equal(s.size(), 1);
});

test('subdomains share a slot, unrelated domains do not', () => {
  const s = store();
  s.stash(cand('https://www.a.test/login'));
  assert.ok(s.peek('https://passport.a.test/home').pending);
  assert.equal(s.peek('https://c.test/home').pending, null);
});

test('WebVPN gateway slots are exact: http-8000 does not take the https course candidate', () => {
  const s = store();
  const h2 = 'a1a70fcd7e7e3900305ad9fc';
  const h1 = 'f3f444902632265e7b1d98e29d51367b0755';
  s.stash(cand(`https://vpn.neuq.edu.cn/http-8000/${h2}/signin`, 'pw-10-19'));
  s.stash(cand(`https://vpn.neuq.edu.cn/https/${h1}/indexcs/simple.jsp`, 'pw-course'));
  assert.equal(s.size(), 2);
  assert.equal(s.peek(`https://vpn.neuq.edu.cn/https/${h1}/courselist.jsp`).pending.password, 'pw-course');
  assert.equal(s.peek(`https://vpn.neuq.edu.cn/http-8000/${h2}/signin`).pending.password, 'pw-10-19');
  // The portal page is not a gateway and must not take either internal target.
  assert.equal(s.peek('https://vpn.neuq.edu.cn/login').pending, null);
});

test('WebVPN gateway does not take a portal pending candidate', () => {
  const s = store();
  const hex = 'a1a70fcd7e7e3900305ad9fc';
  s.stash(cand('https://vpn.neuq.edu.cn/login', 'pw-portal'));
  assert.equal(s.peek(`https://vpn.neuq.edu.cn/http-8000/${hex}/signin`).pending, null);
});

test('a second stash on the same domain replaces the first', () => {
  const s = store();
  s.stash(cand('https://a.test/login', 'pw-old'));
  s.stash(cand('https://a.test/login', 'pw-new'));
  assert.equal(s.size(), 1);
  assert.equal(s.peek('https://a.test/home').pending.password, 'pw-new');
});

test('expired candidates disappear', async () => {
  const s = store({ ttl: 40 });
  s.stash(cand('https://a.test/login'));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(s.peek('https://a.test/home').pending, null);
  assert.equal(s.size(), 0);
});

test('challenge candidates get the longer ttl', async () => {
  const s = store({ ttl: 20, ttlChallenge: 5000 });
  s.stash({ ...cand('https://a.test/login'), challenge: true });
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(s.peek('https://a.test/home').pending, 'challenge slot survives the short ttl');
});

test('slot cap evicts the oldest, keeps the newest', () => {
  const s = store({ maxSlots: 3 });
  s.stash(cand('https://a.test/login'));
  s.stash(cand('https://b.test/login'));
  s.stash(cand('https://c.test/login'));
  s.stash(cand('https://d.test/login'));
  assert.equal(s.size(), 3);
  assert.equal(s.peek('https://a.test/home').pending, null, 'oldest evicted');
  assert.ok(s.peek('https://d.test/home').pending, 'newest kept');
});

test('stash validates its input', () => {
  const s = store();
  assert.throws(() => s.stash({ username: 'u' }), /need url \+ password/);
  assert.throws(() => s.stash({ url: 'https://a.test/', password: 'x'.repeat(513) }), /too long/);
  assert.throws(() => s.peek('not a url at all'), /need a usable url/);
});

test('clear drops every slot', () => {
  const s = store();
  s.stash(cand('https://a.test/login'));
  s.stash(cand('https://b.test/login'));
  s.clear();
  assert.equal(s.size(), 0);
});