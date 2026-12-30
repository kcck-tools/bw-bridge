// End-to-end harness for the save-confirmation logic (v1.5.0 → v1.5.3).
//
// Serves login scenarios on 127.0.0.1:8794 and a mock bridge on
// 127.0.0.1:8795 (so the real bridge and the vault are never touched).
// The page injects dist/bw-bridge.user.js rewritten to talk to :8795 plus a
// GM_xmlhttpRequest shim backed by fetch.
//
// Run:  node test/e2e-server.mjs
// Then open http://127.0.0.1:8794/login?mode=spa-fail (or spa-ok / nav / …)
// and inspect GET /state for recorded save/pending/log calls.
// POST /mock/items lets a test driver set what /lookup returns (§8b-9).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = fs.readFileSync(path.join(here, '..', 'dist', 'bw-bridge.user.js'), 'utf8');
const script = dist.replace("'http://127.0.0.1:8793'", "'http://127.0.0.1:8795'");
if (!script.includes("'http://127.0.0.1:8795'")) throw new Error('dist rewrite failed: no bridge constant found');

const state = { saves: [], rollbacks: [], recentRollbacks: [], pendings: [], flags: [], hellos: [], looks: [], log: [] };
let mockItems = [];

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
  });
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'cache-control': 'no-store',
  });
  res.end(body);
}

const mock = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'OPTIONS') return json(res, 204, {});
  if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, locked: false });
  if (req.method === 'GET' && url.pathname === '/state') return json(res, 200, state);
  const body = req.method === 'POST' ? await readBody(req) : {};
  if (req.method === 'POST' && url.pathname === '/lookup') {
    state.looks.push(body);
    let gw = false;
    try {
      gw = /^\/(?:https?(?:-\d+)?)\/[0-9a-f]{16,}\//i.test(new URL(String(body.url || '')).pathname);
    } catch { /* ignore */ }
    return json(res, 200, { host: '127.0.0.1', key: gw ? 'gw:127.0.0.1:http-8000:abcdef0123456789' : 'host:127.0.0.1', items: gw ? [] : mockItems });
  }
  if (req.method === 'POST' && url.pathname === '/mock/items') {
    mockItems = Array.isArray(body.items) ? body.items : [];
    return json(res, 200, { ok: true, count: mockItems.length });
  }
  if (req.method === 'POST' && url.pathname === '/save') {
    const txid = String(body.txid || '0123456789abcdef01234567');
    state.saves.push({ ...body, txid });
    return json(res, 200, {
      action: 'created', id: body.itemId || 'test-item',
      name: body.name || 'test', username: body.username || '', txid,
    });
  }
  if (req.method === 'POST' && url.pathname === '/rollback-recent') {
    state.recentRollbacks.push(body);
    if (!body.username) return json(res, 200, { ok: true, action: 'skipped', reason: 'no-username' });
    return json(res, 200, { ok: true, action: 'deleted', txid: 'recent-test' });
  }
  if (req.method === 'POST' && url.pathname === '/flag') {
    state.flags.push(body);
    return json(res, 200, { ok: true, id: body.id, cleared: !!body.clear });
  }
  if (req.method === 'POST' && url.pathname === '/hello') {
    state.hellos.push(body);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/pending') {
    state.pendings.push(body);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/pending/peek') {
    const p = state.pendings[state.pendings.length - 1];
    return json(res, 200, { ok: true, pending: p ? { ...p, at: Date.now() } : null });
  }
  if (req.method === 'POST' && url.pathname === '/pending/take') {
    const p = state.pendings.pop();
    return json(res, 200, { ok: true, pending: p ? { ...p, at: Date.now() } : null });
  }
  if (req.method === 'POST' && url.pathname === '/log') {
    state.log.push(String(body.msg || ''));
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: 'not found' });
});

const SHIM = `
window.GM_xmlhttpRequest = function (opts) {
  fetch(opts.url, { method: opts.method, headers: opts.headers, body: opts.data })
    .then(function (r) { return r.text().then(function (t) {
      if (opts.onload) opts.onload({ status: r.status, responseText: t });
    }); })
    .catch(function (e) { if (opts.onerror) opts.onerror(e); });
};
`;

function page(mode) {
  let body = '';
  let extra = '';
  if (mode === 'nav' || mode === 'navfail' || mode === 'nav-challenge' || mode === 'gw-nav-fail' || mode === 'gw-cross-fail') {
    let action = '/landing';
    if (mode === 'navfail' || mode === 'gw-nav-fail') action = '/landing-fail';
    if (mode === 'nav-challenge') action = '/challenge';
    if (mode === 'gw-cross-fail') action = 'http://localhost:8794/landing-fail';
    body = `
      <form id="f" action="${action}" method="get">
        <input id="u" name="u" autocomplete="username">
        <input id="p" name="p" type="password">
        <button id="go" type="submit">登录</button>
      </form>`;
  } else {
    if (mode === 'otp') {
      body = `
      <div id="loginbox">
        <input id="u" name="u" autocomplete="username">
        <input id="code" name="smsCode" inputmode="numeric" maxlength="6" placeholder="短信验证码">
        <input id="p" name="p" type="password">
        <button id="go" type="button">登录</button>
      </div>
      <div id="msg"></div>`;
    } else if (mode === 'otp-only') {
      body = `
      <div id="loginbox">
        <input id="u" name="u" autocomplete="username">
        <input id="code" name="smsCode" inputmode="numeric" maxlength="6" placeholder="短信验证码">
        <button id="go" type="button">登录</button>
      </div>
      <div id="msg"></div>`;
    } else if (mode === 'captcha') {
      body = `
      <div id="loginbox">
        <input id="u" name="u" autocomplete="username">
        <input id="p" name="p" type="password">
        <input id="c" name="verifyCode" placeholder="图形验证码">
        <button id="go" type="button">登录</button>
      </div>
      <div id="msg"></div>`;
    } else if (mode === 'register') {
      body = `
      <div id="loginbox">
        <input id="u" name="u" autocomplete="username">
        <input id="p" name="p" type="password" autocomplete="new-password">
        <input id="p2" name="confirmPassword" type="password" autocomplete="new-password">
        <button id="go" type="button">注册</button>
      </div>
      <div id="msg"></div>`;
    } else if (mode === 'form-fail-long') {
      // v1.5.2: a REAL <form> neighbourhood delivers a LONG failure sentence.
      // Trusted sources must count it verbatim (no 120-char filter) and abort.
      // Expected: saves=0, flags=1 (a genuine failure may blacklist the item).
      // With v1.5.1's shared countIn() the long line was dropped, the form was
      // then removed as a "success" signal, and the WRONG password got saved.
      body = `
      <form id="f" action="/landing" method="get">
        <input id="u" name="u" autocomplete="username">
        <input id="p" name="p" type="password">
        <button id="go" type="submit">登录</button>
        <div id="err"></div>
      </form>
      <div id="msg"></div>`;
    } else {
      body = `
      <div id="loginbox">
        <input id="u" name="u" autocomplete="username">
        <input id="p" name="p" type="password">
        <button id="go" type="button">登录</button>
      </div>
      <div id="msg"></div>`;
    }
    if (mode === 'sidefail-ok') {
      // v1.5.1 P2: a LONG unrelated prose line containing "failed" (>120
      // chars) must be filtered out before error counting — login still
      // succeeds and saves. Assert /state: saves=1, flags=0.
      body += `
      <aside id="side" style="position:fixed;left:8px;top:8px;width:260px">
        <p>${'Build ' + 'abcdefghij'.repeat(13) + ' failed validation, please check the deployment log for details and contact your administrator if the problem persists, thanks.'}</p>
      </aside>`;
    }
    if (mode === 'sidefail-block') {
      // v1.5.2: the "failed" line must appear AFTER the attempt starts.
      // v1.5.1 put it in the static HTML, so armSave's baseline already
      // counted it and the hit count never rose — the scenario silently
      // turned into a plain success (saves=1) instead of testing the
      // body-fallback abort path. Now: empty aside here, text injected by the
      // click handler below.
      body += `
      <aside id="side" style="position:fixed;left:8px;top:8px;width:260px"></aside>`;
    }
    extra = `
      <script>
        document.getElementById('go').addEventListener('click', function (ev) {
          var m = ${JSON.stringify(mode)};
          if (m === 'spa-fail') {
            setTimeout(function () {
              document.getElementById('msg').textContent = '用户名或密码错误';
            }, 700);
          } else if (m === 'gw-fail') {
            setTimeout(function () {
              document.getElementById('msg').textContent = '用户名或密码错误';
            }, 700);
          } else if (m === 'gw-fail-late') {
            setTimeout(function () {
              document.getElementById('msg').textContent = '用户名或密码错误';
            }, 5000);
          } else if (m === 'gw-captcha') {
            setTimeout(function () {
              document.getElementById('msg').textContent = '验证码错误，请重新输入';
            }, 700);
          } else if (m === 'gw-captcha-then-fail') {
            setTimeout(function () {
              document.getElementById('msg').textContent = '验证码错误，请重新输入';
            }, 700);
            setTimeout(function () {
              document.getElementById('msg').textContent = '密码错误，请重新登录';
            }, 3000);
          } else if (m === 'form-fail-long') {
            var LONG_ERR = '您输入的密码不正确，请检查大小写后重新输入，如仍无法登录请联系管理员重置密码。' +
              '多次失败后账号将被临时锁定，请稍后再试。';
            // preventDefault must run in THIS listener: listeners added while
            // the same event is dispatching are not invoked for that event.
            ev.preventDefault();
            setTimeout(function () {
              var err = document.getElementById('err');
              if (err) err.textContent = LONG_ERR; // inside the <form>
            }, 400);
            setTimeout(function () {
              var f = document.getElementById('f');
              if (f) f.remove();
              document.getElementById('msg').textContent = '登录成功';
            }, 1500);
          } else if (m === 'spa-fail-rebuild') {
            // S3-2: fail, then clear + rebuild the form like a React SPA.
            setTimeout(function () {
              document.getElementById('msg').textContent = '用户名或密码错误';
              var box = document.getElementById('loginbox');
              var fresh = document.createElement('div');
              fresh.id = 'loginbox';
              fresh.innerHTML = '<input id="u" name="u" autocomplete="username">' +
                '<input id="p" name="p" type="password">' +
                '<button id="go" type="button">登录</button>';
              box.replaceWith(fresh);
              document.getElementById('go').addEventListener('click', function () {
                document.getElementById('msg').textContent = '用户名或密码错误';
              });
            }, 700);
          } else if (m === 'sidefail-block') {
            // Short unrelated "failed" line appears only after the attempt,
            // from the page body (NOT the form neighbourhood). Expected:
            // saves=0 (abort on the new hit) and flags=0 (body fallback is
            // not allowed to blacklist an item).
            setTimeout(function () {
              var side = document.getElementById('side');
              if (side) side.innerHTML = '<p>Deployment failed.</p>';
            }, 400);
            setTimeout(function () {
              var box = document.getElementById('loginbox');
              if (box) box.remove();
              document.getElementById('msg').textContent = '登录成功';
            }, 1500);
          } else if (m === 'spa-ok-edit') {
            // scenario 3: user edits the autofilled password before submit
            setTimeout(function () {
              var box = document.getElementById('loginbox');
              if (box) box.remove();
              document.getElementById('msg').textContent = '登录成功';
            }, 700);
          } else {
            setTimeout(function () {
              var box = document.getElementById('loginbox');
              if (box) box.remove();
              document.getElementById('msg').textContent = '登录成功';
            }, 700);
          }
        });
      </script>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>测试登录</title></head><body>
    <h1>测试登录页</h1>${body}${extra}
    <script>
      // Test-only: let a CDP Enter key trigger the button click path.
      var _p = document.getElementById('p');
      if (_p) _p.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.defaultPrevented) {
          var _go = document.getElementById('go');
          if (_go) { e.preventDefault(); _go.click(); }
        }
      });
    </script>
    <script>${SHIM}</script>
    <script src="/bw-test.js"></script>
    <script>
      // Test-only reporter: mirror live input values into data-value so
      // headless Edge dump-dom can assert autofill without CDP.
      setTimeout(function () {
        var list = document.querySelectorAll('input');
        for (var i = 0; i < list.length; i++) {
          list[i].setAttribute('data-value', list[i].value || '');
        }
      }, 3500);
    </script>
  </body></html>`;
}

const web = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/bw-test.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(script);
  }
  if (url.pathname.startsWith('/http-8000/')) {
    const mode = url.searchParams.get('mode') || 'spa-ok';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(page(mode));
  }
  if (url.pathname === '/login') {
    const mode = url.searchParams.get('mode') || 'spa-fail';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(page(mode));
  }
  if (url.pathname === '/iframe') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>iframe host</title></head><body>
      <h1>iframe host</h1>
      <iframe id="ad" src="/plain" width="320" height="80"></iframe>
      <iframe id="login" src="/login?mode=spa-ok" width="420" height="220"></iframe>
      <script>${SHIM}</script>
      <script src="/bw-test.js"></script>
    </body></html>`);
  }
  if (url.pathname === '/iframe-late') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>iframe late host</title></head><body>
      <h1>iframe late host</h1>
      <iframe id="login" src="/plain?late=1" width="420" height="220"></iframe>
      <script>${SHIM}</script>
      <script src="/bw-test.js"></script>
    </body></html>`);
  }
  if (url.pathname === '/plain') {
    const late = url.searchParams.get('late') === '1' ? `
      <script>
        setTimeout(function () {
          var u = document.createElement('input'); u.id = 'u'; u.name = 'u'; u.autocomplete = 'username';
          var p = document.createElement('input'); p.id = 'p'; p.name = 'p'; p.type = 'password';
          document.body.appendChild(u); document.body.appendChild(p);
        }, 1200);
      </script>` : '';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>plain</title></head><body>
      <p>plain iframe, no login form</p>
      <script>${SHIM}</script>
      <script src="/bw-test.js"></script>${late}
    </body></html>`);
  }
  if (url.pathname === '/register') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(page('register'));
  }
  if (url.pathname === '/challenge') {
    // riskVerify-alike: URL matches the challenge regex, no password field.
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>安全验证</title></head><body>
      <h1>安全验证</h1><p>请完成验证</p>
      <script>${SHIM}</script>
      <script src="/bw-test.js"></script>
    </body></html>`);
  }
  if (url.pathname === '/landing-fail') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>登录失败</title></head><body>
      <h1>登录</h1>
      <div id="msg">用户名或密码错误</div>
      <form><input id="u" name="u"><input id="p" name="p" type="password"></form>
      <script>${SHIM}</script>
      <script>
        var _q = new URLSearchParams(location.search);
        var _u = document.getElementById('u');
        if (_u && _q.get('u')) _u.value = _q.get('u');
      </script>
      <script src="/bw-test.js"></script>
    </body></html>`);
  }
  if (url.pathname === '/landing') {
    // Landing page WITH positive logged-in evidence (avatar + logout link).
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>登录成功</title></head><body>
      <h1>登录成功</h1>
      <div id="nav"><img id="avatar" class="avatar" width="32" height="32" alt="头像">
      <a id="out" href="/logout">退出登录</a></div>
      <script>${SHIM}</script>
      <script src="/bw-test.js"></script>
    </body></html>`);
  }
  if (url.pathname === '/landing-noevidence') {
    // v1.5.0 regression case: logged-out homepage look — no form, no error,
    // and NO logged-in evidence. Must never trigger a pending save.
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>首页</title></head><body>
      <h1>欢迎来到首页</h1><p> plenty of content, no login evidence here </p>
      <script>${SHIM}</script>
      <script src="/bw-test.js"></script>
    </body></html>`);
  }
  if (url.pathname === '/landing-slowfail') {
    // SPA page that shows the error message only after 6 seconds (slow API):
    // the login form disappears immediately, error arrives late.
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>登录中</title></head><body>
      <h1>登录</h1>
      <div id="loginbox">
        <input id="u" name="u" autocomplete="username">
        <input id="p" name="p" type="password">
        <button id="go" type="button">登录</button>
      </div>
      <div id="msg"></div>
      <script>${SHIM}</script>
      <script>
        document.getElementById('go').addEventListener('click', function () {
          setTimeout(function () {
            var box = document.getElementById('loginbox');
            if (box) box.remove(); // form disappears first (looks like success)
          }, 700);
          setTimeout(function () {
            document.getElementById('msg').textContent = '用户名或密码错误';
          }, 6000); // slow API delivers the error AFTER the form vanished
        });
      </script>
      <script src="/bw-test.js"></script>
    </body></html>`);
  }
  if (url.pathname === '/reset') {
    state.saves.length = 0;
    state.rollbacks.length = 0;
    state.recentRollbacks.length = 0;
    state.pendings.length = 0;
    state.flags.length = 0;
    state.hellos.length = 0;
    state.looks.length = 0;
    state.log.length = 0;
    mockItems = [];
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

mock.listen(8795, '127.0.0.1', () => console.log('[e2e] mock bridge on http://127.0.0.1:8795'));
web.listen(8794, '127.0.0.1', () => console.log('[e2e] pages on http://127.0.0.1:8794'));
