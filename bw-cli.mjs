// Resolve the Bitwarden CLI entry point without hard-coding a user path.
// Preferred order: BW_CLI_JS (path to bw.js), node's own global node_modules,
// the standard npm global prefixes, then a standalone bw executable on PATH.
import fs from 'node:fs';
import path from 'node:path';

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function findOnPath(env) {
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32' ? ['bw.exe', 'bw.cmd', 'bw.bat'] : ['bw'];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) return { kind: path.extname(name).toLowerCase() || 'bin', path: candidate };
    }
  }
  return null;
}

function quoteCmdArg(value) {
  const s = String(value);
  return /[\s"&|<>^()%!]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function findBwCli(env = process.env, options = {}) {
  const candidates = [];
  if (env.BW_CLI_JS) candidates.push(env.BW_CLI_JS);
  if (!options.skipJsCandidates) {
    candidates.push(path.join(path.dirname(process.execPath), 'node_modules', '@bitwarden', 'cli', 'build', 'bw.js'));
    if (env.APPDATA) candidates.push(path.join(env.APPDATA, 'npm', 'node_modules', '@bitwarden', 'cli', 'build', 'bw.js'));
    if (env.HOME) candidates.push(path.join(env.HOME, '.npm-global', 'lib', 'node_modules', '@bitwarden', 'cli', 'build', 'bw.js'));
  }
  for (const candidate of candidates) {
    if (candidate && isFile(candidate)) return { kind: 'js', file: process.execPath, args: [candidate], display: candidate };
  }
  const found = findOnPath(env);
  if (found) {
    if (found.kind === '.cmd' || found.kind === '.bat') {
      return { kind: 'shim', path: found.path, display: found.path };
    }
    return { kind: 'exe', file: found.path, args: [], display: found.path };
  }
  throw new Error('Bitwarden CLI not found; install @bitwarden/cli or set BW_CLI_JS to the absolute path of build/bw.js');
}

export function bwInvocation(cliArgs, env = process.env, options = {}) {
  const cli = findBwCli(env, options);
  if (cli.kind === 'shim') {
    const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe';
    const line = [cli.path, ...cliArgs].map(quoteCmdArg).join(' ');
    return { file: comspec, args: ['/d', '/s', '/c', line], display: cli.display };
  }
  return { file: cli.file, args: [...cli.args, ...cliArgs], display: cli.display };
}
