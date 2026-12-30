// DPAPI helpers (Windows): store/read the Bitwarden master password so that
// only the current Windows user account can decrypt it.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const DATA_DIR = process.env.BW_BRIDGE_DATA_DIR || path.join(process.env.LOCALAPPDATA || process.env.HOME || '.', 'bw-bridge');
export const SECRET_FILE = path.join(DATA_DIR, 'secret.dpapi');
export const TOKEN_FILE = path.join(DATA_DIR, 'token.txt');
export const LOG_FILE = path.join(DATA_DIR, 'bridge.log');

function ps(script, extraEnv) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 30000, env: { ...process.env, ...(extraEnv || {}) } },
      (err, stdout, stderr) => {
        if (err) return reject(new Error('powershell: ' + String(stderr || err.message).replace(/\r?\n/g, ' ').slice(0, 300)));
        resolve(String(stdout).trim());
      });
  });
}

const q = (p) => "'" + p.replace(/'/g, "''") + "'";

export function hasSecret() {
  try { return fs.statSync(SECRET_FILE).size > 0; } catch { return false; }
}

export async function readMasterPassword() {
  const script = [
    'Add-Type -AssemblyName System.Security',
    '$b=[IO.File]::ReadAllBytes(' + q(SECRET_FILE) + ')',
    "[Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))",
  ].join('; ');
  return ps(script);
}

export async function writeMasterPassword(pw) {
  const script = [
    'Add-Type -AssemblyName System.Security',
    '$b=[Text.Encoding]::UTF8.GetBytes($env:BW_BRIDGE_PW)',
    "$e=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser')",
    '[IO.Directory]::CreateDirectory(' + q(DATA_DIR) + ') | Out-Null',
    '[IO.File]::WriteAllBytes(' + q(SECRET_FILE) + ',$e)',
  ].join('; ');
  await ps(script, { BW_BRIDGE_PW: pw });
}
