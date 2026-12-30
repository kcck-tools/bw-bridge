// bw-bridge: local HTTP bridge in front of the Bitwarden CLI.
// Listens on 127.0.0.1 only, requires x-bridge-token, and lets the
// Tampermonkey userscript look up / silently save credentials for a site.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { DATA_DIR, LOG_FILE, SECRET_FILE, TOKEN_FILE, hasSecret, readMasterPassword } from './secret.mjs';
import { itemScore, rankCandidates, sameSiteFamily, siteKeyFromUrl, uriKeys } from './userscript/core.js';
import { createPendingStore } from './pending.mjs';
import { countUsableMatches, createItemsCache, decideLookup } from './items-cache.mjs';
import { bwInvocation } from './bw-cli.mjs';

const PORT = Number(process.env.BW_BRIDGE_PORT || 8793);
const HOST = '127.0.0.1';
const NO_DIAG = process.env.BW_BRIDGE_NO_DIAG === '1';

function log(...parts) {
  if (NO_DIAG) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, new Date().toISOString() + ' ' + parts.join(' ') + '\r\n');
  } catch { /* ignore */ }
}

function ensureToken() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t.length >= 16) return t;
  } catch { /* create */ }
  const t = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, t, { encoding: 'utf8', mode: 0o600 });
  log('token created');
  return t;
}

function bw(args, { session, password } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, BW_NOINTERACTION: 'true' };
    delete env.BW_SESSION;
    if (session) env.BW_SESSION = session;
    if (password) env.BW_PASSWORD = password;
    let invocation;
    try { invocation = bwInvocation(args, env); } catch (e) { return reject(e); }
    execFile(invocation.file, invocation.args, { windowsHide: true, timeout: 90000, env, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || stdout || err.message).replace(/\r?\n/g, ' ').slice(0, 300);
          return reject(new Error(msg));
        }
        resolve(String(stdout));
      });
  });
}

let session = null;
let unlocking = null;

async function ensureSession() {
  if (session) return session;
  if (unlocking) return unlocking;
  unlocking = (async () => {
    if (!hasSecret()) throw new Error('no stored master password: run set-secret.mjs first');
    const pw = await readMasterPassword();
    const out = await bw(['unlock', '--passwordenv', 'BW_PASSWORD', '--raw'], { password: pw });
    const key = String(out).trim();
    if (!/^[A-Za-z0-9+/=._-]{20,}$/.test(key)) throw new Error('unlock failed: ' + key.slice(0, 120));
    session = key;
    log('unlocked');
    return session;
  })();
  try { return await unlocking; } finally { unlocking = null; }
}

function parseItems(raw) {
  const text = String(raw).trim();
  const at = text.indexOf('[');
  if (at < 0) return [];
  return JSON.parse(text.slice(at));
}

// v1.6.3: stale-while-revalidate. An expired cache with usable candidates is
// returned immediately and refreshed in the background; a cache miss used to
// spawn `bw list items` on the lookup critical path (4-18s on this machine).
// Writes refresh the cache from the same fresh list they already loaded.
const ITEMS_TTL = (() => {
  const n = Number(process.env.BW_BRIDGE_ITEMS_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : 3 * 60 * 1000;
})();
const ITEMS_REFRESH_RETRY_MS = 30 * 1000;

async function loadItemsWithSession() {
  const s = await ensureSession();
  try {
    return { items: parseItems(await bw(['list', 'items'], { session: s })), session: s, relocked: false };
  } catch (e) {
    if (/locked|session/i.test(String(e.message))) {
      session = null;
      const s2 = await ensureSession();
      // Let the caller invalidate: doing it here would bump the cache
      // generation in the middle of the cache's own refresh and discard the
      // successful retry that is about to return fresh items.
      return { items: parseItems(await bw(['list', 'items'], { session: s2 })), session: s2, relocked: true };
    }
    throw e;
  }
}

async function loadItems() {
  return (await loadItemsWithSession()).items;
}

async function withItems(fn) {
  const { items, session: s, relocked } = await loadItemsWithSession();
  if (relocked) itemsCache.invalidate();
  return fn(items, s);
}

const itemsCache = createItemsCache({
  load: loadItems,
  ttlMs: ITEMS_TTL,
  retryMs: ITEMS_REFRESH_RETRY_MS,
  log,
});

// v1.5.4: warm the vault in the background as soon as the bridge is up, so
// the first login page does not pay unlock+list. Failures are logged and
// retried once; normal lookups still work either way.
let warmed = false;
async function warm() {
  if (warmed) return;
  warmed = true;
  const t0 = Date.now();
  try {
    await ensureSession();
    const items = await itemsCache.refresh();
    log('warm ok', (Date.now() - t0) + 'ms', 'items=' + items.length);
    // v1.5.4: a vault that has not synced for weeks silently misses new logins,
    // which looks exactly like "autofill didn't work". Sync in the background
    // after the first page can already be served; refresh the cache from the
    // new vault data afterwards. At most once per 24h.
    setTimeout(() => { syncIfStale().catch(() => {}); }, 3000).unref();
  } catch (e) {
    warmed = false;
    log('warm fail', String((e && e.message) || e).slice(0, 200));
  }
}

let syncTried = false;
async function syncIfStale() {
  if (syncTried) return;
  syncTried = true;
  try {
    const s = await ensureSession();
    const raw = await bw(['status'], { session: s });
    const at = raw.indexOf('{');
    const status = at >= 0 ? JSON.parse(raw.slice(at)) : {};
    const last = Date.parse(status.lastSync || '');
    if (last && Date.now() - last < 24 * 60 * 60 * 1000) return;
    const t0 = Date.now();
    // Keep serving the old cache during sync. After a successful sync, load
    // and set fresh items explicitly (a plain refresh() might join an old
    // in-flight load started before the sync); failures leave the old cache.
    await bw(['sync'], { session: s });
    const items = await loadItems();
    itemsCache.set(items);
    log('sync ok', (Date.now() - t0) + 'ms', 'last=' + (status.lastSync || 'never'), 'items=' + items.length);
  } catch (e) {
    log('sync fail', String((e && e.message) || e).slice(0, 200));
  }
}

function siteUrl(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return '';
  }
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

// v1.5.2: origin keeps a non-default port. The old `https://` + hostname
// fallback dropped it, so an item that had no stored URI got one that could
// never match a port-keyed site again.
function originOf(url) {
  try { return new URL(url).origin; } catch { return ''; }
}

function scoreItems(host, key, items, stale, cacheState) {
  const scored = [];
  for (const it of items) {
    if (!it.login || (!it.login.username && !it.login.password)) continue;
    const score = itemScore(key, it);
    if (score <= 0) continue;
    scored.push({
      score,
      id: it.id,
      name: it.name,
      username: it.login.username || '',
      password: it.login.password || '',
      revisionDate: it.revisionDate || '',
      bad: isBadItem(it.id),
      uris: (it.login.uris || []).map((u) => u.uri),
    });
  }
  // v1.5.0 (S6): score desc, then most recently revised first, stable.
  const ranked = rankCandidates(scored);
  return {
    host,
    key,
    items: ranked.slice(0, 8),
    stale: !!stale,
    cacheState: cacheState || (stale ? 'stale' : 'fresh'),
  };
}

async function lookup(url) {
  const host = hostOf(url);
  if (!host) throw new Error('bad url');
  const key = siteKeyFromUrl(url);
  const isLocal = host === '127.0.0.1' || host === 'localhost';
  if (isLocal && process.env.BW_BRIDGE_ALLOW_LOCAL !== '1') {
    return { host, key, items: [], stale: false, cacheState: 'fresh' };
  }

  const snap = itemsCache.snapshot();
  const staleResult = snap ? scoreItems(host, key, snap.items, snap.stale) : null;
  const usableCount = staleResult ? countUsableMatches(staleResult.items) : 0;
  const plan = decideLookup(snap, usableCount);

  if (plan === 'fresh') return staleResult;

  if (plan === 'cold') {
    // No cache yet: wait for the one shared load. Failure propagates as 500.
    const items = await itemsCache.refresh();
    return scoreItems(host, key, items, false, 'cold');
  }

  if (plan === 'stale-hit') {
    // Expired but still has a usable candidate: answer now, refresh later.
    itemsCache.refresh().catch(() => {});
    return staleResult;
  }

  // refresh-wait: expired and no usable candidate. Wait for fresh data so a
  // newly added item is not reported as missing; on failure/cooldown return
  // the stale result (possibly empty or all-bad) instead of a 500.
  try {
    const fresh = await itemsCache.refresh();
    return scoreItems(host, key, fresh, false, 'fresh');
  } catch {
    return staleResult;
  }
}

const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64');

function parseBwObject(raw) {
  try {
    const t = String(raw).trim();
    const at = t.indexOf('{');
    if (at < 0) return null;
    return JSON.parse(t.slice(at));
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// v1.5.0: "this item's password failed a login" memory (S4 / §8b-7). Persisted
// so a failure survives browser/bridge restarts; holds only {id, reason,
// expiry} — never usernames or passwords. A successful save clears the flag.
const BAD_FILE = process.env.BW_BRIDGE_BAD_FILE || (DATA_DIR + '\\bad-items.json');
const BAD_TTL = 7 * 24 * 60 * 60 * 1000; // 7 days, or until a successful save

function loadBadItems() {
  try {
    const raw = JSON.parse(fs.readFileSync(BAD_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch { /* first run or corrupt file */ }
  return {};
}

let badItems = loadBadItems();

function persistBadItems() {
  try {
    fs.writeFileSync(BAD_FILE, JSON.stringify(badItems, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    log('bad-items persist failed', String((e && e.message) || e).slice(0, 120));
  }
}

function flagBadItem(id, reason) {
  if (!id || typeof id !== 'string') throw new Error('need id');
  badItems[id] = { reason: String(reason || 'login-failed').slice(0, 60), expiry: Date.now() + BAD_TTL };
  // opportunistic cleanup of everything already expired
  for (const k of Object.keys(badItems)) {
    if (!badItems[k] || badItems[k].expiry < Date.now()) delete badItems[k];
  }
  persistBadItems();
  log('flagged', id, badItems[id].reason);
  return { ok: true, id, expiry: badItems[id].expiry };
}

function clearBadItem(id) {
  if (!id || typeof id !== 'string') throw new Error('need id');
  const had = delete badItems[id];
  if (had) persistBadItems();
  return { ok: true, id, cleared: had };
}

function isBadItem(id) {
  const rec = badItems[id];
  if (!rec) return false;
  if (rec.expiry < Date.now()) { delete badItems[id]; return false; }
  return true;
}

// v1.5.0 (S5 / §8b-11 / §8b-12): resolution order —
//   1. explicit itemId (still requires score > 0, i.e. same site family)
//   2. same key + same username
//   3. same key, unique hit, and existing username is empty-or-matching
//      (two-step logins submit the password with an empty username field;
//      editing keeps the item's original username instead of creating a
//      duplicate with an empty one)
//   4. only if the page sent no itemId AND the same-key same-username group is
//      ambiguous with *different* passwords -> refuse (could be the wrong
//      item); the caller decides what to tell the user.
async function save({ url, username, password, name, itemId, txid }) {
  const host = hostOf(url);
  if (!host) throw new Error('bad url');
  if (!password) throw new Error('need password');
  const key = siteKeyFromUrl(url);
  const pageUrl = siteUrl(url);
  const origin = originOf(url) || ('https://' + host);
  const gateway = key.indexOf('gw:') === 0;
  return withItems(async (items, s) => {
    const scored = [];
    for (const it of items) {
      if (!it.login) continue;
      const score = itemScore(key, it);
      if (score <= 0) continue;
      scored.push({ it, score });
    }

    let best = null;
    if (itemId) {
      const hit = scored.find((x) => x.it.id === itemId);
      if (hit) best = hit.it;
    }
    if (!best) {
      const sameUser = scored.filter(({ it }) =>
        username && it.login.username && it.login.username === username);
      if (sameUser.length === 1) {
        best = sameUser[0].it;
      } else if (sameUser.length > 1) {
        const pws = new Set(sameUser.map((x) => x.it.login.password));
        if (pws.size > 1) {
          log('save ambiguous', host, sameUser.length + ' candidates');
          throw new Error('ambiguous: ' + sameUser.length + ' same-site items with different passwords; not saving');
        }
        best = sameUser[0].it;
      }
    }
    if (!best) {
      const emptyOk = scored.filter(({ it }) => !it.login.username || (username && it.login.username === username));
      if (emptyOk.length === 1) best = emptyOk[0].it;
    }

    if (best) {
      const keepUser = best.login.username || username || '';
      if (best.login.password === password && best.login.username === (username || best.login.username)) {
        clearBadItem(best.id);
        itemsCache.set(items);
        return { action: 'unchanged', id: best.id, name: best.name, username: best.login.username || '' };
      }
      // v1.6.0: keep the previous item in memory so an explicit credential
      // error can undo this write. The password is never returned to the page.
      const before = JSON.parse(JSON.stringify(best));
      best.login.username = username || best.login.username;
      best.login.password = password;
      const known = uriKeys(best).includes(key);
      if (!best.login.uris || best.login.uris.length === 0) best.login.uris = [{ match: null, uri: origin }];
      else if (!known) best.login.uris.push({ match: null, uri: pageUrl });
      const out = await bw(['edit', 'item', best.id, b64(best)], { session: s });
      // Keep the cache coherent with this write. Prefer the CLI's returned item
      // (fresh revisionDate); if its JSON is unparseable fall back to the
      // already-mutated copy of best.
      const updated = parseBwObject(out);
      const next = items.slice();
      const idx = next.findIndex((it) => it && it.id === best.id);
      if (updated && updated.id) {
        if (idx >= 0) next[idx] = updated; else next.push(updated);
      } else if (idx >= 0) {
        next[idx] = best;
      }
      itemsCache.set(next);
      rememberSaveTx(txid, {
        action: 'updated', id: best.id, before,
        nextPassword: password, nextUsername: username || best.login.username || '',
        host, url: pageUrl || origin, gateway,
      });
      clearBadItem(best.id);
      log('updated', best.id, host);
      return { action: 'updated', id: best.id, name: best.name, username: keepUser, txid };
    }
    const itemName = name || host;
    const item = {
      type: 1,
      name: itemName,
      notes: 'saved by bw-bridge',
      favorite: false,
      login: { username: username || '', password, uris: [{ match: null, uri: pageUrl || origin }] },
    };
    const out = await bw(['create', 'item', b64(item)], { session: s });
    const created = parseBwObject(out);
    log('created', created && created.id, host);
    if (created && created.id) {
      // Merge our request fields with the created record so the next lookup
      // immediately sees the new item. A created record whose login object is
      // incomplete must not erase the password/username/uris we just wrote.
      const createdLogin = created.login && typeof created.login === 'object' ? created.login : {};
      const mergedLogin = { ...item.login, ...createdLogin };
      if (!mergedLogin.password) mergedLogin.password = item.login.password;
      if (!mergedLogin.username) mergedLogin.username = item.login.username || '';
      if (!Array.isArray(mergedLogin.uris) || mergedLogin.uris.length === 0) {
        mergedLogin.uris = item.login.uris;
      }
      const merged = { ...item, ...created, id: created.id, login: mergedLogin };
      const next = items.slice();
      next.push(merged);
      itemsCache.set(next);
      rememberSaveTx(txid, {
        action: 'created', id: created.id,
        nextPassword: password, nextUsername: username || '',
        host, url: pageUrl || origin, gateway,
      });
    } else {
      itemsCache.invalidate();
    }
    return { action: 'created', id: created && created.id, name: itemName, username: username || '', txid };
  });
}

// v1.6.0: in-memory save journal for undo. It only lives for 15 minutes and
// only holds the previous item + the values we wrote; it is never written to
// disk and never returned through the API. A rollback is skipped if a newer
// save changed the item in the meantime, so a late error cannot undo a
// corrected password.
const SAVE_TX_TTL = 15 * 60 * 1000;
const SAVE_TX_MAX = 64;
const saveJournal = new Map();

function pruneSaveJournal() {
  const now = Date.now();
  for (const [id, rec] of saveJournal) {
    if (!rec || rec.at + SAVE_TX_TTL < now) saveJournal.delete(id);
  }
  while (saveJournal.size > SAVE_TX_MAX) {
    const oldest = saveJournal.keys().next().value;
    saveJournal.delete(oldest);
  }
}

function rememberSaveTx(txid, rec) {
  if (!txid) return;
  pruneSaveJournal();
  saveJournal.set(txid, { ...rec, at: Date.now() });
}

// v1.6.0: cross-origin SSO fallback. The page cannot read sessionStorage
// across origins, so a credential error page may ask the bridge to identify
// the one recent provisional save. We never delete by username alone:
//   - the username must match exactly;
//   - the save must be recent (max 10 minutes);
//   - if document.referrer names the saved host, that host must match;
//   - if more than one transaction remains, refuse (ambiguous).
function hostFromReferrer(value) {
  try {
    const u = new URL(String(value || ''));
    // rec.host is hostOf(url) = hostname only; u.host would include :port and
    // make a same-host error on a non-default port look cross-host.
    return String(u.hostname || '').toLowerCase();
  } catch { return ''; }
}

function findRecentRollback({ username, referrer, pageUrl, maxAgeMs }) {
  const user = String(username || '').trim();
  if (!user) return { reason: 'no-username' };
  const age = Math.min(Math.max(Number(maxAgeMs) || 180000, 30000), 10 * 60 * 1000);
  pruneSaveJournal();
  const now = Date.now();
  let candidates = [...saveJournal.entries()].filter(([, rec]) =>
    rec && rec.at && now - rec.at <= age &&
    rec.gateway === true &&
    String(rec.nextUsername || '').trim() === user);
  const refHost = hostFromReferrer(referrer);
  const pageHost = hostFromReferrer(pageUrl);
  const pageKey = siteKeyFromUrl(String(pageUrl || ''));
  const refKey = siteKeyFromUrl(String(referrer || ''));
  // Same-host errors still have sessionStorage; do not let the broad fallback
  // act there. The one exception is a gateway error redirect that dropped the
  // /https/<hex> prefix: pageUrl or document.referrer must still identify the
  // SAME gateway key that wrote the transaction.
  if (pageHost) {
    candidates = candidates.filter(([, rec]) => {
      if (rec.host !== pageHost) return true;
      if (pageKey.indexOf('gw:') === 0) return pageKey === siteKeyFromUrl(rec.url);
      if (refKey.indexOf('gw:') === 0) return refKey === siteKeyFromUrl(rec.url);
      return false;
    });
  }
  if (refHost) {
    const hostScoped = candidates.filter(([, rec]) =>
      rec.host === refHost || hostOf(rec.url) === refHost);
    if (hostScoped.length) candidates = hostScoped;
    else if (pageHost) {
      // No exact referrer host: allow same registrable domain (vpn.neuq.edu.cn
      // -> ids.neuq.edu.cn), otherwise only a fresh, unique cross-domain tx.
      const family = candidates.filter(([, rec]) =>
        sameSiteFamily(pageHost, rec.host) || sameSiteFamily(pageHost, rec.url));
      if (family.length) candidates = family;
      else candidates = candidates.filter(([, rec]) => now - rec.at <= 60 * 1000);
    }
  } else if (pageHost) {
    const family = candidates.filter(([, rec]) =>
      sameSiteFamily(pageHost, rec.host) || sameSiteFamily(pageHost, rec.url));
    if (family.length) candidates = family;
    else candidates = candidates.filter(([, rec]) => now - rec.at <= 60 * 1000);
  }
  if (!candidates.length) return { reason: 'no-candidate' };
  if (candidates.length > 1) return { reason: 'ambiguous', count: candidates.length };
  const [txid, rec] = candidates[0];
  return { txid, rec, refHost };
}

async function rollback(txid) {
  if (typeof txid !== 'string' || !/^[a-f0-9]{16,64}$/.test(txid)) throw new Error('bad txid');
  pruneSaveJournal();
  const rec = saveJournal.get(txid);
  if (!rec) return { ok: true, action: 'unknown', txid };
  saveJournal.delete(txid);
  return withItems(async (items, s) => {
    const current = items.find((it) => it && it.id === rec.id);
    if (!current || !current.login) {
      itemsCache.set(items);
      return { ok: true, action: 'already-gone', id: rec.id, txid };
    }
    // A newer save may have replaced this value. Never undo that newer edit.
    if (current.login.password !== rec.nextPassword ||
      (rec.nextUsername || '') !== (current.login.username || '')) {
      log('rollback skipped newer', rec.id);
      itemsCache.set(items);
      return { ok: true, action: 'skipped', reason: 'newer-save', id: rec.id, txid };
    }
    if (rec.action === 'created') {
      await bw(['delete', 'item', rec.id, '--permanent'], { session: s });
      clearBadItem(rec.id);
      itemsCache.set(items.filter((it) => it && it.id !== rec.id));
      log('rolled back created', rec.id);
      return { ok: true, action: 'deleted', id: rec.id, txid };
    }
    if (rec.action === 'updated' && rec.before) {
      // v1.6.0: edit the CURRENT item and only put the old login fields back.
      // Reusing rec.before verbatim carries its old revisionDate, which
      // Bitwarden rejects with "item is out of date" after our own save.
      const restored = JSON.parse(JSON.stringify(current));
      restored.login = JSON.parse(JSON.stringify(rec.before.login || {}));
      const out = await bw(['edit', 'item', rec.id, b64(restored)], { session: s });
      const updated = parseBwObject(out);
      const next = items.slice();
      const idx = next.findIndex((it) => it && it.id === rec.id);
      if (updated && updated.id) {
        if (idx >= 0) next[idx] = updated; else next.push(updated);
      } else if (idx >= 0) {
        next[idx] = restored;
      }
      itemsCache.set(next);
      clearBadItem(rec.id);
      log('rolled back updated', rec.id);
      return { ok: true, action: 'restored', id: rec.id, txid };
    }
    itemsCache.set(items);
    return { ok: true, action: 'skipped', reason: 'unknown-action', id: rec.id, txid };
  });
}

// v1.4.0: classic form submits navigate away before the current page can learn
// the outcome. The userscript hands the candidate over with sendBeacon; the
// landing page asks for it and only writes after checking for error text.
// Kept in process memory only (never on disk), expires after 2 minutes —
// or up to 10 minutes when the script says the next page is a challenge
// (risk / sms / captcha) and the user needs time to complete it (§8b-6).
const PENDING_TTL = 120 * 1000;
const PENDING_TTL_CHALLENGE = 10 * 60 * 1000;
// v1.5.3 (P3): one slot per registrable domain — see pending.mjs for why.
const pendingStore = createPendingStore({
  ttl: PENDING_TTL,
  ttlChallenge: PENDING_TTL_CHALLENGE,
  log,
  hostOf,
});

function stashPending(body) { return pendingStore.stash(body); }
function peekPending(url) { return pendingStore.peek(url); }
function takePending(url) { return pendingStore.take(url); }

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { req.destroy(); reject(new Error('body too large')); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

const token = ensureToken();
let saveQueue = Promise.resolve();

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  try {
    const url = new URL(req.url, 'http://' + HOST);
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, locked: !session, hasSecret: hasSecret(), pid: process.pid, pending: pendingStore.size(), ...itemsCache.status() });
    }
    if (req.headers['x-bridge-token'] !== token && url.searchParams.get('token') !== token) {
      log('auth-reject', req.method, url.pathname, req.headers.origin || '-');
      return send(res, 403, { ok: false, error: 'forbidden' });
    }
    if (req.method === 'POST' && url.pathname === '/lookup') {
      const body = await readBody(req);
      const result = await lookup(body.url);
      log('lookup', result.host, result.items.length, (Date.now() - started) + 'ms', 'cache=' + (result.cacheState || (result.stale ? 'stale' : 'fresh')));
      return send(res, 200, result);
    }
    if (req.method === 'POST' && url.pathname === '/log') {
      const body = await readBody(req);
      log('us:' + String(body.msg || '').slice(0, 400));
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/hello') {
      const body = await readBody(req);
      // S7: proves which userscript version is actually live in the browser.
      log('hello', 'v' + String(body.version || '?'), String(body.page || '').slice(0, 80));
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/flag') {
      const body = await readBody(req);
      const out = body.clear ? clearBadItem(String(body.id || '')) : flagBadItem(String(body.id || ''), body.reason);
      return send(res, 200, out);
    }
    if (req.method === 'POST' && url.pathname === '/save') {
      const body = await readBody(req);
      if (!body.url || !body.password) return send(res, 400, { ok: false, error: 'need url + password' });
      const txid = body.txid ? String(body.txid) : crypto.randomBytes(12).toString('hex');
      if (!/^[a-f0-9]{16,64}$/.test(txid)) return send(res, 400, { ok: false, error: 'bad txid' });
      saveQueue = saveQueue.then(() => save({ ...body, txid }), () => save({ ...body, txid }));
      let result;
      try {
        result = await saveQueue;
      } catch (e) {
        itemsCache.invalidate();
        throw e;
      }
      log('save', hostOf(body.url), result.action, (Date.now() - started) + 'ms');
      return send(res, 200, result);
    }
    if (req.method === 'POST' && url.pathname === '/rollback') {
      const body = await readBody(req);
      const txid = String(body.txid || '');
      saveQueue = saveQueue.then(() => rollback(txid), () => rollback(txid));
      let result;
      try {
        result = await saveQueue;
      } catch (e) {
        itemsCache.invalidate();
        throw e;
      }
      log('rollback', txid.slice(0, 12), result.action, (Date.now() - started) + 'ms');
      return send(res, 200, result);
    }
    if (req.method === 'POST' && url.pathname === '/rollback-recent') {
      const body = await readBody(req);
      const pick = findRecentRollback(body);
      if (!pick.txid) {
        log('rollback-recent', pick.reason, (Date.now() - started) + 'ms');
        return send(res, 200, { ok: true, action: 'skipped', reason: pick.reason });
      }
      saveQueue = saveQueue.then(() => rollback(pick.txid), () => rollback(pick.txid));
      let result;
      try {
        result = await saveQueue;
      } catch (e) {
        itemsCache.invalidate();
        throw e;
      }
      log('rollback-recent', pick.rec.host || 'unknown', result.action, (Date.now() - started) + 'ms');
      return send(res, 200, result);
    }
    if (req.method === 'POST' && url.pathname === '/pending') {
      const body = await readBody(req);
      return send(res, 200, stashPending(body));
    }
    if (req.method === 'POST' && url.pathname === '/pending/peek') {
      const body = await readBody(req);
      return send(res, 200, peekPending(String(body.url || '')));
    }
    if (req.method === 'POST' && url.pathname === '/pending/take') {
      const body = await readBody(req);
      return send(res, 200, takePending(String(body.url || '')));
    }
    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 300);
    log('error', req.method, req.url, msg);
    return send(res, 500, { ok: false, error: msg });
  }
});

server.keepAliveTimeout = 5000;
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    log('port in use, exiting');
    process.exit(0);
  }
  log('server error', String((e && e.message) || e).slice(0, 200));
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  log('listening', HOST + ':' + PORT, 'pid=' + process.pid);
  console.log('[bw-bridge] listening on http://' + HOST + ':' + PORT + ' (token ' + TOKEN_FILE + ')');
  if (process.env.BW_BRIDGE_NO_WARM !== '1') {
    setTimeout(() => { warm().catch(() => {}); }, 500).unref();
    // Refresh failures enter a 30s cooldown; retry warm only after it expires.
    setTimeout(() => { warm().catch(() => {}); }, ITEMS_REFRESH_RETRY_MS + 5000).unref();
  }
});

if (process.env.BW_BRIDGE_TIED_TO_EDGE === '1') {
  const edgeImage = process.env.BW_BRIDGE_EDGE_IMAGE || 'msedge.exe';
  const edgeRe = new RegExp(edgeImage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  let missingTicks = 0;
  setInterval(() => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq ' + edgeImage, '/NH'], (err, stdout) => {
      if (err) return;
      const running = edgeRe.test(stdout || '');
      if (running) {
        missingTicks = 0;
        return;
      }
      missingTicks += 1;
      if (missingTicks >= 3) {
        log('edge closed, exiting');
        process.exit(0);
      }
    });
  }, 10000).unref();
}

process.on('uncaughtException', (e) => log('uncaught', String((e && e.stack) || e).slice(0, 500)));
process.on('unhandledRejection', (e) => log('unhandled', String((e && e.stack) || e).slice(0, 500)));
