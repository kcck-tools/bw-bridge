// MV3 launcher for the local Bitwarden bridge.
// v1.0.1: probe /health before launching (avoids duplicate bridge processes),
// single-flight ensure(), and a 2-minute alarm so a missing bridge is relaunched.
const HOST = 'com.local.bw_bridge';
const HEALTH = 'http://127.0.0.1:8793/health';
const ALARM = 'bw-bridge-guard';
let port = null;
let ensuring = null;
let lastLaunchAt = 0;

async function probe() {
  try {
    const res = await fetch(HEALTH, { cache: 'no-store', signal: AbortSignal.timeout(1500) });
    if (!res.ok) return false;
    const j = await res.json();
    return !!(j && j.ok === true);
  } catch (e) {
    return false;
  }
}

function launch() {
  // Top-level + onStartup can both call ensure() once the first probe fails.
  // A short cooldown avoids spawning a second duplicate native host process.
  if (Date.now() - lastLaunchAt < 5000) return;
  lastLaunchAt = Date.now();
  try {
    if (port) { try { port.disconnect(); } catch (e) {} port = null; }
    port = chrome.runtime.connectNative(HOST);
    port.onDisconnect.addListener(function () { port = null; });
    try { port.postMessage({ op: 'start' }); } catch (e) {}
  } catch (e) {}
}

function ensure() {
  if (ensuring) return ensuring;
  ensuring = probe().then(function (alive) {
    if (!alive) launch();
  }).catch(function () {
    launch();
  }).finally(function () { ensuring = null; });
  return ensuring;
}

function ensureAlarm() {
  chrome.alarms.get(ALARM).then(function (existing) {
    if (!existing) chrome.alarms.create(ALARM, { periodInMinutes: 2 });
  }).catch(function () {
    chrome.alarms.create(ALARM, { periodInMinutes: 2 });
  });
}

chrome.runtime.onStartup.addListener(ensure);
chrome.runtime.onInstalled.addListener(function () { ensureAlarm(); ensure(); });
chrome.alarms.onAlarm.addListener(function (a) {
  if (a && a.name === ALARM) ensure();
});
ensureAlarm();
ensure();
