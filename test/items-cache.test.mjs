// Gate for the bridge's item cache (stale-while-revalidate).
// Run with: node --test test/items-cache.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { countUsableMatches, createItemsCache, decideLookup } from '../items-cache.mjs';

test('decideLookup: cold / fresh / stale-hit / refresh-wait', () => {
  assert.equal(decideLookup(null, 0), 'cold');
  assert.equal(decideLookup({ stale: false }, 0), 'fresh');
  assert.equal(decideLookup({ stale: false }, 3), 'fresh');
  assert.equal(decideLookup({ stale: true }, 2), 'stale-hit');
  assert.equal(decideLookup({ stale: true }, 0), 'refresh-wait');
});

test('countUsableMatches: excludes bad entries and tolerates bad input', () => {
  assert.equal(countUsableMatches(null), 0);
  assert.equal(countUsableMatches([]), 0);
  assert.equal(countUsableMatches([{ id: 'a', bad: false }, { id: 'b', bad: true }, null]), 1);
  assert.equal(countUsableMatches([{ id: 'b', bad: true }]), 0);
});

test('cold refresh is single-flight and populates the cache', async () => {
  let t = 1000;
  let calls = 0;
  const resolvers = [];
  const cache = createItemsCache({
    load: () => { calls++; return new Promise((r) => resolvers.push(r)); },
    ttlMs: 300000,
    retryMs: 30000,
    now: () => t,
  });
  assert.equal(cache.snapshot(), null);
  const p1 = cache.refresh();
  const p2 = cache.refresh();
  assert.equal(calls, 1);
  assert.equal(p1, p2);
  const pendingStatus = cache.status();
  assert.equal(pendingStatus.refreshing, true);
  resolvers[0]([{ id: 'a' }]);
  const [a, b] = await Promise.all([p1, p2]);
  assert.deepEqual(a, [{ id: 'a' }]);
  assert.deepEqual(b, [{ id: 'a' }]);
  const snap = cache.snapshot();
  assert.deepEqual(snap.items, [{ id: 'a' }]);
  assert.equal(snap.at, 1000);
  assert.equal(snap.ageMs, 0);
  assert.equal(snap.stale, false);
  assert.equal(cache.status().refreshing, false);
});

test('snapshot becomes stale at TTL and set() shallow-copies the array', async () => {
  let t = 5000;
  let calls = 0;
  const cache = createItemsCache({
    load: async () => { calls++; return [{ id: 'loaded' }]; },
    ttlMs: 180000,
    retryMs: 30000,
    now: () => t,
  });
  const input = [{ id: 'old' }];
  cache.set(input);
  input.push({ id: 'mutated-after-set' });
  assert.equal(cache.snapshot().items.length, 1);
  assert.equal(cache.snapshot().stale, false);
  t += 180000;
  assert.equal(cache.snapshot().stale, true);
  assert.equal(calls, 0);
  const fresh = await cache.refresh();
  assert.deepEqual(fresh, [{ id: 'loaded' }]);
  assert.equal(cache.snapshot().stale, false);
  assert.deepEqual(cache.snapshot().items, [{ id: 'loaded' }]);
});

test('refresh failure keeps stale cache and enters cooldown', async () => {
  let t = 100000;
  let calls = 0;
  let fail = false;
  const cache = createItemsCache({
    load: async () => {
      calls++;
      if (fail) throw new Error('boom');
      return [{ id: 'loaded' }];
    },
    ttlMs: 1000,
    retryMs: 30000,
    now: () => t,
  });
  cache.set([{ id: 'old' }]);
  t += 5000;
  assert.equal(cache.snapshot().stale, true);
  fail = true;
  await assert.rejects(cache.refresh(), /boom/);
  assert.equal(calls, 1);
  const snap = cache.snapshot();
  assert.deepEqual(snap.items, [{ id: 'old' }]);
  assert.equal(snap.stale, true);
  // Inside cooldown: reject immediately, do not spawn another load.
  await assert.rejects(cache.refresh(), /boom/);
  assert.equal(calls, 1);
  // After cooldown expires, the next refresh is allowed to run.
  t += 30001;
  fail = false;
  const items = await cache.refresh();
  assert.equal(calls, 2);
  assert.deepEqual(items, [{ id: 'loaded' }]);
  assert.equal(cache.snapshot().stale, false);
});

test('invalidate() clears failure cooldown so a cold lookup can load immediately', async () => {
  let t = 100000;
  let calls = 0;
  let fail = true;
  const cache = createItemsCache({
    load: async () => {
      calls++;
      if (fail) throw new Error('boom');
      return [{ id: 'fresh' }];
    },
    ttlMs: 1000,
    retryMs: 30000,
    now: () => t,
  });
  cache.set([{ id: 'old' }]);
  await assert.rejects(cache.refresh(), /boom/);
  assert.equal(calls, 1);
  cache.invalidate();
  assert.equal(cache.snapshot(), null);
  fail = false;
  const items = await cache.refresh();
  assert.equal(calls, 2);
  assert.deepEqual(items, [{ id: 'fresh' }]);
  assert.deepEqual(cache.snapshot().items, [{ id: 'fresh' }]);
});

test('refresh resolves loaded items but does not overwrite a newer set() (generation discard)', async () => {
  let t = 1000;
  let resolveLoad;
  const logs = [];
  const cache = createItemsCache({
    load: () => new Promise((r) => { resolveLoad = r; }),
    ttlMs: 300000,
    retryMs: 30000,
    log: (m) => logs.push(m),
    now: () => t,
  });
  const p = cache.refresh();
  cache.set([{ id: 'new' }]);
  resolveLoad([{ id: 'loaded' }]);
  const got = await p;
  assert.deepEqual(got, [{ id: 'loaded' }]);
  assert.deepEqual(cache.snapshot().items, [{ id: 'new' }]);
  assert.ok(logs.some((m) => m.includes('discarded')));
});

test('invalidate() during a refresh discards the cache write but resolves loaded items', async () => {
  let t = 1000;
  let resolveLoad;
  const cache = createItemsCache({
    load: () => new Promise((r) => { resolveLoad = r; }),
    ttlMs: 300000,
    retryMs: 30000,
    now: () => t,
  });
  cache.set([{ id: 'old' }]);
  const p = cache.refresh();
  cache.invalidate();
  resolveLoad([{ id: 'loaded' }]);
  const got = await p;
  assert.deepEqual(got, [{ id: 'loaded' }]);
  assert.equal(cache.snapshot(), null);
});

test('invalidate() detaches the old in-flight refresh so the next cold refresh starts a new load', async () => {
  let t = 1000;
  const resolvers = [];
  const cache = createItemsCache({
    load: () => new Promise((r) => { resolvers.push(r); }),
    ttlMs: 300000,
    retryMs: 30000,
    now: () => t,
  });
  const oldP = cache.refresh();
  assert.equal(resolvers.length, 1);
  cache.invalidate();
  const newP = cache.refresh();
  assert.equal(resolvers.length, 2);
  assert.notEqual(oldP, newP);
  resolvers[1]([{ id: 'new' }]);
  assert.deepEqual(await newP, [{ id: 'new' }]);
  assert.deepEqual(cache.snapshot().items, [{ id: 'new' }]);
  resolvers[0]([{ id: 'old' }]);
  assert.deepEqual(await oldP, [{ id: 'old' }]);
  // The old load must not overwrite the newer cache or leave refreshing stuck.
  assert.deepEqual(cache.snapshot().items, [{ id: 'new' }]);
  assert.equal(cache.status().refreshing, false);
});

test('set() detaches the old in-flight refresh too', async () => {
  let t = 1000;
  const resolvers = [];
  const cache = createItemsCache({
    load: () => new Promise((r) => { resolvers.push(r); }),
    ttlMs: 300000,
    retryMs: 30000,
    now: () => t,
  });
  const oldP = cache.refresh();
  cache.set([{ id: 'saved' }]);
  t += 300001;
  const newP = cache.refresh();
  assert.equal(resolvers.length, 2);
  resolvers[1]([{ id: 'reloaded' }]);
  assert.deepEqual(await newP, [{ id: 'reloaded' }]);
  resolvers[0]([{ id: 'old-load' }]);
  await oldP;
  assert.deepEqual(cache.snapshot().items, [{ id: 'reloaded' }]);
  assert.equal(cache.status().refreshing, false);
});