// ==UserScript==
// @name         Bitwarden 本机桥（自动填充 + 静默保存）
// @namespace    local.bw-bridge
// @version      1.6.5
// @description  通过本机 bw-bridge 服务读取/写入 Bitwarden：登录页自动填账号+密码，确认登录成功后再静默保存并弹提示。
// @match        *://*/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// ==/UserScript==

(function () {
  'use strict';

  //__INLINE_CORE__

  var BRIDGE = 'http://127.0.0.1:8793';
  var TOKEN = '__TOKEN__';
  var VERSION = '1.6.5';
  var LOOKUP_TTL = 5 * 60 * 1000;
  var SAVE_DEBOUNCE = 30 * 1000;
  // v1.5.0: the save gate is "did the login succeed", never "who typed the
  // value" (the v1.4.0 typed-check meant autofilled passwords were never
  // saved).
  var SAVE_CONFIRM_MS = 3000;
  var SAVE_WATCH_MS = 15000;
  var LANDING_SETTLE_MS = 3000;   // §8b-2: keep watching a landed page for 3s
  var FILL_BLOCK_MS = 10 * 60 * 1000; // §8b: no autofill for 10min after an error

  // touched: user really typed in this field (isTrusted) — a *hint* only.
  // lastFill: element -> value we wrote, so a synthetic input event from our
  // own nativeSet is not mistaken for "the user changed it" (§8b-4).
  var touched = new WeakSet();
  var lastFill = new WeakMap();
  var lookupCache = { host: '', at: 0, items: [] };
  var lastSave = { key: '', at: 0 };
  var bridgeDown = false;
  // v1.6.3: distinguish "bridge failed" from "no matching item", and back off
  // retries so a broken bridge is not hammered every 2.5s.
  var lookupError = '';        // '' | 'unreachable' | 'timeout' | 'error'
  var lookupRetryAfter = 0;
  var lastLookupToastAt = 0;
  var LOOKUP_RETRY_MS = 15000;
  var LOOKUP_ERROR_TOAST_MS = 30000;
  var fillTimer = null;
  var candidate = null;
  var watchTimer = null;
  var lastFilledId = ''; // id of the item we last autofilled on this page
  // S3: one autofill per navigation; error text on the page blocks autofill
  // until navigation or the timeout.
  var pageFilled = false;
  var fillBlockedUntil = 0;
  var lastHref = location.href;
  // v1.5.8: a real password edit is remembered in sessionStorage so a
  // failed-login page reload does not get the old candidate pushed back in.
  // Keyed by origin+pathname; a successful login navigates to a new path and
  // therefore does not inherit the block.
  var USER_EDIT_PREFIX = 'bw-bridge:user-edit:';
  var USER_EDIT_TTL = 10 * 60 * 1000;
  // v1.5.5: Tampermonkey injects this script into every subframe by default.
  // Ad/tracking iframes used to send a /hello and a /lookup even though they
  // have no login form. Stay inert in a frame until a login surface appears;
  // this keeps same-origin iframe login forms working (unlike blanket
  // @noframes) while removing the bridge noise.
  var IS_TOP = (function () {
    try { return window.top === window.self; } catch (e) { return false; }
  })();
  var frameActive = IS_TOP;
  var frameWatch = null;
  var frameTicks = 0;
  var frameMo = null;

  var dbgLast = '';
  function dbg(msg) {
    try { document.dispatchEvent(new CustomEvent('bw-bridge:debug', { detail: { msg: msg } })); } catch (e) { /* ignore */ }
    if (msg === dbgLast) return;
    dbgLast = msg;
    try {
      navigator.sendBeacon(BRIDGE + '/log?token=' + encodeURIComponent(TOKEN),
        new Blob([JSON.stringify({ msg: location.href.slice(0, 120) + ' | ' + msg })], { type: 'text/plain;charset=UTF-8' }));
    } catch (e) { /* ignore */ }
  }

  function call(path, body) {
    return new Promise(function (resolve, reject) {
      GM_xmlhttpRequest({
        method: 'POST',
        url: BRIDGE + path,
        headers: { 'content-type': 'application/json', 'x-bridge-token': TOKEN },
        data: JSON.stringify(body),
        timeout: 25000,
        onload: function (res) {
          try {
            var data = JSON.parse(res.responseText);
            if (res.status >= 200 && res.status < 300) resolve(data);
            else reject(new Error((data && data.error) || ('http ' + res.status)));
          } catch (e) {
            reject(new Error('bad response'));
          }
        },
        onerror: function () { reject(new Error('bridge unreachable')); },
        ontimeout: function () { reject(new Error('bridge timeout')); },
      });
    });
  }

  function toast(text) {
    try {
      var host = document.createElement('div');
      host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;pointer-events:none';
      var root = host.attachShadow({ mode: 'open' });
      var box = document.createElement('div');
      box.textContent = text;
      box.style.cssText = [
        'font:13px/1.5 "Microsoft YaHei",system-ui,sans-serif',
        'color:#fff', 'background:#175ddc', 'padding:10px 14px', 'border-radius:8px',
        'box-shadow:0 6px 20px rgba(0,0,0,.28)', 'opacity:0', 'transition:opacity .18s ease',
        'max-width:320px', 'white-space:pre-wrap',
      ].join(';');
      root.appendChild(box);
      document.documentElement.appendChild(host);
      requestAnimationFrame(function () { box.style.opacity = '1'; });
      setTimeout(function () {
        box.style.opacity = '0';
        setTimeout(function () { host.remove(); }, 250);
      }, 4200);
    } catch (e) { /* ignore */ }
  }

  // v1.6.4: one throttled toast per bridge failure class; never claims
  // "no matching item" when the bridge itself is down or errored.
  function notifyLookupError() {
    if (!lookupError) return;
    var now = Date.now();
    if (now - lastLookupToastAt < LOOKUP_ERROR_TOAST_MS) return;
    lastLookupToastAt = now;
    // dbg() sends a beacon to the bridge, which cannot arrive when the bridge
    // is down; keep a local console trace for post-mortem debugging.
    try { console.warn('[bw-bridge] lookup error: ' + lookupError); } catch (e) { /* ignore */ }
    dbg('fill:bridge-error:' + lookupError);
    if (lookupError === 'unreachable') {
      toast('本机密码桥没有运行，无法自动填充；请重启 Edge 或检查本机桥');
    } else if (lookupError === 'timeout') {
      toast('本机密码桥响应超时，稍后会自动重试');
    } else {
      toast('本机密码桥查询出错，稍后会自动重试');
    }
  }

  function visible(el) {
    if (!el || !el.isConnected) return false;
    if (el.type === 'hidden' || el.disabled || el.readOnly) return false;
    var st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    // v1.5.4: an element inside an opacity:0 / hidden ancestor is not visible.
    // The old check stopped at the element itself, so hidden login modals
    // (opacity-animated) were filled and set pageFilled before the user
    // opened the real form.
    var n = el.parentElement;
    for (var i = 0; n && n.nodeType === 1 && i < 8; i++, n = n.parentElement) {
      var ps = getComputedStyle(n);
      if (ps.display === 'none' || ps.visibility === 'hidden' || Number(ps.opacity) === 0) return false;
    }
    var r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  }

  function nativeSet(el, value) {
    var desc = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    lastFill.set(el, value);
  }

  function textLike(el) {
    var t = (el.getAttribute('type') || 'text').toLowerCase();
    return t === 'text' || t === 'tel' || t === 'email' || t === 'number' || !el.getAttribute('type');
  }

  var USER_HINT = /user|account|login|email|mail|phone|tel|mobile|uname|un|账号|帐号|用户名|手机号|邮箱|电话/i;

  function userFieldNear(pw) {
    var scope = pw.form || pw.closest('form') || pw.parentElement;
    var list = [];
    var depth = 0;
    while (scope && depth < 5) {
      var cands = Array.prototype.slice.call(scope.querySelectorAll('input'));
      for (var i = 0; i < cands.length; i++) {
        var el = cands[i];
        if (el === pw || !textLike(el) || !visible(el)) continue;
        var hint = [el.name, el.id, el.className, el.getAttribute('autocomplete'), el.getAttribute('placeholder')].join(' ');
        var score = USER_HINT.test(hint) ? 2 : 1;
        list.push({ el: el, score: score, order: i });
      }
      if (list.length) break;
      scope = scope.parentElement;
      depth++;
    }
    if (!list.length) return null;
    list.sort(function (a, b) { return b.score - a.score || a.order - b.order; });
    return list[0].el;
  }

  function passwordFields(root) {
    var scope = root || document;
    return Array.prototype.slice.call(scope.querySelectorAll('input[type=password]')).filter(function (el) {
      // 隐藏但用户真敲过的密码框也要算：某些站点用 tab/step 切换，密码框会临时不可见
      return visible(el) || (touched.has(el) && !!el.value);
    });
  }

  // v1.5.4: never autofill a verification-code page. A real captcha next to a
  // password form is fine (the user still needs the password); an OTP/SMS code
  // field is not. `strong` excludes plain 图形验证码/captcha so normal login
  // forms with a captcha image keep autofilling username+password.
  var OTP_STRONG_RE = /otp|totp|2fa|mfa|smscode|sms_code|one-?time-code|短信验证码|手机验证码|邮箱验证码|邮件验证码|动态码|安全码/i;
  var CAPTCHA_ONLY_RE = /captcha|图形验证码|验证码|校验码/i;
  var VERIFY_TITLE_RE = /验证码|短信验证|动态码|安全验证|身份验证|二次验证|两步验证|two-?factor|2fa|verification\s*code/i;

  function fieldHint(el) {
    return [
      el.name || '', el.id || '', el.className || '',
      el.getAttribute('autocomplete') || '',
      el.getAttribute('placeholder') || '',
      el.getAttribute('aria-label') || '',
    ].join(' ');
  }

  function otpFields(root) {
    var scope = root || document;
    var out = [];
    var list = scope.querySelectorAll('input:not([type=password])');
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (!visible(el) || !textLike(el)) continue;
      var hint = fieldHint(el);
      var ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      var strong = ac === 'one-time-code' || OTP_STRONG_RE.test(hint);
      var weak = CAPTCHA_ONLY_RE.test(hint) ||
        (/(^|[\s_-])code([\s_-]|$)/i.test(hint) &&
          (el.inputMode === 'numeric' || (el.maxLength > 0 && el.maxLength <= 8)));
      if (strong || weak) out.push({ el: el, strong: strong });
    }
    return out;
  }

  function isVerificationPage() {
    var fields = otpFields();
    if (!fields.length) return false;
    for (var i = 0; i < fields.length; i++) if (fields[i].strong) return true;
    // Weak (captcha-ish) field: only skip when the *path/title* says this is a
    // verification step. A normal login URL may carry ?captcha=1 — that must
    // still autofill username+password.
    var pathOnly = location.origin + location.pathname;
    return isChallengeUrl(pathOnly) || VERIFY_TITLE_RE.test(document.title || '');
  }

  // v1.5.4: do not fill registration / password-change / settings pages.
  // A stray password input there is not a login form (the old code filled
  // /sso/register, /userSetting.do and hidden modals).
  var NEW_PW_RE = /(?:^|[^a-z])(new|confirm|retype|repeat|again)(?:[^a-z]|$)|新密码|确认密码|再次输入|重复密码/i;

  function isNonLoginPage() {
    var path = location.pathname || '';
    if (/(?:^|\/)(?:register|sign-?up|signup|reset|forgot|change-?password|password\/change|usersetting|settings?)(?:\/|\.|$)/i.test(path)) return true;
    if (/login|signin|sign-in/i.test(path)) return false;
    var title = document.title || '';
    if (/登录|登陆|log\s*in|sign\s*in/i.test(title)) return false;
    return /注册|创建账号|找回密码|修改密码|设置密码|settings?/i.test(title);
  }

  function fillablePasswordFields() {
    if (isNonLoginPage()) return [];
    return passwordFields().filter(function (el) {
      var ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      if (ac.indexOf('new-password') >= 0) return false;
      var hint = fieldHint(el);
      if (NEW_PW_RE.test(hint) && !/current|old|原密码|当前密码|登录密码/i.test(hint)) return false;
      return true;
    });
  }

  function pickPasswordField(pws) {
    var best = null;
    var bestScore = -1;
    for (var i = 0; i < pws.length; i++) {
      var pw = pws[i];
      if (!pw.value && !touched.has(pw)) {
        var user = userFieldNear(pw);
        var score = (user ? 2 : 0) + (visible(pw) ? 1 : 0);
        if (score > bestScore) { best = pw; bestScore = score; }
      }
    }
    return best;
  }

  // v1.5.5: a subframe only earns a /hello + /lookup after it actually shows a
  // password field (or a strong OTP field). Empty ad/tracking frames stay
  // completely off the bridge.
  function hasLoginSurface() {
    if (isNonLoginPage()) return false;
    if (fillablePasswordFields().length) return true;
    var otp = otpFields();
    for (var i = 0; i < otp.length; i++) if (otp[i].strong) return true;
    return false;
  }

  // v1.5.1 (P2): 分层取证错误文案。全页兜底的正则过宽，一次无关正文
  // （比如侧栏段落里带个 "failed"）就会误判成登录失败——不只少存一次，
  // 还会把正确的条目 /flag 拉黑 7 天、停填 10 分钟。现在优先从登录表单
  // 邻域取证，其次 alert 类元素，都空了才退回全页；全页兜底命中的只停填、
  // 不拉黑（见 abortSave / 保存后守卫的 near 判定）。
  // v1.5.2: only semantic alert containers. Bare `.error/.err/.alert` classes
  // are used all over ordinary page chrome (sidebars, docs, toasts); matching
  // them made near=true on unrelated text and could still /flag a correct
  // item for 7 days — the exact failure P2 set out to remove.
  var ALERT_SEL = '[role=alert],[aria-live]';

  // v1.5.2: trusted sources count verbatim (no length filter); only the
  // whole-page fallback drops prose lines. See countTrustedHits/countFallbackHits.
  function countIn(text) {
    return countTrustedHits(text);
  }

  // 返回 { hits, near }：hits 是错误文案行数（与基线同口径比较），
  // near=true 表示文本来自表单邻域或 alert 类元素（可信来源）。
  function errorHitInfo() {
    try {
      var pws = passwordFields();
      if (pws.length) {
        var box = pws[0].form || pws[0].closest('form') ||
          pws[0].closest('[role=dialog]') || pws[0].closest('dialog');
        if (box) {
          var boxText = box.innerText || '';
          var n = countIn(boxText);
          if (n > 0) return { hits: n, near: true, text: boxText };
        }
      }
      var nodes = document.querySelectorAll(ALERT_SEL);
      var text = '';
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (!visible(el)) continue;
        text += (el.innerText || '') + '\n';
      }
      if (text) {
        var n2 = countIn(text);
        if (n2 > 0) return { hits: n2, near: true, text: text };
      }
    } catch (e) { /* fall through to the whole-page fallback */ }
    var bodyText = document.body ? document.body.innerText || '' : '';
    var bodyHits = countFallbackHits(bodyText);
    return { hits: bodyHits, near: false, text: bodyText };
  }

  // v1.6.0: not every page error means the password was rejected. A captcha /
  // SMS / OTP error must keep the password that the site already accepted.
  function errorKind(info) {
    try { return classifyLoginError(info && info.text ? info.text : ''); }
    catch (e) { return 'unknown'; }
  }

  function isChallengeContext() {
    if (typeof isVerificationPage === 'function' && isVerificationPage()) return true;
    if (typeof isChallengePage === 'function' && isChallengePage()) return true;
    try {
      if (isChallengeUrl(location.href)) return true;
    } catch (e) { /* ignore */ }
    return /验证码|短信验证|动态码|安全验证|身份验证|二次验证|两步验证|verification|2fa|otp/i.test(document.title || '');
  }

  function siteKey() {
    // WebVPN 网关把内网站点编码在路径里（/https/<hex>/...），同一网关下
    // 多个站点因此共用主机名，必须把这段 hex 计入站点键。
    // v1.5.1 (P1): 非默认端口计入站点键（''/80/443 归一为无端口）。
    return siteKeyFromParts(location.hostname, location.pathname, location.port);
  }

  // S2 / §8b-3: only treat a page as a challenge when the URL matches AND the
  // page has no password field — pages titled 「登录验证」 with the real form
  // must stay normal login pages.
  function isChallengePage() {
    if (passwordFields().length > 0) return false;
    return isChallengeUrl(location.href);
  }

  // POSITIVE logged-in evidence on this page: avatar images, nickname/logout
  // entry points, or per-site marks. "No login form" is NOT evidence — a
  // logged-out homepage has none either.
  var EVIDENCE_RE = /avatar|face-img|nickname|nick-name|logout|sign\s*out|退出登录|退出|个人中心|我的|header-entry|mini-avatar|user-info|user-name/i;

  function loginEvidence() {
    try {
      // 1. class/id/alt/aria marks anywhere in the top document
      var marks = document.querySelectorAll('[class*="avatar" i],[id*="avatar" i],[class*="logout" i],[id*="logout" i],[class*="nickname" i],[id*="nickname" i],img[alt*="头像"],a[title*="退出"],[class*="user-info" i],[class*="mini-avatar" i]');
      for (var i = 0; i < marks.length; i++) {
        var el = marks[i];
        if (!visible(el)) continue;
        // an avatar *placeholder* on a login page also matches; require the
        // element (or its link) to NOT point at login/register
        var ctx = (el.className || '') + ' ' + (el.id || '') + ' ' + (el.getAttribute('href') || '');
        if (/login|register|signin|登录|注册/i.test(ctx)) continue;
        return 'mark:' + String(el.className || el.tagName).slice(0, 40);
      }
      // 2. visible text 退出/logout in a nav-ish container
      var nodes = document.querySelectorAll('a,button,span,div');
      for (var j = 0; j < nodes.length; j++) {
        var n = nodes[j];
        if (!visible(n)) continue;
        var t = (n.textContent || '').trim();
        if (t.length <= 12 && /退出登录|log\s*out|sign\s*out/i.test(t)) return 'text:' + t;
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  var lookupInFlight = null;

  function ensureLookup(force) {
    var host = siteKey();
    if (!force && lookupCache.host === host && Date.now() - lookupCache.at < LOOKUP_TTL) {
      return Promise.resolve(lookupCache.items);
    }
    if (bridgeDown) {
      if (!lookupError) lookupError = 'unreachable';
      return Promise.resolve([]);
    }
    if (Date.now() < lookupRetryAfter) return Promise.resolve([]);
    // v1.5.4: share one request. The old code started a new /lookup for every
    // MutationObserver tick / interval, then every response could race.
    if (lookupInFlight) return lookupInFlight;
    lookupInFlight = call('/lookup', { url: location.href })
      .then(function (res) {
        lookupError = '';
        lookupCache = { host: host, at: Date.now(), items: res.items || [] };
        return lookupCache.items;
      })
      .catch(function (err) {
        // v1.6.4: shared classifier; every failure means "bridge failed",
        // never "no matching item". Back off 15s before retrying.
        lookupError = classifyLookupError(err && err.message);
        if (lookupError === 'unreachable') {
          bridgeDown = true;
          setTimeout(function () { bridgeDown = false; }, LOOKUP_RETRY_MS);
        }
        lookupRetryAfter = Date.now() + LOOKUP_RETRY_MS;
        return [];
      })
      .then(function (items) {
        lookupInFlight = null;
        return items;
      });
    return lookupInFlight;
  }

  // Provenance is informational only — it never gates saving (that was the
  // v1.4.0 bug).
  function provenance(el) {
    if (touched.has(el)) return 'user';
    if (lastFill.has(el)) return 'autofill';
    return 'unknown';
  }

  // S1: any non-empty password on the page is a candidate, whoever put it
  // there. A wrong one is caught by the success check, not by this gate.
  function currentCredential() {
    var pws = passwordFields();
    for (var i = 0; i < pws.length; i++) {
      var pw = pws[i];
      if (!pw.value) continue;
      var user = userFieldNear(pw);
      return {
        password: pw.value,
        username: user ? user.value : '',
        touched: touched.has(pw),
        source: provenance(pw),
      };
    }
    return null;
  }

  // Cross-origin SSO error pages may have only the username field left. Do
  // not use a page-wide text field (search boxes etc.); require a real
  // username hint or autocomplete=username.
  function currentUsernameValue() {
    var pws = passwordFields();
    for (var i = 0; i < pws.length; i++) {
      var near = userFieldNear(pws[i]);
      if (near && String(near.value || '').trim()) return String(near.value).trim();
    }
    var list = document.querySelectorAll('input:not([type=password])');
    for (var j = 0; j < list.length; j++) {
      var el = list[j];
      if (!textLike(el) || !visible(el) || !String(el.value || '').trim()) continue;
      var hint = fieldHint(el) + ' ' + (el.getAttribute('autocomplete') || '');
      if (USER_HINT.test(hint)) return String(el.value).trim();
    }
    return '';
  }

  // v1.5.9: a WebVPN target can have no exact password entry but still share
  // the campus username (Loongson FPGA Cloud is the concrete case). Fill the
  // username only, never a password: the user completes the site-specific
  // password, and a successful login lets the normal pending/save flow create
  // an exact entry for next time.
  var gatewayHintPending = false;
  // Returns true when the lookup succeeded (so the caller may lock pageFilled),
  // false on a bridge failure (so the fill loop keeps retrying).
  function fillGatewayUsernameHint() {
    var portal = location.protocol + '//' + location.hostname + '/login';
    gatewayHintPending = true;
    return call('/lookup', { url: portal }).then(function (res) {
      lookupError = '';
      var items = (res && res.items) || [];
      var names = [];
      for (var i = 0; i < items.length; i++) {
        var n = items[i].username || '';
        if (n && names.indexOf(n) < 0) names.push(n);
      }
      if (names.length !== 1) {
        toast('这个 WebVPN 站点没有专用条目，也未找到唯一的同域账号，请手动填写');
        return true;
      }
      var fresh = fillablePasswordFields();
      if (!fresh.length) return true;
      var pw = pickPasswordField(fresh);
      if (!pw) return true;
      var user = userFieldNear(pw);
      if (user && !user.value && !touched.has(user)) {
        nativeSet(user, names[0]);
        dbg('fill:username-hint:' + names[0]);
        toast('已填入同域账号 ' + names[0] + '；这个站点没有专用密码，请补密码');
      } else if (user && user.value) {
        toast('这个站点没有专用密码条目，请补密码');
      } else {
        toast('这个站点没有专用密码条目，请手动填写');
      }
      return true;
    }).catch(function (err) {
      // v1.6.5: any /lookup rejection is a bridge failure, including 403/500
      // returned as JSON error text. Never report "no dedicated entry".
      lookupError = classifyLookupError(err && err.message);
      if (lookupError === 'unreachable') {
        bridgeDown = true;
        setTimeout(function () { bridgeDown = false; }, LOOKUP_RETRY_MS);
      }
      // The earlier page lookup cached [] for 5 minutes. Clear it so the
      // 15s backoff actually re-queries the bridge instead of being blocked
      // by that fresh empty cache until LOOKUP_TTL expires.
      lookupCache = { host: '', at: 0, items: [] };
      lookupRetryAfter = Date.now() + LOOKUP_RETRY_MS;
      notifyLookupError();
      return false;
    }).then(function (done) {
      gatewayHintPending = false;
      return done;
    });
  }

  function tryFill() {
    if (candidate) return; // 登录动作进行中，别再动表单
    if (!earlyReconcileDone) {
      // A reload may have a provisional save waiting; check for a credential
      // error before putting a possibly-wrong password back into the form.
      reconcileEarlySave().then(function () { scheduleFill(); });
      return;
    }
    if (!fillAllowed({ pageFilled: pageFilled, fillBlocked: Date.now() < fillBlockedUntil })) return;
    if (bridgeDown) { notifyLookupError(); return; }
    // v1.5.4: a verification-code / SMS / 2FA page is not a password form.
    // Check before looking for a password field: OTP-only pages have none, and
    // the skip should still be visible in bridge.log. Do not set pageFilled,
    // so a later real login form on the same SPA route can still be filled.
    if (isVerificationPage()) { dbg('fill:skip-verify'); return; }
    var pws = fillablePasswordFields();
    if (!pws.length) return;
    ensureLookup().then(function (items) {
      if (userEditedRecently() && items.length) {
        if (pageFilled !== true) {
          dbg('fill:skip-user-edited');
          toast('已保留你刚才输入的密码，不再覆盖；如需自动填充请刷新');
          pageFilled = true;
        }
        return;
      }
      if (!items.length) {
        // v1.6.3: a failed lookup is not "no matching item". Do not set
        // pageFilled so the fill loop retries once the bridge is back.
        if (lookupError) { notifyLookupError(); return; }
        // v1.5.8: don't go silent when a WebVPN target has no exact entry.
        // v1.5.9: if the portal shares one username, fill that username only;
        // never push a sibling site's password into this target.
        if (pageFilled !== true) {
          dbg('fill:none');
          var gw = false;
          try { gw = siteKeyFromUrl(location.href).indexOf('gw:') === 0; } catch (e) { /* ignore */ }
          if (gw) {
            // v1.6.4: only lock pageFilled once the hint lookup succeeded; a
            // bridge failure must leave the fill loop able to retry.
            if (gatewayHintPending) return;
            fillGatewayUsernameHint().then(function (done) {
              if (done && pageFilled !== true) pageFilled = true;
            });
            return;
          }
          toast('没有匹配的密码条目，未自动填充');
          pageFilled = true;
        }
        return;
      }
      var pick = chooseFillItem(items);
      if (!pick) return;
      if (pick.ambiguous) {
        // S6 / §8b-12: several same-score candidates disagree — better to
        // under-fill than mis-fill.
        if (pageFilled !== true) {
          dbg('fill:ambiguous:' + pick.items.length);
          toast('这个站点有多条候选密码且互相不同，为避免填错没有自动填入，请手动选择');
          pageFilled = true;
        }
        return;
      }
      if (pick.weakSingle) {
        // v1.5.7: one weak subdomain/port match is not proof. Do not guess a
        // sibling site's account; make the skip visible instead of silent.
        if (pageFilled !== true) {
          dbg('fill:skip-weak-single');
          toast('这个站点没有精确条目，同域只有一条弱匹配，没有自动填');
          pageFilled = true;
        }
        return;
      }
      var best = pick;
      if (!best || !best.password) return;
      if (best.bad) {
        // S4: the bridge remembers this item failed a login recently.
        // v1.5.4: chooseFillItem returns it when it is the only candidate;
        // before this branch was unreachable and the page stayed silent.
        dbg('fill:skipped-bad:' + best.id);
        toast('这条密码上次登录失败，已暂停自动填充；请手动输入正确密码');
        pageFilled = true; // don't nag on every mutation
        return;
      }
      // Re-read the DOM after the async lookup: the user may have typed, or
      // the SPA may have replaced the form. Fill exactly one empty field.
      var fresh = fillablePasswordFields();
      if (!fresh.length || isVerificationPage()) return;
      var pw = pickPasswordField(fresh);
      if (!pw) return;
      var user = userFieldNear(pw);
      // 用户/站点已经填了别的账号时不要硬塞这个条目的密码，避免账号密码错配
      if (user && user.value && best.username && user.value !== best.username) {
        dbg('fill:skip-user:' + best.id);
        return;
      }
      if (user && !user.value && !touched.has(user) && best.username) {
        nativeSet(user, best.username);
      }
      nativeSet(pw, best.password);
      pageFilled = true;
      lastFilledId = best.id; // abortSave uses this to flag the bad item
      if (fillTimer) { clearInterval(fillTimer); fillTimer = null; }
      dbg('fill: id=' + best.id + ' pwLen=' + String(best.password).length + ' user=' + (best.username ? 'yes' : 'no'));
      toast('自动填入：' + (best.name || '') + (best.username ? ' / ' + best.username : '') + (best.weakConsensus ? '（同域共享凭据）' : ''));
      try { document.dispatchEvent(new CustomEvent('bw-bridge:filled', { detail: { name: best.name } })); } catch (e) { /* ignore */ }
    });
  }

  // v1.6.0: provisional-save transaction ledger.
  // The bridge keeps the previous item server-side; the page only keeps a
  // transaction id in sessionStorage, so a reload can still undo a wrong
  // password without ever putting a password in storage.
  var EARLY_TX_PREFIX = 'bw-bridge:early-tx:';
  // SMS / captcha challenges can legitimately take minutes. The bridge keeps
  // the undo journal for 15 minutes; keep the page-side txid long enough to
  // find it after the challenge, not just for a quick 2-minute retry.
  var EARLY_TX_TTL = 10 * 60 * 1000;

  function earlyTxKeys() {
    var keys = [];
    try {
      var origin = location.origin;
      var key = siteKey();
      if (origin && key) keys.push(EARLY_TX_PREFIX + origin + '|' + key);
      // Error pages sometimes redirect from /signin to /login or another
      // path on the same origin. Keep an origin-wide gateway fallback so the
      // transaction can still be found there; it is scoped to this tab's
      // sessionStorage and expires after EARLY_TX_TTL.
      if (origin) keys.push(EARLY_TX_PREFIX + origin + '|gw');
    } catch (e) { /* storage disabled */ }
    return keys;
  }

  function rememberEarlyTx(txid) {
    try {
      if (!txid) return;
      var keys = earlyTxKeys();
      var meta = {
        txid: txid, at: Date.now(),
        key: siteKey(), url: location.href,
      };
      for (var i = 0; i < keys.length; i++) {
        sessionStorage.setItem(keys[i], JSON.stringify(meta));
      }
    } catch (e) { /* storage disabled */ }
  }

  // The origin-wide `|gw` slot exists for a gateway whose error redirect drops
  // the /https/<hex> prefix. It must NOT be visible to a normal /login page or
  // to a different WebVPN gateway on the same host: that would let an error on
  // one site undo a provisional save made for another.
  function earlyTxVisible(rec, key) {
    var originKey = null;
    try { originKey = earlyTxKeys()[1]; } catch (e) { /* ignore */ }
    if (!originKey || key !== originKey) return true;
    var currentKey = '';
    try { currentKey = siteKey(); } catch (e) { /* ignore */ }
    if (currentKey.indexOf('gw:') === 0) return rec.key === currentKey;
    // A gateway redirect to /login can still expose document.referrer. Use it
    // only when it points to the same gateway that wrote this transaction.
    var refKey = '';
    try { refKey = siteKeyFromUrl(document.referrer || ''); } catch (e) { /* ignore */ }
    return !!(refKey && refKey.indexOf('gw:') === 0 && refKey === rec.key);
  }

  function readEarlyTx() {
    try {
      var keys = earlyTxKeys();
      for (var i = 0; i < keys.length; i++) {
        var raw = sessionStorage.getItem(keys[i]);
        if (!raw) continue;
        var rec = JSON.parse(raw);
        if (!rec || !rec.txid || !rec.key || Date.now() - Number(rec.at || 0) > EARLY_TX_TTL) {
          sessionStorage.removeItem(keys[i]);
          continue;
        }
        if (!earlyTxVisible(rec, keys[i])) continue;
        return rec;
      }
      return null;
    } catch (e) { return null; }
  }

  function forgetEarlyTx(txid) {
    try {
      var keys = earlyTxKeys();
      for (var i = 0; i < keys.length; i++) {
        var raw = sessionStorage.getItem(keys[i]);
        if (!raw) continue;
        var rec = null;
        try { rec = JSON.parse(raw); } catch (e) { rec = null; }
        if (!rec || !txid || rec.txid === txid) sessionStorage.removeItem(keys[i]);
      }
    } catch (e) { /* ignore */ }
  }

  function rollbackAttempt(attempt, res) {
    if (!attempt) return;
    var txid = (res && res.txid) || attempt.txid;
    if (!txid) { attempt.rollbackPending = true; return; }
    if (attempt.rollbackStarted) return;
    attempt.rollbackStarted = true;
    attempt.rollbackPending = false;
    call('/rollback', { txid: txid }).then(function (out) {
      forgetEarlyTx(txid);
      var action = out && out.action;
      if (action === 'skipped') {
        dbg('rollback:skipped');
        toast('检测到登录错误，但这条密码已被更新，未回滚');
      } else if (action === 'deleted' || action === 'restored') {
        dbg('rollback:' + action);
        toast('检测到登录错误，已撤销这次的自动保存');
      } else {
        dbg('rollback:' + (action || 'unknown'));
      }
    }).catch(function (e) {
      dbg('rollbackErr:' + String((e && e.message) || e).slice(0, 80));
      toast('检测到登录错误，但自动回滚失败；请检查 Bitwarden');
    });
  }

  function newTxid() {
    try {
      var b = new Uint8Array(12);
      crypto.getRandomValues(b);
      var out = '';
      for (var i = 0; i < b.length; i++) out += ('0' + b[i].toString(16)).slice(-2);
      return out;
    } catch (e) {
      return (Date.now().toString(16) + Math.floor(Math.random() * 1e12).toString(16)).slice(-24);
    }
  }

  // A gateway page with no exact entry cannot be filled from a sibling. The
  // provisional save is also used when the user typed a *different* password
  // than the one currently stored, so a wrong entry can be corrected; the
  // bridge transaction lets us undo it if the site rejects the credentials.
  function shouldEarlySave(cred) {
    if (!cred || cred.source !== 'user') return false;
    try {
      if (siteKey().indexOf('gw:') !== 0) return false;
    } catch (e) { return false; }
    var items = lookupCache.items || [];
    if (!items.length) return true;
    for (var i = 0; i < items.length; i++) {
      if ((items[i].username || '') === (cred.username || '') &&
        items[i].password === cred.password) return false;
    }
    return true;
  }

  function findFormOf(el) {
    return el.form || el.closest('form') || null;
  }

  function stopWatch() {
    if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
  }

  function armSave(reason) {
    if (bridgeDown) return;
    if (isNonLoginPage()) { dbg('arm:non-login'); return; }
    // v1.5.4: never treat an OTP/SMS code as a password / save candidate.
    if (isVerificationPage()) { dbg('arm:verify-page'); return; }
    // S1: the value, not the typist, is what matters.
    var cred = currentCredential();
    if (!cred || !cred.password) { dbg('arm:' + reason + ':no-value'); return; }
    var now = Date.now();
    if (candidate && candidate.password === cred.password &&
      candidate.username === cred.username && now - candidate.at < 1500) return;
    var attempt = {
      id: newTxid(), early: false, errorSeen: false, challengeSeen: false,
      txid: '', saveResult: null, rollbackStarted: false, rollbackPending: false,
    };
    candidate = {
      url: location.href,
      key: siteKey(),
      username: cred.username,
      password: cred.password,
      name: pageName(),
      at: now,
      baselineHits: errorHitInfo().hits,
      reason: reason,
      source: cred.source,
      itemId: lastFilledId || '',
      attempt: attempt,
      early: false,
    };
    dbg('arm:' + reason + ' source=' + cred.source + ' pwLen=' + String(cred.password).length);
    // v1.5.10 / v1.6.0: a WebVPN gateway with no exact vault entry (or with a
    // different password typed by the user) is saved provisionally so the next
    // load has an exact entry. The write is transactional: a later explicit
    // credential error rolls it back instead of leaving a wrong password.
    try {
      if (shouldEarlySave(cred)) {
        var txid = newTxid();
        attempt.early = true;
        attempt.txid = txid;
        candidate.early = true;
        rememberEarlyTx(txid);
        dbg('save:early-gateway');
        saveCandidate({
          url: location.href,
          username: cred.username,
          password: cred.password,
          name: pageName(),
          key: siteKey(),
          txid: txid,
        }, { attempt: attempt, early: true });
      }
    } catch (e) { /* ignore */ }
    stopWatch();
    watchTimer = setInterval(watchTick, 400);
    setTimeout(watchTick, 350);
  }

  function watchTick() {
    if (!candidate) { stopWatch(); return; }
    var elapsed = Date.now() - candidate.at;
    // Watch timeout: no positive signal within 15s -> drop the candidate.
    // There is no timer-based save: a slow API's error text can arrive after
    // any fixed window (v1.5.0 regressed this on bilibili).
    if (elapsed > SAVE_WATCH_MS) { stopWatch(); candidate = null; dbg('noSave:timeout'); return; }

    var moved = location.href !== candidate.url;
    var gone = passwordFields().length === 0;

    // 失败文案优先于一切：站点失败后常常先清空/重建表单，若先查候选值会
    // 误判成 changed，错过 error 路径（坏条目标记 + 填充封锁）。
    var errNow = errorHitInfo();
    var errKind = errorKind(errNow);
    var challengeNow = candidate.challengeSeen || isChallengeContext() || (moved && isChallengePage());
    if (errNow.hits > candidate.baselineHits) {
      // Captcha/SMS/OTP failure is not a password failure. Keep a provisional
      // (early) save; without one, keep the candidate for the user to retry.
      if (errKind === 'challenge' || (challengeNow && errKind !== 'credential')) {
        candidate.challengeSeen = true;
        dbg('noSave:challenge-error');
        if (candidate.early) {
          dbg('challenge:keep-early');
          if (candidate.attempt && candidate.attempt.txid) {
            watchEarlyError({ txid: candidate.attempt.txid });
          }
          toast('验证码/二次验证未通过，密码已保留');
        } else {
          stashPending(candidate, true);
        }
        stopWatch();
        candidate = null;
        return;
      }
      if (candidate.attempt) candidate.attempt.errorSeen = true;
      abortSave('error', errNow.near, errKind);
      return;
    }

    // Only “还停在原页、表单还在”时才要求候选凭据原样存在。表单消失或
    // 页面已跳转本身就是成功信号，此时密码框当然读不到了。
    if (!moved && !gone) {
      // S1 / §8b-1: compare against any non-empty value, not "typed by a
      // human". Empty = the site cleared the form after a failure; treat the
      // value as unchanged (still candidate).
      var cred = currentCredential();
      if (cred && cred.password && cred.password !== candidate.password) { abortSave('changed'); return; }
    }

    // S2 / §8b-5: navigated into a challenge page (riskVerify / captcha / SMS)
    // — the password is already accepted, but login is not finished. For an
    // early save we keep the password; for a normal candidate we hand it to
    // /pending with the long TTL and wait for the final landing page.
    if (challengeNow) {
      candidate.challengeSeen = true;
      if (moved) {
        dbg('challenge:wait');
        if (!candidate.early) stashPending(candidate, true);
        stopWatch();
        candidate = null;
        return;
      }
      // A same-page OTP/captcha step: keep watching; a later formGone/evidence
      // can still commit a non-early candidate.
      dbg('challenge:same-page');
    }

    var verdict = decideSave({
      errorHits: errNow.hits,
      baselineHits: candidate.baselineHits,
      urlChanged: moved,
      formGone: gone,
      loginEvidence: !moved && !gone && loginEvidence(),
      elapsedMs: elapsed,
      waitMs: SAVE_CONFIRM_MS,
    });
    if (verdict === 'abort') { abortSave('error'); return; }
    if (verdict === 'save') commitSave(moved ? 'nav' : (gone ? 'form-gone' : 'evidence'));
    // verdict 'wait' -> keep observing until a positive signal or timeout
  }

  function commitSave(reason) {
    var c = candidate;
    stopWatch();
    candidate = null;
    if (!c) return;
    dbg('commit:' + reason);
    saveCandidate(c);
  }

  function abortSave(reason, nearForm, errKind) {
    stopWatch();
    var c = candidate;
    candidate = null;
    var kind = errKind || 'unknown';
    var challenge = isChallengeContext();
    dbg('noSave:' + reason + (reason === 'error' ? (nearForm ? ':near' : ':page') : '') +
      (reason === 'error' ? ':kind=' + kind : ''));
    if (reason === 'error') {
      // v1.6.0: only an explicit credential error undoes a provisional save.
      // A captcha/OTP error means the password was already accepted; keep it.
      var undo = kind === 'credential' ||
        ((kind === 'login-failed' || kind === 'unknown') && nearForm && !challenge);
      if (c && c.early && c.attempt && undo) {
        c.attempt.errorSeen = true;
        rollbackAttempt(c.attempt, null);
      }
      if (challenge && kind !== 'credential') {
        dbg('noSave:challenge-error');
        toast('验证码/二次验证未通过，密码已保留');
        return;
      }
      // S3-2: block autofill for a while — the site will clear/rebuild the
      // form and the old (wrong) password must not come right back.
      fillBlockedUntil = Date.now() + FILL_BLOCK_MS;
      // S4 + v1.5.1 (P2): remember which item failed so the bridge stops
      // offering it — but only when the failure text came from the form
      // neighborhood. A whole-page fallback hit may be unrelated prose;
      // block autofill on it, never blacklist a (correct) item for 7 days.
      // The itemId is known when the fill happened after this script loaded;
      // on the very first fill of a page the candidate may not carry it yet.
      if (nearForm && c && (c.itemId || c.filledId)) {
        call('/flag', { id: c.itemId || c.filledId, reason: 'login-failed' })
          .then(function () { return ensureLookup(true); })
          .catch(function () { /* ignore */ });
      }
      toast('这次看起来没登录成功，没有保存');
    }
  }

  function newTxid() {
    try {
      var a = new Uint8Array(12);
      crypto.getRandomValues(a);
      var out = '';
      for (var i = 0; i < a.length; i++) out += ('0' + a[i].toString(16)).slice(-2);
      return out;
    } catch (e) {
      return (Date.now().toString(16) + Math.random().toString(16).slice(2, 14)).slice(0, 24);
    }
  }

  function saveCandidate(c, opts) {
    var attempt = (opts && opts.attempt) || c.attempt || null;
    var key = c.key + '|' + c.username + '|' + c.password;
    if (lastSave.key === key && Date.now() - lastSave.at < SAVE_DEBOUNCE) return;
    lastSave = { key: key, at: Date.now() };
    // v1.6.0: create the transaction id BEFORE the request and persist it for
    // provisional saves. If the page navigates while the 4–5s CLI write is
    // still running, the next page can still find the txid and undoing the
    // write does not depend on this page surviving the response.
    var txid = (attempt && attempt.txid) || c.txid || newTxid();
    if (attempt) attempt.txid = txid;
    else c.txid = txid;
    if (c.early) rememberEarlyTx(txid);
    return call('/save', {
      url: c.url,
      username: c.username,
      password: c.password,
      name: c.name || pageName(),
      itemId: c.itemId || '',
      txid: txid,
    }).then(function (res) {
      lookupCache = { host: '', at: 0, items: [] };
      if (attempt) {
        attempt.saveResult = res;
        if (res && res.txid) attempt.txid = res.txid;
      }
      if (c.early && res && res.txid) rememberEarlyTx(res.txid);
      var who = res.username || c.username || '';
      var label = (res.name || c.name || '') + (who ? ' / ' + who : '');
      if (res.action === 'created') toast('已自动保存到 Bitwarden：' + label);
      else if (res.action === 'updated') toast('已更新 Bitwarden 里的密码：' + label);
      else toast('密码没有变化，未重复写入：' + label);
      dbg('saveOk:' + (res && res.action) + ':id=' + (res && res.id));
      // The save may have completed after watchTick already saw a credential
      // error. Undo it now that the bridge has a transaction id.
      if (attempt && attempt.errorSeen) rollbackAttempt(attempt, res);
      // Post-save guard: a slow API can deliver the failure text after any
      // fixed single-shot window (E2E caught the error arriving 100ms after
      // a 5s guard). Poll for up to 10 minutes; only an explicit credential
      // error is allowed to undo the save. Challenge pages need this long for
      // SMS/captcha retries.
      if (res && res.id && res.action !== 'unchanged') {
        var guardTicks = 0;
        var guardTimer = setInterval(function () {
          guardTicks += 1;
          if (guardTicks > 600) {
            clearInterval(guardTimer);
            // No error within the guard window: commit the provisional save.
            if (attempt && attempt.txid) forgetEarlyTx(attempt.txid);
            return;
          }
          var guardInfo = errorHitInfo();
          if (guardInfo.hits > c.baselineHits) {
            clearInterval(guardTimer);
            var kind = errorKind(guardInfo);
            var challenge = kind === 'challenge' ||
              (isChallengeContext() && kind !== 'credential') ||
              (attempt && attempt.challengeSeen && kind !== 'credential');
            dbg('lateError:id=' + res.id + (guardInfo.near ? ':near' : ':page') + ':kind=' + kind);
            if (challenge) {
              // SMS / captcha / OTP failed after the password was accepted.
              // Keep the saved password; do not flag it as a bad credential.
              // Keep a late credential-error guard too: some sites only say
              // "密码错误" after a captcha/SMS step.
              if (attempt) attempt.challengeSeen = true;
              if (attempt && attempt.txid) watchEarlyError({ txid: attempt.txid });
              toast('验证码/二次验证未通过，密码已保留');
              return;
            }
            var undo = !!attempt && (kind === 'credential' ||
              ((kind === 'login-failed' || kind === 'unknown') && guardInfo.near));
            if (undo) {
              attempt.errorSeen = true;
              rollbackAttempt(attempt, res);
            }
            // v1.5.1 (P2): same policy as abortSave — only flag the item when
            // the late error text is form-neighborhood sourced; a whole-page
            // fallback hit just pauses autofill.
            if (guardInfo.near) {
              call('/flag', { id: res.id, reason: 'late-error' })
                .then(function () { return ensureLookup(true); })
                .catch(function () { /* ignore */ });
            }
            fillBlockedUntil = Date.now() + FILL_BLOCK_MS;
            toast(undo ? '检测到登录错误，已撤销这次保存并暂停自动填充' :
              '注意：保存后页面出现了报错，已暂停自动填充');
          }
        }, 1000);
      }
    }).catch(function (e) {
      var m = e && e.message ? e.message : 'unknown';
      dbg('saveErr:' + m);
      if (/ambiguous/.test(m)) toast('同站多条候选无法确定该更新哪条，没有写入；请手动确认');
      else toast('自动保存失败：' + m);
    });
  }

  // 经典 form 提交会整页跳转，当前页来不及等结果：把候选凭据交给桥暂存
  // （只在桥的进程内存里），落地页判断成败后再写库。
  // §8b-6: only real login submits are stashed (reason-checked), and a
  // challenge hop gets the long TTL.
  function stashPending(c, challenge) {
    try {
      var blob = new Blob([JSON.stringify({
        url: c.url, username: c.username, password: c.password,
        name: c.name, itemId: c.itemId || '', challenge: !!challenge,
      })], { type: 'text/plain;charset=UTF-8' });
      navigator.sendBeacon(BRIDGE + '/pending?token=' + encodeURIComponent(TOKEN), blob);
      dbg('pending:stashed' + (challenge ? ':challenge' : ''));
    } catch (e) { dbg('pending:error'); }
  }

  var LOGIN_REASONS = { submit: 1, enter: 1, click: 1, pointerdown: 1 };

  function resumePending(attempt) {
    if (bridgeDown) return;
    attempt = attempt || 0;
    // peek first (non-consuming): a challenge page (riskVerify...) must NOT
    // take the candidate — the final landing page needs it. Only take when
    // this page could actually be the end of the login flow.
    call('/pending/peek', { url: location.href }).then(function (res) {
      var p = res && res.pending;
      if (!p || !p.password) {
        // pagehide 的 sendBeacon 可能比新页面的请求晚到一点，重试两次
        if (attempt < 2) setTimeout(function () { resumePending(attempt + 1); }, 600);
        return;
      }
      // challenge hop: leave the pending in the bridge, re-check later.
      if (isChallengePage()) {
        dbg('resume:challenge');
        if (attempt < 6) setTimeout(function () { resumePending(attempt + 1); }, 2500);
        return;
      }
      var state = {
        passwordFields: passwordFields().length,
        errorHits: errorHitInfo().hits,
        baselineHits: 0,
        loginEvidence: !!loginEvidence(),
      };
      // §8b-2 (hardened): a landing page must carry POSITIVE logged-in
      // evidence (avatar/logout/nickname) — "no password field" alone is not
      // evidence, a logged-out homepage has none either. A login page never
      // passes here, so the candidate stays available for the real landing.
      var verdict = landingLoggedInVerdict(state);
      if (!verdict.save) {
        if (verdict.reason === 'error') {
          var info = errorHitInfo();
          var kind = errorKind(info);
          // A wrong captcha/SMS/OTP is not a wrong password: keep the pending
          // candidate so the user can retry the challenge step.
          if (kind === 'challenge' || (isChallengeContext() && kind !== 'credential')) {
            dbg('resume:challenge-error');
            toast('验证码/二次验证未通过，密码已保留');
            if (attempt < 6) setTimeout(function () { resumePending(attempt + 1); }, 2500);
            return;
          }
          dbg('resume:error');
          call('/pending/take', { url: location.href }).catch(function () { /* ignore */ });
          toast('这次看起来没登录成功，没有保存');
        } else {
          dbg('resume:' + verdict.reason);
          if (attempt < 6) setTimeout(function () { resumePending(attempt + 1); }, 2500);
        }
        return;
      }
      // looks logged in with evidence: consume the candidate, settle 3s, then write.
      setTimeout(function () {
        call('/pending/take', { url: location.href }).then(function (res2) {
          var p2 = res2 && res2.pending;
          if (!p2 || !p2.password) return;
          var finalState = {
            passwordFields: passwordFields().length,
            errorHits: errorHitInfo().hits,
            baselineHits: state.errorHits,
            loginEvidence: !!loginEvidence(),
          };
          if (!landingLoggedInVerdict(finalState).save) {
            dbg('resume:unsettled');
            return;
          }
          var pAttempt = {
            id: newTxid(), early: false, errorSeen: false, challengeSeen: false,
            txid: '', saveResult: null, rollbackStarted: false, rollbackPending: false,
          };
          saveCandidate({
            url: p2.url,
            username: p2.username || '',
            password: p2.password,
            name: p2.name || '',
            itemId: p2.itemId || '',
            key: siteKeyFromUrl(p2.url),
          }, { attempt: pAttempt });
        }).catch(function () { /* ignore */ });
      }, LANDING_SETTLE_MS);
    }).catch(function () { /* ignore */ });
  }

  // v1.6.0: after a reload, an early (provisional) save may already be in the
  // vault. Check the new page for an explicit credential error before letting
  // autofill put that password back; rollback is queued behind the save in the
  // bridge, so it also works when the save was still running during unload.
  var earlyReconcileDone = false;
  var earlyReconcilePromise = null;
  var EARLY_GUARD_MS = 10 * 60 * 1000;
  var earlyWatchTimer = null;
  var earlyWatchTxid = '';

  function rollbackEarlyTx(rec, label) {
    dbg((label || 'early') + ':rollback');
    return call('/rollback', { txid: rec.txid }).then(function (out) {
      forgetEarlyTx(rec.txid);
      fillBlockedUntil = Date.now() + FILL_BLOCK_MS;
      var action = out && out.action;
      if (action === 'skipped') {
        dbg((label || 'early') + ':rollback-skipped');
        toast('检测到登录错误，但密码已被更新，未回滚');
      } else {
        dbg((label || 'early') + ':rollback-' + (action || 'unknown'));
        toast('检测到登录错误，已撤销自动保存');
      }
      return out;
    }).catch(function (e) {
      dbg((label || 'early') + ':rollbackErr:' + String((e && e.message) || e).slice(0, 80));
      toast('检测到登录错误，但自动回滚失败；请检查 Bitwarden');
      throw e;
    });
  }

  // A slow API may print the password error seconds after the page loads (or
  // after the user submits a captcha/SMS step). Keep a short, read-only guard
  // so a provisional save can still be undone without re-writing a correct
  // password. Challenge errors are ignored: the password itself was accepted.
  function watchEarlyError(rec) {
    if (!rec || !rec.txid || earlyWatchTxid === rec.txid) return;
    earlyWatchTxid = rec.txid;
    if (earlyWatchTimer) { clearInterval(earlyWatchTimer); earlyWatchTimer = null; }
    var started = Date.now();
    earlyWatchTimer = setInterval(function () {
      if (Date.now() - started > EARLY_GUARD_MS) {
        clearInterval(earlyWatchTimer);
        earlyWatchTimer = null;
        forgetEarlyTx(rec.txid);
        return;
      }
      var info = errorHitInfo();
      if (!info.hits) return;
      var kind = errorKind(info);
      if (kind === 'challenge') return;
      var challenge = isChallengeContext();
      var undo = kind === 'credential' ||
        ((kind === 'login-failed' || kind === 'unknown') && info.near && !challenge);
      if (!undo) return;
      clearInterval(earlyWatchTimer);
      earlyWatchTimer = null;
      dbg('early:late:' + kind + (info.near ? ':near' : ':page'));
      rollbackEarlyTx(rec, 'early-late').catch(function () { /* toast already shown */ });
    }, 1000);
  }

  function reconcileEarlySave() {
    if (earlyReconcileDone) return Promise.resolve();
    if (earlyReconcilePromise) return earlyReconcilePromise;
    var rec = readEarlyTx();
    if (!rec) { earlyReconcileDone = true; return Promise.resolve(); }
    earlyReconcilePromise = new Promise(function (resolve) {
      // Give a reloaded login page a moment to render its error text.
      setTimeout(resolve, 650);
    }).then(function () {
      if (isChallengeContext()) {
        dbg('early:challenge-keep');
        watchEarlyError(rec);
        return null;
      }
      var info = errorHitInfo();
      var kind = errorKind(info);
      if (info.hits > 0 && (kind === 'credential' ||
        (kind === 'login-failed' && !isChallengeContext()) ||
        (kind === 'unknown' && info.near))) {
        return rollbackEarlyTx(rec, 'early');
      }
      // No error yet: allow fill, but keep watching for a delayed credential
      // error (e.g. "captcha passed / 密码错误" after a redirect).
      if (loginEvidence()) {
        // Positive logged-in page: this provisional save is now a normal
        // credential, so stop treating a later unrelated error as its undo.
        forgetEarlyTx(rec.txid);
        return null;
      }
      watchEarlyError(rec);
      return null;
    }).then(function () {
      earlyReconcileDone = true;
    }).catch(function () {
      earlyReconcileDone = true;
    });
    return earlyReconcilePromise;
  }

  // Cross-origin SSO error pages cannot read the original page's
  // sessionStorage. Ask the bridge for a recent provisional save, but the
  // bridge only acts when exactly one candidate matches the username (and,
  // when available, document.referrer's host). This is deliberately not a
  // username-wide undo.
  var recentRollbackTries = 0;
  var recentRollbackTimer = null;
  var recentRollbackInFlight = false;
  var recentRollbackDone = false;

  function scheduleRecentRollback() {
    if (recentRollbackDone || recentRollbackInFlight || recentRollbackTimer) return;
    if (recentRollbackTries >= 5) return;
    var delays = [900, 2200, 4500, 8000, 15000];
    recentRollbackTimer = setTimeout(function () {
      recentRollbackTimer = null;
      tryRecentRollback();
    }, delays[recentRollbackTries] || 15000);
  }

  function tryRecentRollback() {
    if (recentRollbackDone || recentRollbackInFlight) return;
    // Same-origin pages still have their exact txid and the normal reconcile
    // path; never let the broad fallback race it.
    if (readEarlyTx()) return;
    var info = errorHitInfo();
    if (!info.hits) {
      recentRollbackTries += 1;
      scheduleRecentRollback();
      return;
    }
    var kind = errorKind(info);
    // Same policy as the local early-save path: explicit credential errors and
    // form-neighborhood generic login errors may undo; challenge text must not.
    var undo = kind === 'credential' ||
      ((kind === 'login-failed' || kind === 'unknown') && info.near && !isChallengeContext());
    if (!undo) {
      recentRollbackTries += 1;
      scheduleRecentRollback();
      return;
    }
    var username = currentUsernameValue();
    if (!username) {
      recentRollbackTries += 1;
      scheduleRecentRollback();
      return;
    }
    recentRollbackInFlight = true;
    call('/rollback-recent', {
      username: username,
      referrer: document.referrer || '',
      pageUrl: location.href,
      maxAgeMs: 10 * 60 * 1000,
    }).then(function (res) {
      recentRollbackInFlight = false;
      var action = res && res.action;
      var reason = res && res.reason;
      if (action === 'deleted' || action === 'restored' || action === 'already-gone') {
        recentRollbackDone = true;
        fillBlockedUntil = Date.now() + FILL_BLOCK_MS;
        dbg('recent:rollback-' + action);
        toast('检测到跨域登录错误，已撤销刚才的自动保存');
        return;
      }
      if (action === 'skipped' && (reason === 'ambiguous' || reason === 'newer-save')) {
        recentRollbackDone = true;
        dbg('recent:' + reason);
        if (reason === 'ambiguous') toast('检测到登录错误，但有多个候选，未自动回滚');
        return;
      }
      dbg('recent:' + (action || 'none') + ':' + (reason || ''));
      recentRollbackTries += 1;
      scheduleRecentRollback();
    }).catch(function (e) {
      recentRollbackInFlight = false;
      dbg('recentErr:' + String((e && e.message) || e).slice(0, 80));
      recentRollbackTries += 1;
      scheduleRecentRollback();
    });
  }

  function userEditKey() {
    try { return USER_EDIT_PREFIX + location.origin + location.pathname; } catch (e) { return ''; }
  }

  function markUserEdited() {
    try {
      var key = userEditKey();
      if (key) sessionStorage.setItem(key, String(Date.now()));
    } catch (e) { /* storage disabled */ }
  }

  function userEditedRecently() {
    try {
      var key = userEditKey();
      if (!key) return false;
      var at = Number(sessionStorage.getItem(key) || 0);
      if (!at) return false;
      if (Date.now() - at > USER_EDIT_TTL) {
        sessionStorage.removeItem(key);
        return false;
      }
      return true;
    } catch (e) { return false; }
  }

  function markTyped(e) {
    var t = e.target;
    if (!t || t.tagName !== 'INPUT' || !e.isTrusted) return;
    // v1.5.4: Tab/arrows/modifiers are not typing. The old handler marked the
    // field on ANY trusted keydown, so tabbing into an empty password box
    // blocked autofill for the rest of the page.
    if (e.type === 'keydown') {
      var k = e.key || '';
      if (k.length !== 1 && k !== 'Backspace' && k !== 'Delete') return;
    }
    touched.add(t);
    // v1.5.8: remember a real password edit across a failed-login reload.
    // Without this, the page reloads, the WeakSet is empty, and the bridge
    // puts the old candidate back — which is exactly the "it keeps refilling
    // the wrong password" loop seen on the 10.19.10.200 signin page.
    if (t.type === 'password') markUserEdited();
  }

  var BTN_SELECTOR = 'button, a, [role=button], input[type=submit], input[type=button],' +
    '[class*="btn" i], [class*="login" i], [id*="login" i], [class*="submit" i], [id*="submit" i]';

  function loginButton(el) {
    if (!el || !el.closest) return false;
    var btn = el.closest(BTN_SELECTOR);
    if (!btn) return false;
    var label = [
      btn.innerText || '', btn.value || '', btn.getAttribute('aria-label') || '',
      btn.getAttribute('title') || '', btn.className || '', btn.id || '',
    ].join(' ');
    return /登录|登入|登陆|立即|log\s*in|sign\s*in|submit|提交/i.test(label);
  }

  // 找「包含密码框的容器」：登录按钮常常是 div/span、没有 form，所以按容器兜底
  function pwContainer(el) {
    if (!el || !el.closest) return null;
    var f = el.closest('form');
    if (f && f.querySelector('input[type=password]')) return f;
    var n = el;
    for (var i = 0; n && n !== document.body && i < 6; i++) {
      if (n.querySelector && n.querySelector('input[type=password]')) return n;
      n = n.parentElement;
    }
    return null;
  }

  document.addEventListener('beforeinput', markTyped, true);
  document.addEventListener('input', markTyped, true);
  document.addEventListener('paste', markTyped, true);

  document.addEventListener('keydown', function (e) {
    markTyped(e);
    if (!e.isTrusted || e.key !== 'Enter') return;
    var t = e.target;
    var pw = null;
    if (t && t.tagName === 'INPUT') {
      if (t.type === 'password') pw = t;
      else if (t.form) pw = t.form.querySelector('input[type=password]');
      else { var box = pwContainer(t); pw = box && box.querySelector('input[type=password]'); }
    }
    if (!pw || !pw.value) return;
    dbg('enter-in-login');
    armSave('enter');
  }, true);

  document.addEventListener('submit', function () {
    armSave('submit');
  }, true);

  document.addEventListener('click', function (e) {
    if (loginButton(e.target)) armSave('click');
  }, true);

  document.addEventListener('pointerdown', function (e) {
    if (loginButton(e.target)) armSave('pointerdown');
  }, true);

  // 页面要走了：只有真的在提交登录（有候选、且这个候选来自真实的登录动作）
  // 才把凭据交给桥暂存，由落地页判断成败后再写库。
  window.addEventListener('pagehide', function () {
    var c = candidate;
    if (!c) return;
    stopWatch();
    candidate = null;
    if (!LOGIN_REASONS[c.reason]) { dbg('noSave:leave-passive'); return; }
    var info = errorHitInfo();
    if (info.hits > c.baselineHits) {
      var kind = errorKind(info);
      var challenge = kind === 'challenge' || (isChallengeContext() && kind !== 'credential');
      if (c.early && c.attempt && !challenge &&
        (kind === 'credential' || kind === 'login-failed' || kind === 'unknown')) {
        var txid = c.attempt.txid || (readEarlyTx() || {}).txid;
        if (txid) {
          try {
            navigator.sendBeacon(BRIDGE + '/rollback?token=' + encodeURIComponent(TOKEN),
              new Blob([JSON.stringify({ txid: txid })], { type: 'text/plain;charset=UTF-8' }));
            forgetEarlyTx(txid);
            dbg('leave:rollback');
          } catch (e) { /* reload reconciliation will retry */ }
        }
      }
      dbg('noSave:leave-error' + (challenge ? ':challenge' : ''));
      return;
    }
    stashPending(c, !!c.challengeSeen || isChallengeContext());
  });

  document.addEventListener('focusin', function (e) {
    var t = e.target;
    if (!t || t.tagName !== 'INPUT') return;
    if (t.type === 'password' || USER_HINT.test(t.name + ' ' + t.id + ' ' + (t.getAttribute('placeholder') || ''))) {
      scheduleFill();
    }
  }, true);

  var pendingFill = false;
  function scheduleFill() {
    if (pendingFill) return;
    pendingFill = true;
    setTimeout(function () { pendingFill = false; tryFill(); }, 250);
  }

  // v1.5.4: SPA route changes do not reload the page. Without this reset,
  // pageFilled stayed true forever after one fill, so "logout -> login" in the
  // same tab was never autofilled again.
  function onUrlChange() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    pageFilled = false;
    fillBlockedUntil = 0;
    candidate = null;
    lastFilledId = '';
    lookupCache = { host: '', at: 0, items: [] };
    if (recentRollbackTimer) { clearTimeout(recentRollbackTimer); recentRollbackTimer = null; }
    recentRollbackTries = 0;
    recentRollbackDone = false;
    recentRollbackInFlight = false;
    scheduleRecentRollback();
    scheduleFill();
  }

  (function hookHistory() {
    try {
      var wrap = function (name) {
        var orig = history[name];
        if (!orig) return;
        history[name] = function () {
          var ret = orig.apply(this, arguments);
          try { onUrlChange(); } catch (e) { /* ignore */ }
          return ret;
        };
      };
      wrap('pushState');
      wrap('replaceState');
    } catch (e) { /* ignore */ }
    window.addEventListener('popstate', onUrlChange);
    window.addEventListener('hashchange', onUrlChange);
  })();

  function pageName() {
    var title = (document.title || '').trim();
    var parts = title.split(/\s+[-|–—:|]\s+/);
    if (parts.length > 1) title = parts[0].trim();
    title = title.slice(0, 60);
    if (title.length < 2) title = location.hostname;
    return title;
  }

  // v1.5.4: start the vault lookup while the document is still parsing. The
  // old flow waited for document-idle, then made the HTTP request, so a
  // login form could be interactive for 1-3s (p90 17s cold) with empty
  // fields. tryFill() still runs at DOM-ready and uses this cached result.
  var prefetched = false;
  function prefetch() {
    if (prefetched) return;
    prefetched = true;
    try { ensureLookup().catch(function () { /* ignore */ }); } catch (e) { /* ignore */ }
  }

  function helloAndResume() {
    // S7: prove in bridge.log which version is actually running in the page.
    call('/hello', { version: VERSION, page: location.hostname }).catch(function () { /* ignore */ });
    resumePending();
  }

  function startFillLoop() {
    if (fillTimer) return;
    scheduleFill();
    setTimeout(scheduleFill, 1200);
    setTimeout(scheduleFill, 3000);
    if (window.MutationObserver) {
      var mo = new MutationObserver(function () { scheduleFill(); });
      mo.observe(document.documentElement, { childList: true, subtree: true });
    }
    fillTimer = setInterval(tryFill, 2500);
  }

  function activateFrame() {
    if (frameActive) return;
    frameActive = true;
    if (frameWatch) { clearInterval(frameWatch); frameWatch = null; }
    if (frameMo) { frameMo.disconnect(); frameMo = null; }
    prefetch();
    helloAndResume();
    startFillLoop();
  }

  function boot() {
    if (IS_TOP) {
      helloAndResume();
      startFillLoop();
      scheduleRecentRollback();
      return;
    }
    // Subframe: wait for a real login surface before touching the bridge.
    if (hasLoginSurface()) { activateFrame(); return; }
    if (window.MutationObserver) {
      frameMo = new MutationObserver(function () {
        if (hasLoginSurface()) activateFrame();
      });
      frameMo.observe(document.documentElement, { childList: true, subtree: true });
    }
    frameWatch = setInterval(function () {
      if (hasLoginSurface()) { activateFrame(); return; }
      // A hidden login modal normally appears within a minute; after that the
      // childList observer above still covers inserted forms.
      if (++frameTicks > 12) { clearInterval(frameWatch); frameWatch = null; }
    }, 5000);
  }

  if (document.readyState === 'loading') {
    if (IS_TOP) prefetch();
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    if (IS_TOP) prefetch();
    boot();
  }
})();
