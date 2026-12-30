import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findBwCli, bwInvocation } from '../bw-cli.mjs';

test('BW_CLI_JS selects a bw.js entry point', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cli-'));
  const cli = path.join(dir, 'bw.js');
  fs.writeFileSync(cli, '// fake');
  const found = findBwCli({ BW_CLI_JS: cli });
  assert.equal(found.file, process.execPath);
  assert.deepEqual(found.args, [cli]);
  assert.deepEqual(bwInvocation(['status'], { BW_CLI_JS: cli }).args, [cli, 'status']);
});

test('bwInvocation keeps CLI arguments after the entry point', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cli-'));
  const cli = path.join(dir, 'bw.js');
  fs.writeFileSync(cli, '// fake');
  const out = bwInvocation(['list', 'items'], { BW_CLI_JS: cli });
  assert.deepEqual(out.args.slice(-2), ['list', 'items']);
  assert.equal(out.args[0], cli);
});

test('falls back to a standalone executable on PATH', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cli-path-'));
  const exe = path.join(dir, process.platform === 'win32' ? 'bw.exe' : 'bw');
  fs.writeFileSync(exe, '// fake');
  const found = findBwCli({ PATH: dir }, { skipJsCandidates: true });
  assert.equal(found.kind, 'exe');
  assert.equal(found.display, exe);
  const out = bwInvocation(['status'], { PATH: dir }, { skipJsCandidates: true });
  assert.equal(out.file, exe);
  assert.deepEqual(out.args, ['status']);
});
