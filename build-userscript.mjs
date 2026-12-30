// Build the installable userscript: inject the bridge token and escape every
// non-ASCII character into \uXXXX so the Tampermonkey editor always gets a
// pure-ASCII file (the editor path mangles UTF-8 Chinese otherwise).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOKEN_FILE } from './secret.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, 'userscript', 'bw-bridge.user.js');
const outDir = path.join(here, 'dist');
const out = path.join(outDir, 'bw-bridge.user.js');

function asciiEscape(text) {
  let result = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp < 128) result += ch;
    else if (cp <= 0xffff) result += '\\u' + cp.toString(16).padStart(4, '0');
    else {
      const v = cp - 0x10000;
      result += '\\u' + (0xd800 + (v >> 10)).toString(16) + '\\u' + (0xdc00 + (v & 0x3ff)).toString(16);
    }
  }
  return result;
}

const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
if (!token || token.length < 16) throw new Error('token missing: ' + TOKEN_FILE);

// userscript/core.js is shared with the bridge (ESM import) and the Node tests.
// The userscript itself runs as a classic script inside an IIFE, so inline the
// file with the `export` keywords stripped.
const coreSrc = fs.readFileSync(path.join(here, 'userscript', 'core.js'), 'utf8');
const coreInline = coreSrc.replace(/^export\s+/gm, '').trim();

let code = fs.readFileSync(src, 'utf8');
if (!code.includes("'__TOKEN__'")) throw new Error('token placeholder missing');
if (!code.includes('//__INLINE_CORE__')) throw new Error('core marker missing');
code = code.replace("'__TOKEN__'", "'" + token + "'");
code = code.replace('//__INLINE_CORE__', () => coreInline);
code = asciiEscape(code);

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(out, code, 'utf8');
const nonAscii = [...code].filter((c) => c.codePointAt(0) > 127).length;
console.log('built ' + out);
console.log('bytes=' + Buffer.byteLength(code) + ' lines=' + code.split('\n').length + ' nonascii=' + nonAscii);
