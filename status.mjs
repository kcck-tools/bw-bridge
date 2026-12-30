// Quick health check: DPAPI secret, bridge HTTP health, bw CLI status.
import http from 'node:http';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { hasSecret, readMasterPassword, DATA_DIR, SECRET_FILE, TOKEN_FILE } from './secret.mjs';
import { bwInvocation } from './bw-cli.mjs';

const PORT = Number(process.env.BW_BRIDGE_PORT || 8793);

function get(pathname, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method: 'GET', headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end();
  });
}

function bwStatus() {
  return new Promise((resolve) => {
    let invocation;
    try { invocation = bwInvocation(['status']); } catch (e) { return resolve('error: ' + e.message); }
    execFile(invocation.file, invocation.args, { windowsHide: true, timeout: 30000 }, (err, stdout) => {
      resolve(err ? 'error: ' + err.message : String(stdout).trim());
    });
  });
}

console.log('data dir      : ' + DATA_DIR);
console.log('secret file   : ' + (hasSecret() ? SECRET_FILE + ' (' + fs.statSync(SECRET_FILE).size + ' bytes)' : 'MISSING'));
console.log('token file    : ' + (fs.existsSync(TOKEN_FILE) ? TOKEN_FILE : 'missing'));

if (hasSecret()) {
  try {
    const pw = await readMasterPassword();
    console.log('dpapi decrypt : ok, ' + pw.length + ' chars');
  } catch (e) {
    console.log('dpapi decrypt : FAILED ' + e.message);
  }
}

try {
  const r = await get('/health');
  console.log('bridge health : ' + r.status + ' ' + r.body);
} catch (e) {
  console.log('bridge health : unreachable (' + e.message + ')');
}

console.log('bw status     : ' + (await bwStatus()).replace(/\s+/g, ' ').slice(0, 200));
