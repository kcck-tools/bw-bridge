// In-memory item cache for the Bitwarden CLI list.
// v1.6.3: stale-while-revalidate. An expired cache that still has usable
// candidates is returned immediately while one background refresh runs. Writes
// replace the cache from the fresh list they already loaded. Decrypted items
// stay in memory only; nothing is persisted to disk.

export function decideLookup(snapshot, usableMatchCount) {
  if (!snapshot) return 'cold';
  if (!snapshot.stale) return 'fresh';
  return usableMatchCount > 0 ? 'stale-hit' : 'refresh-wait';
}

export function countUsableMatches(items) {
  if (!Array.isArray(items)) return 0;
  let n = 0;
  for (const it of items) {
    if (it && !it.bad) n++;
  }
  return n;
}

export function createItemsCache({
  load,
  ttlMs = 3 * 60 * 1000,
  retryMs = 30 * 1000,
  log = () => {},
  now = Date.now,
} = {}) {
  if (typeof load !== 'function') throw new Error('load must be a function');

  let cache = null; // { at, items }
  let refreshPromise = null;
  let generation = 0;
  let lastFailureAt = 0;
  let lastError = null;

  function snapshot() {
    if (!cache) return null;
    const ageMs = Math.max(0, now() - cache.at);
    return {
      items: cache.items,
      at: cache.at,
      ageMs,
      stale: ageMs >= ttlMs,
    };
  }

  function refresh() {
    if (refreshPromise) return refreshPromise;
    // A failed refresh puts the cache in a short cooldown. Reject at once
    // instead of spawning another slow `bw list items` on every page load.
    if (lastError && now() - lastFailureAt < retryMs) {
      return Promise.reject(lastError);
    }

    const gen = generation;
    let loadResult;
    try {
      loadResult = load();
    } catch (e) {
      loadResult = Promise.reject(e);
    }
    const p = Promise.resolve(loadResult)
      .then((items) => {
        const arr = Array.isArray(items) ? items.slice() : [];
        if (gen === generation) {
          cache = { at: now(), items: arr };
          lastError = null;
          log('items refresh ok items=' + arr.length);
        } else {
          // A save/invalidate changed the cache while this load was running.
          // Do not overwrite the newer cache, but still resolve with the
          // freshly loaded items for the request that was waiting on it.
          log('items refresh discarded');
        }
        return arr;
      })
      .catch((e) => {
        if (gen === generation) {
          lastFailureAt = now();
          lastError = e;
          log('items refresh fail ' + String((e && e.message) || e).slice(0, 200));
        } else {
          log('items refresh fail discarded ' + String((e && e.message) || e).slice(0, 200));
        }
        throw e;
      })
      .finally(() => {
        if (refreshPromise === p) refreshPromise = null;
      });
    refreshPromise = p;
    return p;
  }

  function set(items) {
    generation++;
    cache = { at: now(), items: Array.isArray(items) ? items.slice() : [] };
    // Drop the reference to any older in-flight load: a request arriving after
    // this set must not join a load that started before the new data. The old
    // promise still settles for its own awaiters and its generation check
    // prevents it from writing back.
    refreshPromise = null;
    lastFailureAt = 0;
    lastError = null;
  }

  function invalidate() {
    generation++;
    cache = null;
    // Same reasoning as set(): clear the old in-flight promise reference so a
    // following cold lookup starts a fresh load instead of reusing the stale
    // one (the old load's finally will not clear a newer refreshPromise).
    refreshPromise = null;
    // This is a new invalidation triggered by a write (or a locked retry),
    // not a failed refresh; never let an old refresh failure poison the next
    // cold load with a cooldown rejection.
    lastFailureAt = 0;
    lastError = null;
  }

  function status() {
    const snap = snapshot();
    return {
      cacheAt: cache ? cache.at : null,
      cacheAgeMs: snap ? snap.ageMs : null,
      stale: snap ? snap.stale : null,
      refreshing: !!refreshPromise,
    };
  }

  return { snapshot, refresh, set, invalidate, status };
}