// Shared pure helpers for the bw-bridge userscript and the local bridge.
//
// The userscript build inlines this file with the `export ` prefixes stripped
// (see build-userscript.mjs), so every export here must stay self-contained:
// no DOM, no network, no Node APIs.
//
// Node imports this file directly (bridge + tests), which is why it is ESM.

const GATEWAY_PATH = /^\/(https?(?:-\d{1,5})?)\/([0-9a-f]{16,})(?:\/|$)/i;

// Wording that shows up on failed login pages. Matched against *visible* page
// text; the userscript takes a baseline count when a login attempt starts and
// only treats a higher count as a fresh failure.
export const ERROR_RE = /密码错误|账号或密码|帐号或密码|用户名或密码|密码不正确|登录失败|验证失败|incorrect|invalid|failed|错误/i;

// 一行里出现多处错误用词仍只算一处，避免「用户名或密码错误」同时命中
// 「用户名或密码」和「错误」被数成两次。调用方只关心数量有没有变多，
// 所以按行计数更稳。
export function countErrorHits(text) {
  const s = String(text == null ? '' : text);
  if (!s) return 0;
  let n = 0;
  for (const line of s.split(/\r?\n/)) {
    if (line.trim() && ERROR_RE.test(line)) n += 1;
  }
  return n;
}

// v1.5.1 (P2): prose paragraphs are the main false-positive source for the
// wide ERROR_RE — a whole-page fallback once blacklisted a correct item for
// 7 days because a sidebar paragraph contained "failed". Lines longer than
// this are treated as prose and dropped BEFORE counting.
// v1.5.2: this filter is for the WHOLE-PAGE fallback only. Form-neighbourhood
// text and alert elements are trusted sources and must NOT be length-filtered:
// a real failure sentence on some sites is longer than 120 chars, and dropping
// it would silently save a wrong password (worse than a false blacklist).
export const ERROR_LINE_MAX = 120;

export function filterShortLines(text, maxLen = ERROR_LINE_MAX) {
  const s = String(text == null ? '' : text);
  if (!s) return '';
  return s
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      return t && t.length <= maxLen;
    })
    .join('\n');
}

// v1.5.2: two counting modes that must stay different.
// - trusted: form neighbourhood / alert containers. Count everything: a real
//   failure sentence may be longer than ERROR_LINE_MAX, and dropping it would
//   let a wrong password be saved (worse than a false blacklist).
// - fallback: whole-page body text. Apply the prose filter, because that is
//   where unrelated "failed"/"invalid" paragraphs live.
export function countTrustedHits(text) {
  return countErrorHits(text);
}

export function countFallbackHits(text) {
  return countErrorHits(filterShortLines(text));
}

// v1.6.0: not every error means "the password is wrong".
// A verification-code / SMS / 2FA failure must NOT roll back a password that
// the site already accepted. Classify the *new* error text before deciding:
// - credential: username/password was rejected -> undo the provisional save
// - challenge: captcha/SMS/OTP failed -> keep the password, only retry the code
// - login-failed: generic "login failed" -> undo only when this is not a
//   challenge step (the caller supplies that context)
export const CREDENTIAL_ERROR_RE = /密码错误|密码不正确|密码有误|账号或密码|帐号或密码|用户名或密码|手机号(?:码)?(?:或|\/)?密码|邮箱(?:或|\/)?密码|用户名不存在|账号不存在|帐号不存在|用户不存在|手机号(?:码)?不存在|手机号(?:码)?未注册|邮箱(?:地址)?不存在|邮箱(?:地址)?未注册|密码已过期|incorrect\s+(?:username|password)|invalid\s+(?:username|password)|wrong\s+(?:username|password)|password\s+(?:is\s+)?(?:incorrect|invalid|wrong)|username\s+(?:is\s+)?(?:incorrect|invalid|not\s+found)/i;
export const CHALLENGE_ERROR_RE = /验证码|短信验证|动态码|安全码|校验码|图形码|二次验证|两步验证|\botp\b|one-?time(?:\s+code)?|\b2fa\b|\bmfa\b|captcha|verification\s+code/i;
export const GENERIC_LOGIN_ERROR_RE = /登录失败|登陆失败|认证失败|鉴权失败|验证失败|authentication\s+failed|login\s+failed|sign-?in\s+failed|failed\s+to\s+log\s*in|\bincorrect\b|\binvalid\b|\bfailed\b|错误/i;

export function classifyLoginError(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/).filter((l) => l.trim());
  let challenge = false;
  let generic = false;
  for (const line of lines) {
    // A line that explicitly names the account/password is always a credential
    // failure, even if it also mentions a captcha ("密码错误，请重新输入验证码").
    if (CREDENTIAL_ERROR_RE.test(line)) return 'credential';
    if (CHALLENGE_ERROR_RE.test(line)) challenge = true;
    else if (GENERIC_LOGIN_ERROR_RE.test(line)) generic = true;
  }
  if (challenge) return 'challenge';
  if (generic) return 'login-failed';
  return 'unknown';
}

// Decide what to do with a captured credential snapshot.
// state: { errorHits, baselineHits, urlChanged, formGone, loginEvidence, elapsedMs, waitMs }
// - 'abort': a new error message appeared -> never touch the vault
// - 'save' : a POSITIVE success signal was seen — navigation, form removed,
//            or logged-in evidence appearing on the page. A timer alone is
//            never a save signal: slow APIs deliver the error text after any
//            fixed window (v1.5.0 regressed exactly this on bilibili).
// - 'wait' : keep observing until a positive signal or the watch timeout.
export function decideSave(state) {
  if (!state) return 'wait';
  if (state.errorHits > state.baselineHits) return 'abort';
  if (state.urlChanged || state.formGone || state.loginEvidence) return 'save';
  return 'wait';
}

// ccTLD registries where the "site" is one level deeper than usual
// (neuq.edu.cn -> neuq.edu.cn, not edu.cn). Common-suffix table, NOT the full
// PSL (v1.5.1 P4: extended from 16 to ~60 entries; README documents this).
const SECOND_LEVEL = new Set([
  // cn
  'com.cn', 'net.cn', 'org.cn', 'edu.cn', 'gov.cn', 'ac.cn',
  // uk
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk', 'sch.uk',
  // jp
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp',
  // hk / tw / mo
  'com.hk', 'org.hk', 'edu.hk', 'gov.hk', 'idv.hk',
  'com.tw', 'org.tw', 'edu.tw', 'gov.tw', 'idv.tw', 'net.tw',
  'com.mo', 'net.mo', 'org.mo', 'gov.mo', 'edu.mo',
  // au / nz / sg / in / kr
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'id.au',
  'co.nz', 'net.nz', 'org.nz', 'govt.nz', 'ac.nz',
  'com.sg', 'net.sg', 'org.sg', 'edu.sg', 'gov.sg',
  'co.in', 'net.in', 'org.in', 'firm.in', 'gen.in', 'ind.in',
  'co.kr', 'or.kr', 'ne.kr', 're.kr', 'pe.kr',
  // americas / europe / sea
  'com.br', 'com.mx', 'com.ar', 'com.co', 'com.pe', 'com.ve', 'com.uy',
  'com.ec', 'com.bo', 'com.py', 'com.do', 'com.gt', 'com.sv',
  'com.tr', 'com.ru', 'net.ru', 'org.ru', 'com.ua', 'net.ua', 'org.ua',
  'com.my', 'com.pk', 'com.eg', 'com.sa', 'com.vn', 'co.th', 'com.ph',
  'co.id', 'co.za', 'org.za', 'co.il', 'org.il', 'net.il',
]);

// v1.5.1 (P4): multi-tenant (private) suffixes. Every subdomain of these is a
// DIFFERENT site run by a different user — they must not share a registrable
// domain (pending hand-off isolation) nor a subdomain fallback score.
const PRIVATE_SUFFIXES = new Set([
  'github.io', 'gitee.io', 'vercel.app', 'netlify.app', 'pages.dev',
  'workers.dev', 'blogspot.com', 'herokuapp.com', 'azurewebsites.net',
]);

export function siteKeyFromParts(hostname, pathname, port) {
  const host = String(hostname || '').toLowerCase().replace(/^www\./, '');
  const m = GATEWAY_PATH.exec(String(pathname || ''));
  if (m) return 'gw:' + host + ':' + m[1].toLowerCase() + ':' + m[2].toLowerCase();
  // v1.5.1 (P1): non-default ports join the key; ''/80/443 normalize to none.
  // Scheme intentionally does NOT participate (Bitwarden-style base-domain
  // matching: an http->https upgrade must keep filling).
  const p = String(port == null ? '' : port).trim();
  return 'host:' + host + (p && p !== '80' && p !== '443' ? ':' + p : '');
}

export function siteKeyFromUrl(url) {
  try {
    const u = new URL(url);
    return siteKeyFromParts(u.hostname, u.pathname, u.port);
  } catch {
    return '';
  }
}

export function registrableDomain(value) {
  const raw = String(value || '').trim();
  let host;
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    // Hostname[:port] without a scheme ("127.0.0.1:8793") also lands here.
    try {
      host = new URL('http://' + raw).hostname.toLowerCase();
    } catch {
      host = raw.toLowerCase();
    }
  }
  host = host.replace(/^www\./, '').replace(/\.$/, '');
  if (!host || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return host;
  const parts = host.split('.').filter(Boolean);
  if (parts.length <= 2) return host;
  const last2 = parts.slice(-2).join('.');
  if (SECOND_LEVEL.has(last2)) return parts.slice(-3).join('.');
  if (PRIVATE_SUFFIXES.has(last2)) return host;
  return last2;
}

export function sameSiteFamily(a, b) {
  const da = registrableDomain(a);
  const db = registrableDomain(b);
  return !!da && da === db;
}

export function uriKeys(item) {
  const out = [];
  for (const u of (item && item.login && item.login.uris) || []) {
    const k = siteKeyFromUrl(u.uri);
    if (k) out.push(k);
  }
  return out;
}

// v1.5.1 (P1): parse 'host:<hostname>[:<port>]'. Returns null for gateway keys
// (they never participate in fuzzy matching — unchanged from 1.5.0). Handles
// bracketed IPv6 hostnames ([::1] / [::1]:8080) without splitting inside the
// brackets.
function parseHostKey(key) {
  if (typeof key !== 'string' || !key.startsWith('host:')) return null;
  const rest = key.slice(5);
  if (rest.endsWith(']')) return { host: rest, port: '' };
  const bracket = rest.lastIndexOf(']');
  if (bracket >= 0 && rest[bracket + 1] === ':') {
    return { host: rest.slice(0, bracket + 1), port: rest.slice(bracket + 2) };
  }
  const colon = rest.indexOf(':');
  if (colon < 0) return { host: rest, port: '' };
  return { host: rest.slice(0, colon), port: rest.slice(colon + 1) };
}

// Gateway keys are `gw:<gateway host>:<scheme[-port]>:<hex>`. Unlike normal
// host keys, they must match EXACTLY: the hex identifies one WebVPN internal
// target. Falling back to siblings here is what mixed up
// /http-8000/<hex>/signin (10.19.10.200) with the ids/kxcjd/ipgate accounts.
function isGatewayKey(key) {
  return typeof key === 'string' && key.startsWith('gw:');
}

export function itemScore(key, item) {
  const keys = uriKeys(item);
  if (keys.includes(key)) return 3;
  // WebVPN gateway: exact hex only. No sibling/consensus fallback.
  if (isGatewayKey(key)) return 0;
  const target = parseHostKey(key);
  const targetHost = target ? target.host : '';
  if (!targetHost) return 0;
  let best = 0;
  for (const k of keys) {
    const cand = parseHostKey(k);
    if (!cand) continue;
    // Same host, different (or missing) port: 1 — historical no-port entries
    // keep matching a ported page and vice versa.
    if (cand.host === targetHost) { best = 1; continue; }
    const h = targetHost;
    const uh = cand.host;
    // Parent/child (mail.example.com vs example.com) is a weak match.
    // Sibling subdomains are also collected as WEAK candidates, but
    // chooseFillItem() only uses them when at least two entries agree on both
    // username and password; one lone sibling is never guessed. This is what
    // lets the VPN portal use a shared SSO credential without dragging every
    // internal site credential into an unrelated login form.
    if (h.endsWith('.' + uh) || uh.endsWith('.' + h)) { best = 1; continue; }
    if (sameSiteFamily(h, uh)) best = 1;
  }
  return best;
}

// ---------------------------------------------------------------------------
// v1.5.0 pure helpers. The userscript adapts the DOM into plain descriptors
// ({ value, usernameValue, touched, source }) so all of the decision logic
// below stays testable without jsdom.

// URLs that look like an intermediate challenge (risk / captcha / sms) rather
// than a normal login page. Never trusted on its own: the caller must also
// check that the page has no password field, otherwise pages *titled*
// 「登录验证」 that do contain the real login form would be misjudged.
const CHALLENGE_RE = /riskVerify|risk-?verify|captcha|challenge|verify|sms|2fa|otp|验证码|安全验证|身份验证/i;

// v1.5.4: field-level OTP hints. Used by the userscript to refuse autofill on
// a verification-code page even if a stray/hidden password input exists.
// Keep `code` word-bounded so "country code" / "postcode" don't match, but
// "smsCode", "auth_code", "验证码" do.
const OTP_HINT_RE = /(?:^|[^a-z0-9])(otp|totp|2fa|mfa|smscode|sms_code|authcode|auth_code|vcode|verifycode|verify_code|one-?time-code|captcha)(?:[^a-z0-9]|$)|验证码|短信验证码|动态码|安全码|校验码|图形码/i;

export function looksLikeOtp(hint) {
  return OTP_HINT_RE.test(String(hint || ''));
}

export function isChallengeUrl(url) {
  try {
    const u = new URL(url);
    return CHALLENGE_RE.test(u.pathname + ' ' + u.search);
  } catch {
    return false;
  }
}

// A field descriptor as seen by the userscript at save time.
// { value, touched, source }: source is provenance only ('user'|'autofill'|
// 'unknown'), it never gates saving (that was the v1.4.0 bug).
export function chooseCredential(fields) {
  if (!Array.isArray(fields)) return null;
  for (const f of fields) {
    if (!f || !f.value) continue;
    return {
      password: f.value,
      touched: !!f.touched,
      source: f.source || 'unknown',
    };
  }
  return null;
}

// Whether autofill into login forms is currently allowed.
// state: { pageFilled, fillBlocked, userEdited }
// - one autofill per navigation (S3-1)
// - blocked for a while after a login error message appeared (S3-2)
export function fillAllowed(state) {
  if (!state) return true;
  if (state.pageFilled) return false;
  if (state.fillBlocked) return false;
  return true;
}

// A landing page carries POSITIVE logged-in evidence. "No password field" is
// not evidence — bilibili's logged-OUT homepage has none either (v1.5.0
// regression). Required: no password form, no fresh error text, AND at least
// one positive signal (state.loginEvidence) supplied by the DOM adapter.
// state: { passwordFields, errorHits, baselineHits, loginEvidence }
export function landingLoggedInVerdict(state) {
  if (!state) return { save: false, reason: 'no-state' };
  if (state.errorHits > (state.baselineHits || 0)) return { save: false, reason: 'error' };
  if (state.passwordFields > 0) return { save: false, reason: 'login-form' };
  if (!state.loginEvidence) return { save: false, reason: 'no-evidence' };
  return { save: true, reason: 'evidence' };
}

// Rank lookup candidates: score desc, then newer revision first. Returns a
// new sorted array; the input is not mutated. bad items keep their place —
// filtering them out is the caller's policy decision.
export function rankCandidates(items) {
  const list = (items || []).map((it, i) => ({ it, i }));
  list.sort((a, b) => {
    const sa = a.it.score || 0;
    const sb = b.it.score || 0;
    if (sb !== sa) return sb - sa;
    const ra = Date.parse(a.it.revisionDate || '') || 0;
    const rb = Date.parse(b.it.revisionDate || '') || 0;
    if (rb !== ra) return rb - ra;
    return a.i - b.i;
  });
  return list.map((x) => x.it);
}

// Pick the item to autofill from ranked candidates.
// - prefer exact matches with a username
// - if several same-score candidates disagree on the password, refuse to
//   autofill a password (S6 / §8b-12: better to under-fill than mis-fill)
export function chooseFillItem(items) {
  const withPw = (items || []).filter((it) => it && it.password);
  if (!withPw.length) return null;
  const usable = withPw.filter((it) => !it.bad);
  // v1.5.4: when EVERY candidate is flagged bad, return the top one instead of
  // null. tryFill() then shows the "last login failed" toast and logs
  // fill:skipped-bad; the old filter made that branch unreachable and the page
  // silently stopped autofilling for the whole 7-day TTL (kamente 11/28-11/30:
  // 37 lookups, 1 hit each, 0 fills, 0 skipped-bad lines).
  if (!usable.length) return { ...withPw[0], bad: true };
  const top = usable[0].score || 0;
  const topScored = usable.filter((it) => (it.score || 0) === top);
  if (top === 1) {
    // Weak (same-host-different-port or subdomain-family) matches are only a
    // fallback, never a guess. A single weak entry is not enough: it may be a
    // sibling site with a different account. Two or more independent entries
    // that agree on BOTH username and password prove a shared credential and
    // are safe to use; otherwise refuse.
    if (topScored.length < 2) return { weakSingle: true, items: topScored };
    const users = new Set(topScored.map((it) => it.username || ''));
    const passwords = new Set(topScored.map((it) => it.password || ''));
    if (users.size > 1 || passwords.size > 1) {
      return { ambiguous: true, items: topScored };
    }
    const withUser = topScored.find((it) => it.username);
    return { ...(withUser || topScored[0]), weakConsensus: true };
  }
  if (topScored.length > 1) {
    const passwords = new Set(topScored.map((it) => it.password));
    if (passwords.size > 1) {
      return { ambiguous: true, items: topScored };
    }
  }
  const withUser = topScored.find((it) => it.username);
  return withUser || topScored[0];
}

// v1.6.4: classify a /lookup failure from call(). Only a genuine transport
// failure or a timeout gets its own class; every other rejection (403
// forbidden, 500 from `bw`, bad response, missing master password, ...) is an
// 'error' — never "no matching item". Shared by ensureLookup() and
// fillGatewayUsernameHint() so the two paths cannot drift apart again.
export function classifyLookupError(msg) {
  const s = String(msg || '');
  if (/unreachable/i.test(s)) return 'unreachable';
  if (/timeout/i.test(s)) return 'timeout';
  return 'error';
}
