import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(here, '..', 'edge-ext', 'manifest.json'), 'utf8'));

test('launcher extension ID is stable and used by install scripts', () => {
  const der = Buffer.from(manifest.key, 'base64');
  const hash = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
  const id = [...hash].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
  assert.equal(id, 'odemkpcofpgaejnljofnfplfkbhjakmg');
  const install = fs.readFileSync(path.join(here, '..', 'install.ps1'), 'utf8');
  assert.match(install, new RegExp(id));
});
