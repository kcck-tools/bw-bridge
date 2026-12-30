# Changelog

## 0.2.8
- Public-release cleanup: remove local paths, add portable Bitwarden CLI lookup, fixed extension ID, install/uninstall scripts, and public documentation.
- Keep local-only runtime files and generated userscript out of source control.

## 0.2.7
- Clear the page lookup cache when the WebVPN username hint failover lookup fails, so the 15-second retry works after a failure.
- Align the userscript version (1.6.5) and test/documentation counts.

## 0.2.6
- Classify bridge lookup errors separately from an empty result set (`classifyLookupError`), add 5-second launch cooldown to the launcher extension, and avoid locking `pageFilled` before a successful hint lookup.
- Bump userscript to 1.6.4 and add tests.

## 0.2.5
- Launcher extension 1.0.1: probe `/health`, single-flight `ensure()`, and a 2-minute alarm to relaunch a missing bridge.
- Userscript 1.6.3: distinguish unreachable/timeout/error from zero matches, back off 15 seconds, throttle error toasts, and stop locking the page on a bridge failure.
- Bridge keeps exiting on `EADDRINUSE` instead of fighting a live bridge.

## 0.2.4
- Clear stale in-flight refresh state, keep `login` fallback when creating an item, and label lookup cache states as `cold`, `fresh`, or `stale`.
- Expand tests to 50 cases.

## 0.2.3
- Add `items-cache.mjs`: 3-minute item cache with stale-while-revalidate and 30-second failure cooldown.
- Update cache after save/rollback and expose cache diagnostics on `/health`.
