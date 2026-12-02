import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createAgentStatus } from './status.js';

export function startMonitor(port = 4317) {
  const status = createAgentStatus();
  const client = new URL('./client/', import.meta.url);
  let bundle: Promise<string> | undefined;
  async function javascript() {
    const { build } = await import('esbuild');
    const result = await build({
      entryPoints: [fileURLToPath(new URL('app.jsx', client))], bundle: true,
      write: false, minify: true, define: { 'process.env.NODE_ENV': '"production"' },
    });
    return result.outputFiles[0]!.text;
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'");
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    try {
      switch (req.url) {
        case '/api/agents':
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(status.snapshot()));
          break;
        case '/':
        case '/style.css': {
          const html = req.url === '/';
          const body = await readFile(new URL(html ? 'index.html' : 'style.css', client));
          res.writeHead(200, { 'Content-Type': html ? 'text/html; charset=utf-8' : 'text/css' }).end(body);
          break;
        }
        case '/app.js': {
          bundle ??= javascript().catch(error => { bundle = undefined; throw error; });
          const body = await bundle;
          res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(body);
          break;
        }
        default: res.writeHead(404).end();
      }
    } catch { res.writeHead(503).end('Monitor unavailable'); }
  });
  server.on('error', () => console.error('Agent monitor unavailable on port ' + port + '. CLI continues.'));
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') return;
    const url = 'http://127.0.0.1:' + address.port;
    console.error('Agent monitor: ' + url);
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
    const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
    const browser = spawn(opener, args, { stdio: 'ignore', detached: true, windowsHide: true });
    const fallback = () => console.error('Could not launch the browser. Open ' + url + ' manually.');
    browser.once('error', fallback);
    browser.once('exit', code => { if (code !== 0) fallback(); });
    browser.unref();
  });
  server.unref();
  return { observe: status.observe, close() { server.close(); server.closeAllConnections(); } };
}
