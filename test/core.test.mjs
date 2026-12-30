// Gate for the pure helpers shared by the userscript and the bridge.
// Run with: node --test test/   (or npm run gate)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseCredential,
  chooseFillItem,
  classifyLoginError,
  classifyLookupError,
  countErrorHits,
  countFallbackHits,
  countTrustedHits,
  decideSave,
  fillAllowed,
  filterShortLines,
  isChallengeUrl,
  itemScore,
  landingLoggedInVerdict,
  looksLikeOtp,
  rankCandidates,
  registrableDomain,
  sameSiteFamily,
  siteKeyFromParts,
  siteKeyFromUrl,
  uriKeys,
} from '../userscript/core.js';

test('siteKeyFromParts: plain hosts', () => {
  assert.equal(siteKeyFromParts('ids.neuq.edu.cn', '/login'), 'host:ids.neuq.edu.cn');
  assert.equal(siteKeyFromParts('WWW.Example.COM', '/'), 'host:example.com');
  assert.equal(siteKeyFromParts('', '/'), 'host:');
});

test('siteKeyFromParts: WebVPN gateway includes scheme + hex', () => {
  const hex = 'a1b2c3d4e5f60718';
  assert.equal(siteKeyFromParts('vpn.neuq.edu.cn', `/https/${hex}/web/1`), 'gw:vpn.neuq.edu.cn:https:' + hex);
  assert.equal(siteKeyFromParts('vpn.neuq.edu.cn', `/http/${hex.toUpperCase()}`), 'gw:vpn.neuq.edu.cn:http:' + hex);
  assert.equal(siteKeyFromParts('vpn.neuq.edu.cn', `/http-8000/${hex}/signin`), 'gw:vpn.neuq.edu.cn:http-8000:' + hex);
  // Too short / wrong shape -> ordinary host key
  assert.equal(siteKeyFromParts('vpn.neuq.edu.cn', '/https/abc/web'), 'host:vpn.neuq.edu.cn');
  assert.equal(siteKeyFromParts('vpn.neuq.edu.cn', `/mail/https/${hex}`), 'host:vpn.neuq.edu.cn');
});

test('siteKeyFromUrl: invalid input is empty, gateway url works', () => {
  assert.equal(siteKeyFromUrl('not a url'), '');
  assert.equal(siteKeyFromUrl('https://ids.neuq.edu.cn/login'), 'host:ids.neuq.edu.cn');
  assert.equal(
    siteKeyFromUrl('https://vpn.neuq.edu.cn/https/0123456789abcdef/x'),
    'gw:vpn.neuq.edu.cn:https:0123456789abcdef',
  );
});

test('registrableDomain: common suffixes and IPs', () => {
  assert.equal(registrableDomain('https://www.example.com/a'), 'example.com');
  assert.equal(registrableDomain('https://login.neuq.edu.cn/'), 'neuq.edu.cn');
  assert.equal(registrableDomain('https://a.b.example.co.uk/'), 'example.co.uk');
  assert.equal(registrableDomain('127.0.0.1:8793'), '127.0.0.1');
  assert.equal(registrableDomain('localhost'), 'localhost');
});

test('sameSiteFamily: subdomains are family, different sites are not', () => {
  assert.equal(sameSiteFamily('https://ids.neuq.edu.cn/login', 'https://mail.neuq.edu.cn/'), true);
  assert.equal(sameSiteFamily('https://a.edu.cn/', 'https://b.edu.cn/'), false);
  assert.equal(sameSiteFamily('https://vpn.neuq.edu.cn/https/0123456789abcdef/x', 'https://vpn.neuq.edu.cn/'), true);
  assert.equal(sameSiteFamily('', 'https://x.com/'), false);
});

test('uriKeys + itemScore: exact > subdomain > none', () => {
  const item = { login: { uris: [{ uri: 'https://ids.neuq.edu.cn/login' }, { uri: 'https://neuq.edu.cn/' }] } };
  assert.deepEqual(uriKeys(item), ['host:ids.neuq.edu.cn', 'host:neuq.edu.cn']);
  assert.equal(itemScore('host:ids.neuq.edu.cn', item), 3);
  assert.equal(itemScore('host:neuq.edu.cn', item), 3);
  assert.equal(itemScore('host:mail.neuq.edu.cn', item), 1);
  assert.equal(itemScore('host:example.com', item), 0);
  // gateway key is exact-only: a sibling host is never a candidate
  assert.equal(itemScore('gw:vpn.neuq.edu.cn:https:0123456789abcdef', item), 0);
  assert.equal(itemScore('gw:other.example:https:0123456789abcdef', item), 0);
});

test('itemScore: WebVPN gateway exact hex matches, nearby hex does not', () => {
  const h2 = 'a1a70fcd7e7e3900305ad9fc';
  const h1 = 'f3f444902632265e7b1d98e29d51367b0755';
  const gw = (hex, scheme = 'http-8000') => ({
    login: { uris: [{ uri: `https://vpn.neuq.edu.cn/${scheme}/${hex}/signin` }] },
  });
  assert.equal(itemScore(`gw:vpn.neuq.edu.cn:http-8000:${h2}`, gw(h2)), 3);
  assert.equal(itemScore(`gw:vpn.neuq.edu.cn:http-8000:${h2}`, gw(h1)), 0);
  assert.equal(itemScore(`gw:vpn.neuq.edu.cn:https:${h1}`, gw(h1, 'https')), 3);
  assert.equal(itemScore(`gw:vpn.neuq.edu.cn:http-8000:${h2}`, gw(h1)), 0);
});

test('countErrorHits: Chinese and English wording, one hit per line', () => {
  assert.equal(countErrorHits(''), 0);
  assert.equal(countErrorHits('欢迎登录'), 0);
  assert.equal(countErrorHits('用户名或密码错误'), 1);
  assert.equal(countErrorHits('The password is incorrect.'), 1);
  assert.equal(countErrorHits('Login failed: invalid password'), 1);
  assert.equal(countErrorHits('密码错误\n其他提示\n账号或密码错误'), 2);
});

test('decideSave: abort beats everything, then POSITIVE save signals, else wait', () => {
  const base = { errorHits: 0, baselineHits: 0, urlChanged: false, formGone: false, loginEvidence: false, elapsedMs: 0, waitMs: 3000 };
  assert.equal(decideSave(base), 'wait');
  assert.equal(decideSave({ ...base, errorHits: 1 }), 'abort');
  assert.equal(decideSave({ ...base, errorHits: 1, baselineHits: 1, urlChanged: true }), 'save');
  assert.equal(decideSave({ ...base, urlChanged: true }), 'save');
  assert.equal(decideSave({ ...base, formGone: true }), 'save');
  assert.equal(decideSave({ ...base, loginEvidence: true }), 'save');
  assert.equal(decideSave(null), 'wait');
});

test('decideSave: elapsed time alone NEVER saves (slow-API regression guard)', () => {
  const base = { errorHits: 0, baselineHits: 0, urlChanged: false, formGone: false, loginEvidence: false, waitMs: 3000 };
  assert.equal(decideSave({ ...base, elapsedMs: 3000 }), 'wait');
  assert.equal(decideSave({ ...base, elapsedMs: 30000 }), 'wait');
});

test('landingLoggedInVerdict: requires positive evidence, not just absence of form', () => {
  // logged-out homepage: no password field, no error, but NO evidence -> never save
  assert.deepEqual(
    landingLoggedInVerdict({ passwordFields: 0, errorHits: 0, baselineHits: 0, loginEvidence: false }),
    { save: false, reason: 'no-evidence' },
  );
  // evidence present -> save
  assert.deepEqual(
    landingLoggedInVerdict({ passwordFields: 0, errorHits: 0, baselineHits: 0, loginEvidence: true }),
    { save: true, reason: 'evidence' },
  );
  // still a login form
  assert.deepEqual(
    landingLoggedInVerdict({ passwordFields: 1, errorHits: 0, baselineHits: 0, loginEvidence: true }),
    { save: false, reason: 'login-form' },
  );
  // fresh error text
  assert.deepEqual(
    landingLoggedInVerdict({ passwordFields: 0, errorHits: 2, baselineHits: 1, loginEvidence: true }),
    { save: false, reason: 'error' },
  );
  assert.deepEqual(landingLoggedInVerdict(null).save, false);
});

// --- v1.5.0 ---------------------------------------------------------------

test('isChallengeUrl: risk/captcha pages yes, ordinary login pages no', () => {
  assert.equal(isChallengeUrl('https://passport.bilibili.com/pc/passport/riskVerify?gourl=x'), true);
  assert.equal(isChallengeUrl('https://x.com/captcha?id=1'), true);
  assert.equal(isChallengeUrl('https://x.com/login?sms=1'), true);
  assert.equal(isChallengeUrl('https://ids.example.edu.cn/login'), false);
  assert.equal(isChallengeUrl('https://x.com/'), false);
  assert.equal(isChallengeUrl('not a url'), false);
});

test('chooseCredential: any non-empty value is a candidate, provenance is informational', () => {
  assert.equal(chooseCredential([]), null);
  assert.equal(chooseCredential(null), null);
  assert.deepEqual(
    chooseCredential([{ value: '', source: 'user' }, { value: 'pw1', source: 'autofill' }]),
    { password: 'pw1', touched: false, source: 'autofill' },
  );
  assert.deepEqual(
    chooseCredential([{ value: 'pw2', touched: true, source: 'user' }]),
    { password: 'pw2', touched: true, source: 'user' },
  );
});

test('fillAllowed: once per navigation, and blocked after a login error', () => {
  assert.equal(fillAllowed({}), true);
  assert.equal(fillAllowed(null), true);
  assert.equal(fillAllowed({ pageFilled: true }), false);
  assert.equal(fillAllowed({ fillBlocked: true }), false);
  assert.equal(fillAllowed({ pageFilled: true, fillBlocked: true }), false);
});

test('landingLoggedInVerdict: replaced by the evidence-based test below', () => {
  assert.ok(true);
});

test('rankCandidates: score desc, then revisionDate desc, stable on ties', () => {
  const items = [
    { id: 'old', score: 3, revisionDate: '2020-01-01T00:00:00Z' },
    { id: 'new', score: 3, revisionDate: '2024-01-01T00:00:00Z' },
    { id: 'sub', score: 1, revisionDate: '2025-01-01T00:00:00Z' },
    { id: 'third', score: 3, revisionDate: '2022-01-01T00:00:00Z' },
  ];
  assert.deepEqual(rankCandidates(items).map((x) => x.id), ['new', 'third', 'old', 'sub']);
  // missing revisionDate sorts last among equals, input not mutated
  const plain = [{ id: 'a', score: 3 }, { id: 'b', score: 3 }];
  assert.deepEqual(rankCandidates(plain).map((x) => x.id), ['a', 'b']);
});

test('chooseFillItem: returns the bad candidate (for a visible toast), prefers usable, refuses ambiguous passwords', () => {
  // single good candidate
  assert.deepEqual(chooseFillItem([{ id: 'a', score: 3, username: 'u', password: 'p' }]), {
    id: 'a', score: 3, username: 'u', password: 'p',
  });
  // v1.5.4: all-bad is no longer silent null; tryFill must be able to toast.
  assert.deepEqual(chooseFillItem([{ id: 'a', score: 3, username: 'u', password: 'p', bad: true }]), {
    id: 'a', score: 3, username: 'u', password: 'p', bad: true,
  });
  // a usable candidate always beats a bad one at the same score
  assert.equal(chooseFillItem([
    { id: 'bad', score: 3, username: 'u', password: 'p1', bad: true },
    { id: 'ok', score: 3, username: 'u', password: 'p2' },
  ]).id, 'ok');
  // falls back to password-only candidate when nothing has a username
  assert.deepEqual(chooseFillItem([{ id: 'b', score: 3, username: '', password: 'p' }]), {
    id: 'b', score: 3, username: '', password: 'p',
  });
  // two same-score candidates with different passwords -> ambiguous, never autofill
  const amb = chooseFillItem([
    { id: 'a', score: 3, username: 'u1', password: 'p1' },
    { id: 'b', score: 3, username: 'u2', password: 'p2' },
  ]);
  assert.equal(amb.ambiguous, true);
  assert.equal(amb.items.length, 2);
  // two same-score candidates with the SAME password are fine
  const same = chooseFillItem([
    { id: 'a', score: 3, username: 'u1', password: 'p1' },
    { id: 'b', score: 3, username: 'u2', password: 'p1' },
  ]);
  assert.equal(same.ambiguous, undefined);
  assert.equal(same.id, 'a');
  // no passwords at all -> null
  assert.equal(chooseFillItem([{ id: 'a', score: 3, username: 'u', password: '' }]), null);
  // v1.5.7: one weak sibling is not proof -> never guess
  const weakOne = chooseFillItem([{ id: 'a', score: 1, username: 'u', password: 'p' }]);
  assert.equal(weakOne.weakSingle, true);
  // two weak siblings that agree on username+password -> shared SSO credential
  const weakConsensus = chooseFillItem([
    { id: 'a', score: 1, username: 'u', password: 'p' },
    { id: 'b', score: 1, username: 'u', password: 'p' },
  ]);
  assert.equal(weakConsensus.weakConsensus, true);
  assert.equal(weakConsensus.id, 'a');
  // weak siblings disagree on password -> ambiguous
  assert.equal(chooseFillItem([
    { id: 'a', score: 1, username: 'u', password: 'p1' },
    { id: 'b', score: 1, username: 'u', password: 'p2' },
  ]).ambiguous, true);
  // weak siblings agree on password but not username -> still ambiguous
  assert.equal(chooseFillItem([
    { id: 'a', score: 1, username: 'u1', password: 'p' },
    { id: 'b', score: 1, username: 'u2', password: 'p' },
  ]).ambiguous, true);
});
// --- v1.5.1 (P1: non-default port joins the site key) -----------------------

test('siteKeyFromParts: non-default port joins the key, defaults normalize away', () => {
  assert.equal(siteKeyFromParts('a.test', '/', '8080'), 'host:a.test:8080');
  assert.equal(siteKeyFromParts('a.test', '/', '80'), 'host:a.test');
  assert.equal(siteKeyFromParts('a.test', '/', '443'), 'host:a.test');
  assert.equal(siteKeyFromParts('a.test', '/', ''), 'host:a.test');
  assert.equal(siteKeyFromParts('a.test', '/', undefined), 'host:a.test');
  // gateway keys ignore the port (shape unchanged from 1.5.0)
  const hex = 'a1b2c3d4e5f60718';
  assert.equal(siteKeyFromParts('vpn.neuq.edu.cn', `/https/${hex}/`, '8443'), 'gw:vpn.neuq.edu.cn:https:' + hex);
});

test('siteKeyFromUrl: different ports differ, scheme never participates', () => {
  assert.equal(siteKeyFromUrl('http://a.test:8080/'), 'host:a.test:8080');
  assert.notEqual(siteKeyFromUrl('http://a.test:8080/'), siteKeyFromUrl('http://a.test:9090/'));
  // scheme must NOT be part of the key: http->https upgrade keeps filling
  assert.equal(siteKeyFromUrl('https://a.test:8080/'), siteKeyFromUrl('http://a.test:8080/'));
  assert.equal(siteKeyFromUrl('https://a.test:443/'), siteKeyFromUrl('https://a.test/'));
});

test('itemScore: same host with a different port scores 1 (legacy no-port entries keep matching)', () => {
  const noPort = { login: { uris: [{ uri: 'https://a.test/' }] } };
  const withPort = { login: { uris: [{ uri: 'http://a.test:8080/' }] } };
  assert.equal(itemScore('host:a.test:8080', noPort), 1);
  assert.equal(itemScore('host:a.test:8080', withPort), 3);
  assert.equal(itemScore('host:a.test:9090', withPort), 1);
  assert.equal(itemScore('host:a.test', withPort), 1);
  assert.equal(itemScore('host:b.test:8080', withPort), 0);
});

test('uriKeys: port-aware keys round-trip (save writes ported URI, lookup matches exactly)', () => {
  const item = { login: { uris: [{ uri: 'http://a.test:8080/login' }] } };
  assert.deepEqual(uriKeys(item), ['host:a.test:8080']);
  assert.equal(itemScore('host:a.test:8080', item), 3);
});

test('itemScore: sibling subdomains are weak candidates, gated by consensus', () => {
  const item = { login: { uris: [{ uri: 'https://passport.example.com/login' }] } };
  assert.equal(itemScore('host:login.example.com', item), 1);
  assert.equal(itemScore('host:www.example.com', item), 1);
  // parent/child remains a weak match
  const root = { login: { uris: [{ uri: 'https://example.com/' }] } };
  assert.equal(itemScore('host:mail.example.com', root), 1);
  // different registrable site still 0
  assert.equal(itemScore('host:evil-example.com', item), 0);
  // private suffix isolation must survive
  const gh = { login: { uris: [{ uri: 'https://bob.github.io/' }] } };
  assert.equal(itemScore('host:alice.github.io', gh), 0);
});

test('looksLikeOtp: verification-code hints only', () => {
  for (const s of ['otp', 'smsCode', 'auth_code', 'one-time-code', '验证码', '短信验证码', '动态码', 'captcha']) {
    assert.equal(looksLikeOtp(s), true, s);
  }
  for (const s of ['username', 'password', 'country code', 'postcode', 'account']) {
    assert.equal(looksLikeOtp(s), false, s);
  }
});

// --- v1.5.1 (P4: private suffixes isolate multi-tenant subdomains) ----------

test('registrableDomain: multi-tenant private suffixes isolate subdomains', () => {
  assert.equal(registrableDomain('https://alice.github.io/'), 'alice.github.io');
  assert.equal(registrableDomain('https://bob.github.io/'), 'bob.github.io');
  assert.equal(registrableDomain('https://y.pages.dev/'), 'y.pages.dev');
  assert.equal(registrableDomain('https://x.com.ar/'), 'x.com.ar');
  // alice vs bob: different registrable domains -> pending never crosses over
  assert.equal(sameSiteFamily('https://alice.github.io/', 'https://bob.github.io/'), false);
  // an item saved on bob.github.io must not autofill on alice.github.io
  const bob = { login: { uris: [{ uri: 'https://bob.github.io/' }] } };
  assert.equal(itemScore('host:alice.github.io', bob), 0);
  // classic second-level suffixes keep working
  assert.equal(registrableDomain('https://login.neuq.edu.cn/'), 'neuq.edu.cn');
});

// --- v1.5.1 (P2: prose lines are filtered out before error counting) --------

test('filterShortLines: long prose never counts, short form lines do', () => {
  const prose = 'The deployment ' + 'abcdefghij'.repeat(13) + ' failed validation.';
  assert.ok(prose.length > 120);
  assert.equal(countErrorHits(filterShortLines(prose)), 0);
  assert.equal(filterShortLines('密码错误\n' + 'y'.repeat(150) + ' incorrect\nok'), '密码错误\nok');
  assert.equal(countErrorHits(filterShortLines('用户名或密码错误')), 1);
  assert.equal(countErrorHits(filterShortLines('')), 0);
});

// --- v1.5.2: trusted sources vs whole-page fallback must count differently --

test('countTrustedHits: a LONG real error sentence still counts (no length filter)', () => {
  // Some sites deliver the failure text as one long sentence. Filtering it out
  // would abort nothing and save the wrong password — worse than a blacklist.
  const longErr = '您输入的密码不正确，请检查大小写后重新输入，如仍无法登录请联系管理员重置密码。'.repeat(4);
  assert.ok(longErr.length > 120);
  assert.equal(countTrustedHits(longErr), 1);
  // The old shared countIn() filtered every source, so this returned 0.
  assert.equal(countFallbackHits(longErr), 0);
});

test('countFallbackHits: whole-page prose stays filtered', () => {
  const prose = 'Deployment ' + 'abcdefghij'.repeat(13) + ' failed.';
  assert.ok(prose.length > 120);
  assert.equal(countFallbackHits(prose), 0);
  assert.equal(countFallbackHits('用户名或密码错误'), 1);
  assert.equal(countFallbackHits(''), 0);
});

test('classifyLoginError: credential vs challenge vs generic', () => {
  assert.equal(classifyLoginError('用户名或密码错误'), 'credential');
  assert.equal(classifyLoginError('手机号或密码错误'), 'credential');
  assert.equal(classifyLoginError('手机号码/密码错误'), 'credential');
  assert.equal(classifyLoginError('邮箱或密码错误'), 'credential');
  assert.equal(classifyLoginError('密码不正确，请重试'), 'credential');
  assert.equal(classifyLoginError('账号或密码错误，请重新输入验证码'), 'credential');
  assert.equal(classifyLoginError('验证码错误，请重新输入'), 'challenge');
  assert.equal(classifyLoginError('短信验证码已过期'), 'challenge');
  assert.equal(classifyLoginError('验证失败'), 'login-failed');
  assert.equal(classifyLoginError('登录失败'), 'login-failed');
  assert.equal(classifyLoginError('incorrect password'), 'credential');
  assert.equal(classifyLoginError('The verification code is invalid'), 'challenge');
  assert.equal(classifyLoginError('something unrelated'), 'unknown');
});

test('classifyLookupError: transport, timeout and every bridge error', () => {
  assert.equal(classifyLookupError('bridge unreachable'), 'unreachable');
  assert.equal(classifyLookupError('BRIDGE UNREACHABLE'), 'unreachable');
  assert.equal(classifyLookupError('bridge timeout'), 'timeout');
  assert.equal(classifyLookupError('forbidden'), 'error');
  assert.equal(classifyLookupError('http 500'), 'error');
  assert.equal(classifyLookupError('bad response'), 'error');
  assert.equal(classifyLookupError('no stored master password: run set-secret.mjs first'), 'error');
  assert.equal(classifyLookupError('bw: item is out of date'), 'error');
  assert.equal(classifyLookupError(''), 'error');
});
