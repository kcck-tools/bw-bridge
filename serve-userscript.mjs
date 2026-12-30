// Serve the locally built userscript over loopback so Tampermonkey can install it.
// Run `node build-userscript.mjs` first; this only exposes dist/bw-bridge.user.js.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, 'dist', 'bw-bridge.user.js');
const port = Number(process.env.BW_BRIDGE_SERVE_PORT || 8796);

if (!fs.existsSync(file)) {
  console.error('dist/bw-bridge.user.js not found; run node build-userscript.mjs first');
  process.exit(1);
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  if (pathname === '/bw-bridge.user.js') {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

server.listen(port, '127.0.0.1', () => {
  console.log('serve http://127.0.0.1:' + port + '/bw-bridge.user.js');
});
