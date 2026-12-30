# bw-bridge — Edge-style autofill and silent save for your Bitwarden vault

[中文](README.md)

> Not an official Bitwarden project. It only calls the official local `bw` CLI; it does not modify the Bitwarden client or your vault.

Edge's built-in password manager matches by registrable domain, so it cannot distinguish multiple accounts on one domain, paths, or ports. The Bitwarden extension can, but it does not silently save new logins or fill account and password together. bw-bridge adds those two behaviors:

- On a login page, look up the site in Bitwarden and fill **both** account and password into empty fields.
- Only after a positive login-success signal, silently create or update the Bitwarden item; failures never overwrite a good password.
- Failed entries are remembered locally for 7 days and are not autofilled until a later save succeeds.
- Everything stays local: browser script ↔ `127.0.0.1:8793` ↔ `bw` CLI ↔ your vault.

## Requirements

- Windows 10/11
- Node.js >= 22.12
- Microsoft Edge + [Tampermonkey](https://www.tampermonkey.net/)
- Official Bitwarden CLI (`npm install -g @bitwarden/cli`)
- A logged-in `bw` session on this machine (`bw login`; the bridge runs `bw unlock` with the stored master password)

## Install

```powershell
git clone https://github.com/kcck-tools/bw-bridge.git
cd bw-bridge
node set-secret.mjs
```

This stores the Bitwarden master password with Windows DPAPI in `%LOCALAPPDATA%\bw-bridge\secret.dpapi` (decryptable by the current Windows user only).

### 1. Register the local launcher

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

It creates `com.local.bw_bridge.json`, `launch-host.cmd`, and `start-bridge-edge.cmd` in `%LOCALAPPDATA%\bw-bridge\`, registers the current-user Edge native messaging host, creates `token.txt`, and runs `build-userscript.mjs` to produce the local `dist/bw-bridge.user.js`. The extension ID is fixed to `odemkpcofpgaejnljofnfplfkbhjakmg` by the public key in `edge-ext/manifest.json`.

There is no startup entry. Edge starts the bridge through native messaging; the bridge exits about 30 seconds after Edge closes.

### 2. Load the Edge launcher extension

Open `edge://extensions`, enable Developer mode, click **Load unpacked**, and select the `edge-ext/` folder.

### 3. Serve and install the userscript

`install.ps1` already created the token and built `dist/bw-bridge.user.js`. If you change `userscript/`, rebuild with:

```powershell
node build-userscript.mjs
```

Then start the local installer page:

```powershell
node serve-userscript.mjs
```

Open `http://127.0.0.1:8796/bw-bridge.user.js` in Edge with Tampermonkey enabled and install it. The build injects the local token into `dist/bw-bridge.user.js`; `dist/` is ignored by git and must not be shared.

### 4. Check status

```powershell
node status.mjs
```

## Components

| File / folder | Purpose |
| --- | --- |
| `bridge.mjs` | Local HTTP service on `127.0.0.1:8793`; every endpoint except `/health` requires `x-bridge-token` |
| `bw-cli.mjs` | Resolves the Bitwarden CLI through `BW_CLI_JS`, Node's global `node_modules`, or `%APPDATA%\npm\node_modules`; no hard-coded user path |
| `items-cache.mjs` | Item cache state machine: 3-minute TTL, stale-while-revalidate, 30-second failure cooldown, generation guard |
| `pending.mjs` | Cross-page save candidate store keyed by registrable domain (2/10-minute TTL, max 16 slots) |
| `secret.mjs` / `set-secret.mjs` | Windows DPAPI master-password storage |
| `userscript/core.js` | Shared pure functions for the bridge and userscript |
| `userscript/bw-bridge.user.js` | Userscript source (`@version 1.6.5`) with a `__TOKEN__` placeholder |
| `build-userscript.mjs` | Inlines core and injects `token.txt`, producing an ASCII-only `dist/bw-bridge.user.js` |
| `serve-userscript.mjs` | Serves only the built userscript on `127.0.0.1:8796` |
| `edge-ext/` | MV3 launcher extension (1.0.2) |
| `install.ps1` / `uninstall.ps1` | Install/remove native host launcher; `uninstall.ps1 -Purge` also removes token/secret/cache/log |

Runtime files live in `%LOCALAPPDATA%\bw-bridge\`: `secret.dpapi`, `token.txt`, `bridge.log`, `bad-items.json`, native-host manifest, and launcher scripts. Do not commit them.

## Tests

```powershell
npm run gate
```

Runs `node --check` and 55 unit tests. An optional local end-to-end harness uses `dist/`:

```powershell
$env:LOCALAPPDATA = Join-Path $env:TEMP 'bw-bridge-e2e'
node bridge.mjs   # starts once to create token; press Ctrl+C after it listens
node build-userscript.mjs
node test/e2e-server.mjs
# open http://127.0.0.1:8794/login?mode=spa-ok
```

The harness uses `127.0.0.1:8794` (page) and `8795` (mock bridge), never the real vault.

## Security model and limitations

- The bridge listens on `127.0.0.1` only and requires a random token for every endpoint except `/health`. The same token is embedded in the local userscript, so processes running as the same Windows user can read it; the threat model is **same-user local processes are trusted, other users and remote clients are not**.
- The master password is protected with Windows DPAPI (`CurrentUser`) and can be decrypted only by the current Windows user. Do not share DPAPI secrets, tokens, or cache files.
- `/lookup` rejects `127.0.0.1`/`localhost` unless `BW_BRIDGE_ALLOW_LOCAL=1` is set for testing.
- Save detection is deliberately conservative: if an SPA login succeeds without a URL change, form removal, or a logged-in element, the candidate is dropped after 15 seconds.
- Error evidence is ranked: login-form neighborhood, then alert/live regions, then page-wide fallback. Only a form-neighborhood error blacklists an item for 7 days; page-wide fallback just pauses filling for 10 minutes.
- `bad-items.json` stores only item ID, reason, and expiry (7 days), never credentials, and clears after a successful save.
- Cross-origin iframes are not injected; pages with multiple forms are matched by the password field's neighborhood and can mispair in extreme layouts.
- WebVPN-style gateways use "gateway + encoded path" as the site key to avoid filling site A's account into site B.
- The launcher extension only keeps the bridge alive; replacing `bridge.mjs` still requires restarting the bridge.
- Windows-only (DPAPI, `tasklist`, native-host launcher scripts).

## License

MIT License — see [LICENSE](LICENSE). This is an unofficial project and is not affiliated with Bitwarden, Inc.
