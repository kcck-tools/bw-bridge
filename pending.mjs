// v1.5.3 (P3): cross-page login candidates, one slot per registrable domain,
// kept in process memory only (never on disk).
//
// v1.5.8: WebVPN gateway URLs are NOT one site. `/http-8000/<hex>/signin` and
// `/https/<otherhex>/...` are different internal targets with different
// passwords; keying them by `neuq.edu.cn` let the course page consume the
// 10.19.10.200 candidate (seen in bridge.log 2026-12-11 17:05). Gateway slots
// now use the exact gateway key; ordinary sites keep the registrable-domain
// slot so a login page can hand off to its landing page.
import { registrableDomain, siteKeyFromUrl } from './userscript/core.js';

export const PENDING_DEFAULT_TTL = 120 * 1000;
// A challenge page (risk / sms / captcha) needs time for the user to finish.
export const PENDING_DEFAULT_TTL_CHALLENGE = 10 * 60 * 1000;
export const PENDING_DEFAULT_MAX_SLOTS = 16;

function defaultHostOf(url) {
  try { return new URL(String(url)).host; } catch { return ''; }
}

export function createPendingStore(opts = {}) {
  const TTL = opts.ttl || PENDING_DEFAULT_TTL;
  const TTL_CHALLENGE = opts.ttlChallenge || PENDING_DEFAULT_TTL_CHALLENGE;
  const MAX_SLOTS = opts.maxSlots || PENDING_DEFAULT_MAX_SLOTS;
  const log = opts.log || (() => {});
  const hostOf = opts.hostOf || defaultHostOf;
  const slots = new Map();

  function slotKey(url) {
    // Candidates always carry a full page URL (the script sends location.href),
    // so a bare string that does not parse is a caller bug, not a site.
    let key;
    let host;
    try {
      const u = new URL(String(url));
      host = u.hostname;
      key = siteKeyFromUrl(String(url));
    } catch {
      throw new Error('need a usable url');
    }
    if (!key) throw new Error('need a usable url');
    // Gateway: exact scheme+hex. This is the whole point: never let one
    // WebVPN internal target take another target's pending candidate.
    if (key.startsWith('gw:')) return key;
    const domain = registrableDomain(host);
    if (!domain) throw new Error('need a usable url');
    return 'domain:' + domain;
  }

  function alive() {
    const now = Date.now();
    for (const [key, p] of slots) {
      if (now - p.at > (p.ttl || TTL)) {
        log('pending expired', hostOf(p.url));
        slots.delete(key);
      }
    }
    return slots;
  }

  function stash(body) {
    if (!body || !body.url || !body.password) throw new Error('need url + password');
    if (String(body.password).length > 512) throw new Error('password too long');
    const key = slotKey(String(body.url));
    const p = {
      url: String(body.url).slice(0, 2048),
      username: String(body.username || '').slice(0, 256),
      password: String(body.password),
      name: String(body.name || '').slice(0, 120),
      itemId: String(body.itemId || '').slice(0, 64),
      at: Date.now(),
      ttl: body.challenge ? TTL_CHALLENGE : TTL,
    };
    if (!slots.has(key) && slots.size >= MAX_SLOTS) {
      // Evict the oldest slot: the freshest login is the one the user is most
      // likely still completing.
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [k, v] of slots) {
        if (v.at < oldestAt) { oldestAt = v.at; oldestKey = k; }
      }
      if (oldestKey) {
        log('pending evicted', hostOf(slots.get(oldestKey).url), 'slot=' + oldestKey);
        slots.delete(oldestKey);
      }
    }
    slots.set(key, p);
    log('pending', hostOf(p.url), body.challenge ? 'challenge-ttl' : 'ttl', 'slot=' + key);
    return { ok: true };
  }

  // Non-consuming read: the landing page judges first (challenge? logged in?)
  // and only then takes the candidate.
  function peek(url) {
    const p = alive().get(slotKey(url));
    if (!p) return { ok: true, pending: null };
    return { ok: true, pending: p };
  }

  function take(url) {
    const key = slotKey(url);
    const live = alive();
    const p = live.get(key);
    if (!p) return { ok: true, pending: null };
    live.delete(key);
    log('pending taken', hostOf(p.url), 'slot=' + key);
    return { ok: true, pending: p };
  }

  return {
    stash,
    peek,
    take,
    size: () => alive().size,
    clear: () => slots.clear(),
  };
}